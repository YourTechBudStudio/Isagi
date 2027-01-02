/**
 * The runtime-events connection: one WebSocket per app session that keeps the client's caches and
 * attention state current with what the runtime pushes.
 *
 * `runtimeConnectionAtom` owns the socket. `WorkspacePage` mounts it; unmounting interrupts the
 * connection loop, and the loop's finalizer closes the socket. Each pushed event is decoded and
 * applied by `handleRuntimeEvent`, an app effect whose cases say exactly which resources an event
 * refreshes.
 */
import { Deferred, Duration, Effect, Exit, Queue, Schema, Stream } from 'effect';
import { Atom, AtomRegistry, Reactivity } from 'effect/reactivity';

import {
  runtimeEventInputMessageSchema,
  runtimeEventSchema,
  type CommandStatus,
  type CommandSummary,
  type RuntimeEvent,
  type RuntimeEventInputMessage,
  type WorktreeCommandsOutput,
} from '@isagi/shared/contracts';

import { applyDocumentTheme } from '../appearance/theme.js';
import { forgetChatSession } from '../chat/forget.js';
import { RuntimeApi } from '../runtime/client.js';
import { connectionLostAtom, pageReturnAtom, type PageReturn } from '../state/connection.js';
import { keys } from '../state/keys.js';
import { nextRevalidation, patch } from '../state/policy.js';
import { appRuntime } from '../state/runtime.js';
import { applyFocusRequest, cancelWorkbenchFocusPersistence } from './activation.js';
import {
  removeAttentionSource,
  replaceAttentionSources,
  upsertAttentionSource,
} from './attention.js';
import { worktreeCommandsAtom } from './queries.js';
import { resolveRuntimeEventsWebSocketUrl } from './runtime-data.js';
import { forgetPane, forgetSurface } from './store.js';
import { publishTerminalFactEffect } from './terminal-presentation/facts.js';
import { receiveWorkflowSignal } from './workflow/sync.js';

/** First reconnect delay; doubles per failed attempt up to the maximum, reset by an open. */
const INITIAL_RECONNECT_DELAY = Duration.millis(500);
const MAX_RECONNECT_DELAY = Duration.seconds(20);
/** How long the runtime has to answer when the page returns; a phone's radio needs a second or so. */
const LIVENESS_ANSWER_TIMEOUT = Duration.seconds(3);
/** The auth probe is a courtesy; a request stuck on a dead connection must not hold up the loop. */
const AUTH_PROBE_TIMEOUT = Duration.seconds(5);

// --- Applying events --------------------------------------------------------------------------------

/**
 * Apply one pushed runtime event. Every case states what it refreshes; invalidations fire and
 * return (an observed read refetches now, a held but unobserved one is marked stale).
 */
export const handleRuntimeEvent = Effect.fnUntraced(function* (event: RuntimeEvent) {
  const registry = yield* AtomRegistry.AtomRegistry;
  yield* publishTerminalFactEffect({ type: 'runtime_event', event });
  switch (event.type) {
    case 'attention_snapshot':
      replaceAttentionSources(registry, event.payload.sources);
      return;
    case 'attention_source_changed':
      upsertAttentionSource(registry, event.payload);
      return;
    case 'attention_source_removed':
      removeAttentionSource(registry, event.payload.source);
      return;
    // Workflow facts go straight to the workflow layer's live sync, which owns the attached runs
    // and every workflow read; the handler holds none of its own.
    case 'workflow_run_snapshot':
      yield* receiveWorkflowSignal({ type: 'snapshot', summaries: event.payload.summaries });
      return;
    case 'workflow_run_changed':
      yield* receiveWorkflowSignal({ type: 'run_changed', summary: event.payload });
      return;
    case 'workflow_run_event':
      yield* receiveWorkflowSignal({ type: 'run_event', event: event.payload });
      return;
    case 'durable_session_deleted':
      // The terminal coordinator handles it from the published fact; no cached read changes. A
      // deleted agent session's kept Chat UI work can never send, so it goes too.
      if (event.payload.kind === 'agent_session')
        forgetChatSession(registry, event.payload.sessionId);
      return;
    case 'focus_requested':
      // A request, not a fact: nothing cached changes until the activation it starts persists the
      // focus the usual way.
      applyFocusRequest(registry, event.payload);
      return;
    case 'workspace_changed':
      // Structural workspace mutations (from CLI, workflows, or another client) refresh the rail
      // snapshot only; local selection and surface/pane focus stay untouched.
      yield* Reactivity.invalidate([keys.workspace]);
      return;
    case 'agent_session_changed':
    case 'terminal_session_changed':
    case 'browser_session_changed':
      yield* Reactivity.invalidate([keys.workspace, keys.surface(event.payload.surfaceId)]);
      return;
    case 'editor_context_changed':
      // Surface detail only, unlike the session cases above. An editor status
      // change alters nothing the workspace snapshot carries — not `panes`,
      // not titles, not `activeSurfaceId`. Placement changes still arrive as
      // `surface_changed`, which invalidates both.
      yield* Reactivity.invalidate([keys.surface(event.payload.surfaceId)]);
      return;
    case 'surface_changed':
      yield* Reactivity.invalidate([keys.workspace]);
      if (event.payload.change === 'deleted') {
        // The deleted surface's detail stays cached but is never read again; the local overrides and the focus revision are what must go.
        cancelWorkbenchFocusPersistence(registry, event.payload.worktreeId);
        forgetSurface(registry, event.payload.worktreeId, event.payload.surfaceId);
        forgetPane(registry, event.payload.surfaceId);
        return;
      }
      yield* Reactivity.invalidate([keys.surface(event.payload.surfaceId)]);
      if (event.payload.change === 'pane_deleted') {
        for (const paneId of event.payload.deletedPaneIds) {
          forgetPane(registry, event.payload.surfaceId, paneId);
        }
      }
      return;
    case 'quotas_changed':
      // The quota reads changed (a probe finished); the pills and the popover read one key.
      yield* Reactivity.invalidate([keys.quotas]);
      return;
    case 'client_settings_changed':
      // `config.yaml` changed a live setting. The theme is painted now, so the page does not wait on
      // the refetch; the settings read (chat verbosity) refreshes behind it.
      applyDocumentTheme(event.payload.theme);
      yield* Reactivity.invalidate([keys.clientSettings]);
      return;
    case 'command_deleted':
      // Only the catalog: re-reading the log metadata of a command that is gone could only fail.
      yield* Reactivity.invalidate([keys.commands(event.payload.worktreeId)]);
      return;
    case 'command_changed': {
      // Flip the command's status in the cached catalog right away so its
      // attention dot is honest immediately, then invalidate to reconcile the
      // facts the event does not carry (ports, removed/managed membership). The
      // catalog key is exact, so the other commands' log metadata is spared.
      const { worktreeId, commandName, status } = event.payload;
      patch(registry, worktreeCommandsAtom(worktreeId), (data) =>
        patchCommandStatus(data, commandName, status),
      );
      yield* Reactivity.invalidate([
        keys.commands(worktreeId),
        keys.commandLog(worktreeId, commandName),
      ]);
      return;
    }
  }
});

function patchCommandStatus(
  data: WorktreeCommandsOutput,
  commandName: string,
  status: CommandStatus,
): WorktreeCommandsOutput {
  // Resolved ports belong to an incarnation, and a status-only event cannot
  // vouch for one. On a restart the intermediate stop is suppressed, so the
  // cached entries here belong to the *dead* incarnation — carrying them
  // forward would present a possibly-wrong port as current. Clearing on every
  // transition leaves the refetch as the only route by which authoritative
  // endpoint facts enter the cache.
  //
  // `[]` and not `null`: the patcher must never be able to write the
  // authoritative degraded value, or an ordinary launch would flash the
  // "unavailable for this run" notice during every refetch window.
  const patchCommands = (commands: readonly CommandSummary[]): CommandSummary[] =>
    commands.map((command) =>
      command.name === commandName ? { ...command, status, ports: [] } : command,
    );
  if (data.status === 'configured') {
    return {
      ...data,
      commands: patchCommands(data.commands),
      temporaryCommands: patchCommands(data.temporaryCommands),
      removedCommands: patchCommands(data.removedCommands),
    };
  }
  return {
    ...data,
    temporaryCommands: patchCommands(data.temporaryCommands),
    managedCommands: patchCommands(data.managedCommands),
  };
}

// --- The connection ---------------------------------------------------------------------------------

/** The part of a browser `WebSocket` the connection uses; tests pass a fake. */
export interface RuntimeEventsSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
}

export type OpenRuntimeEventsSocket = (url: string) => RuntimeEventsSocket;

/** `WebSocket.OPEN`, without reading the browser global in node tests. */
const SOCKET_OPEN = 1;

type SocketSignal =
  | { readonly type: 'open'; readonly socket: RuntimeEventsSocket }
  | { readonly type: 'message'; readonly data: unknown };

interface OpenLink {
  readonly socket: RuntimeEventsSocket;
  readonly openedAt: number;
  /** Set while a liveness check waits for the next attention snapshot. */
  answered: Deferred.Deferred<void> | null;
  readonly abandon: () => void;
}

/** The socket the connection loop holds now, shared with the liveness check. */
interface RuntimeEventsLink {
  current: OpenLink | null;
}

/**
 * One socket's life as a stream: the callbacks are adapted here, once. The stream ends when the
 * socket closes (an error closes it), and closing the stream's scope closes the socket.
 */
const socketSignals = (open: OpenRuntimeEventsSocket, url: string, link: RuntimeEventsLink) =>
  Stream.callback<SocketSignal>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const socket = open(url);
        socket.addEventListener(
          'open',
          () => void Queue.offerUnsafe(queue, { type: 'open', socket }),
        );
        socket.addEventListener(
          'message',
          (event) => void Queue.offerUnsafe(queue, { type: 'message', data: event.data }),
        );
        socket.addEventListener('close', () => void Queue.endUnsafe(queue));
        socket.addEventListener('error', () => socket.close());
        link.current = {
          socket,
          openedAt: Date.now(),
          answered: null,
          // A dead connection never confirms its close, so the stream ends here, not on `close`.
          abandon: () => void Queue.endUnsafe(queue),
        };
        return socket;
      }),
      (socket) =>
        Effect.sync(() => {
          if (link.current?.socket === socket) link.current = null;
          socket.close();
        }),
    ),
  );

/**
 * The connection loop: connect, apply what arrives, and after a close (or a URL that cannot be
 * resolved) probe the runtime's auth once, wait and reconnect with backoff (500 ms doubling to 20 s,
 * reset by a successful open, cut short when the page returns or the network comes back). Beside it,
 * every return from a real absence checks that the connection survived. Runs until interrupted.
 */
export const connectRuntimeEvents = (open: OpenRuntimeEventsSocket) =>
  Effect.suspend(() => {
    const link: RuntimeEventsLink = { current: null };
    return Effect.all([connectionLoop(open, link), checkReturns(link)], {
      concurrency: 'unbounded',
      discard: true,
    });
  });

const connectionLoop = (open: OpenRuntimeEventsSocket, link: RuntimeEventsLink) =>
  Effect.gen(function* () {
    let delay = INITIAL_RECONNECT_DELAY;
    for (;;) {
      const url = yield* Effect.exit(resolveRuntimeEventsWebSocketUrl());
      if (Exit.isSuccess(url)) {
        yield* socketSignals(open, url.value, link).pipe(
          Stream.runForEach((signal) =>
            superviseSignal(
              signal.type === 'message'
                ? applyMessage(signal.data, link)
                : Effect.suspend(() => {
                    delay = INITIAL_RECONNECT_DELAY;
                    return onOpen(signal.socket);
                  }),
            ),
          ),
          Effect.ensuring(receiveWorkflowSignal({ type: 'disconnected' })),
        );
      }
      // A browser cannot see why an upgrade was refused, so one small read asks over HTTP. Its
      // result is ignored: only a 401, which the auth-aware client turns into the signed-out gate,
      // matters. The gate then unmounts the workspace, which ends this loop.
      yield* RuntimeApi.use((api) => api.fetchAuthSession()).pipe(
        Effect.timeout(AUTH_PROBE_TIMEOUT),
        Effect.ignore,
      );
      const woken = yield* Effect.raceFirst(
        Effect.as(Effect.sleep(delay), false),
        Effect.as(nextRevalidation, true),
      );
      delay = woken
        ? INITIAL_RECONNECT_DELAY
        : Duration.min(Duration.times(delay, 2), MAX_RECONNECT_DELAY);
    }
  });

/** One check per return; a newer return replaces a check still waiting for its answer. */
const checkReturns = (link: RuntimeEventsLink) =>
  Stream.unwrap(
    Effect.map(AtomRegistry.AtomRegistry, (registry) =>
      Stream.callback<PageReturn>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            registry.subscribe(pageReturnAtom, (value) => {
              if (value !== null) Queue.offerUnsafe(queue, value);
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
      ),
    ),
  ).pipe(
    Stream.switchMap((absence) => Stream.fromEffectDrain(checkConnection(link, absence))),
    Stream.runDrain,
  );

/**
 * Whether the connections this page holds still carry anything. The events socket is always asked,
 * whenever it opened: one made during the absence can have died in it too. What it can vouch for is
 * the connections made since it was. One that replaced another during the absence says the older
 * ones closed with its predecessor; those made after it may be healthy and are left alone.
 */
const checkConnection = (link: RuntimeEventsLink, absence: PageReturn) =>
  Effect.gen(function* () {
    const channel = yield* Atom.get(connectionLostAtom);
    const held = link.current;
    if (held !== null) {
      if (held.openedAt > absence.leftAt) channel.publish({ openedBefore: held.openedAt });
      const answered = yield* Deferred.make<void>();
      held.answered = answered;
      // A socket still connecting asks for the same snapshot itself once it opens.
      sendRuntimeEventInput(held.socket, { type: 'attention_snapshot_requested' });
      const alive = yield* Deferred.await(answered).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: LIVENESS_ANSWER_TIMEOUT,
          orElse: () => Effect.succeed(false),
        }),
      );
      if (alive) return;
      held.socket.close();
      held.abandon();
    }
    channel.publish({ openedBefore: absence.returnedAt });
  });

/**
 * Each signal is a supervision point: a defect while applying one (a
 * throwing listener, store action or rebuilt read) loses that signal only, and is logged. Without
 * this it would end the stream, close the socket and end the reconnect loop for the session.
 * Interruption is not a defect, so unmounting still stops the loop.
 */
const superviseSignal = <R>(apply: Effect.Effect<void, never, R>) =>
  apply.pipe(
    Effect.catchDefect((defect) =>
      Effect.logError('[workspace] runtime event handling failed', defect),
    ),
  );

/**
 * On open, in this order: tell the terminal coordinator, ask for the attention snapshot, tell the
 * workflow layer (so open run views re-read what they may have missed while the socket was down),
 * then ask for the attached-run snapshot.
 */
const onOpen = (socket: RuntimeEventsSocket) =>
  Effect.gen(function* () {
    yield* publishTerminalFactEffect({ type: 'runtime_connected' });
    sendRuntimeEventInput(socket, { type: 'attention_snapshot_requested' });
    yield* receiveWorkflowSignal({ type: 'connected' });
    sendRuntimeEventInput(socket, { type: 'workflow_run_snapshot_requested' });
  });

const applyMessage = (data: unknown, link: RuntimeEventsLink) =>
  Effect.try({
    try: () => Schema.decodeUnknownSync(runtimeEventSchema)(JSON.parse(String(data))),
    catch: (error) => error,
  }).pipe(
    Effect.matchEffect({
      onFailure: (error) => Effect.logError('[workspace] runtime event decode failed', error),
      onSuccess: (event) => {
        const answered = link.current?.answered;
        if (event.type === 'attention_snapshot' && answered)
          Deferred.doneUnsafe(answered, Exit.void);
        return handleRuntimeEvent(event);
      },
    }),
  );

function sendRuntimeEventInput(socket: RuntimeEventsSocket, message: RuntimeEventInputMessage) {
  if (socket.readyState !== SOCKET_OPEN) {
    return;
  }
  const encoded = Schema.decodeUnknownSync(runtimeEventInputMessageSchema)(message);
  socket.send(JSON.stringify(encoded));
}

/**
 * The app session's runtime-events connection. Mount it (`useAtomMount`) where the workspace is
 * shown; nothing reads its value.
 */
export const runtimeConnectionAtom = appRuntime.atom(
  connectRuntimeEvents((url) => new WebSocket(url)),
);
