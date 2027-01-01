import { useAtomValue } from '@effect/atom-react';
import { Effect, Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { HarnessLaunchProjection } from '@isagi/shared/contracts';

import { harnessLaunch } from '../../lib/control-plane/launchability.js';
import { controlPlaneAtom, controlPlaneQuery } from '../../lib/control-plane/queries.js';
import type { RuntimeApi } from '../../lib/runtime/client.js';
import { keys } from '../../lib/state/keys.js';
import { refreshAndRead } from '../../lib/state/policy.js';
import { useAppRun, useRegistry } from '../../lib/state/registry.js';
import { invalidateKeys, provideApp } from '../../lib/state/runtime.js';
import {
  paneNotice,
  paneStatusLabel,
  paneViewAttention,
  paneViewDimmed,
  paneViewErrored,
} from '../../lib/workspace/pane-session/presentation.js';
import {
  claimInputForSession,
  derivePaneAttachmentIntent,
  derivePaneView,
  isLaunchBlockCode,
  isPtyWebSocketErrorCode,
  recoveryRequiresProcessCreation,
  startFreshInputForSession,
  type PaneConnectionSnapshot,
  type PaneView,
  type PtyPaneSession,
} from '../../lib/workspace/pane-session/view.js';
import {
  claimPaneSession,
  createPaneSession,
  formatRuntimeError,
  refreshInventory,
  resolveAgentSessionPtyWebSocketUrl,
  resolveTerminalSessionPtyWebSocketUrl,
} from '../../lib/workspace/runtime-data.js';
import { useTerminalAttachmentResource } from '../../lib/workspace/terminal-presentation/context.js';
import type {
  TerminalAttachmentSnapshot,
  TerminalPresentationController,
} from '../../lib/workspace/terminal-presentation/controller.js';
import type { TerminalPresentationFailure } from '../../lib/workspace/terminal-presentation/start-presentation.js';
import type { AttentionState } from '../../lib/workspace/types.js';
import { sendAgentComposerNewline } from './agentComposerKeys.js';

export interface UsePaneSessionInput {
  readonly session: PtyPaneSession | null;
  readonly worktreeId: number;
  readonly surfaceId: number;
  readonly paneId: number;
  readonly paneAttention: AttentionState;
  readonly autoAttach?: boolean;
}

export interface UsePaneSessionResult {
  readonly view: PaneView;
  readonly attention: AttentionState;
  readonly statusLabel: string;
  readonly notice: string | null;
  readonly errored: boolean;
  readonly dimmed: boolean;
  /** The terminal to mount while the view is `live`. */
  readonly presentation: TerminalPresentationController | null;
  /**
   * The final output of this pane's ended stream, fully restored and safe to show
   * beneath a recovery prompt; `null` when there is none (a concealed partial
   * restore never qualifies).
   */
  readonly retainedOutput: TerminalPresentationController | null;
  /** The terminal changed by itself (a rejoin), so mounting it must not move keyboard focus. */
  readonly unattended: boolean;
  /** Resume / retry / reclaim — claim the current session and reopen the socket. */
  readonly attach: () => void;
  /** Replace the bound session with a fresh one (the only valid move when claim+attach would fail). */
  readonly startFresh: () => void;
  readonly startFreshPending: boolean;
  /** The last "start fresh" failure, shown on the recovery prompt. Cleared on retry. */
  readonly startFreshError: string | null;
  /** Refresh host facts and re-evaluate an unavailable pane; attaches if now launchable. */
  readonly checkAgain: () => void;
  readonly checking: boolean;
}

/**
 * Owns a pane's PTY attachment: the claim, the websocket, and the connection
 * state machine — decoupled from rendering. The backend session projection
 * (`recoveryAction`, `status`, `diagnosticCode`) remains the single source of
 * truth for recovery; this hook only drives whether and how we are connected.
 */
export function usePaneSession({
  session,
  worktreeId,
  surfaceId,
  paneId,
  paneAttention,
  autoAttach = false,
}: UsePaneSessionInput): UsePaneSessionResult {
  const registry = useRegistry();
  const app = useAppRun();
  const controlPlane = Option.getOrUndefined(AsyncResult.value(useAtomValue(controlPlaneAtom)));
  const autoAttachSessionKeyRef = useRef<string | null>(null);

  const [userAttach, setUserAttach] = useState(false);
  const [attachEpoch, setAttachEpoch] = useState(0);
  const [creating, setCreating] = useState(false);
  const [checking, setChecking] = useState(false);
  const [startFreshError, setStartFreshError] = useState<string | null>(null);

  // The runtime's launch projection for this pane's harness, authoritative over any
  // stale socket/claim failure. Terminals are always launchable.
  const launch: HarnessLaunchProjection = useMemo(
    () =>
      session?.kind === 'agent_session' && controlPlane
        ? harnessLaunch(controlPlane, session.harness)
        : { status: 'launchable' },
    [session, controlPlane],
  );

  const sessionId = session?.id ?? null;
  const sessionKind = session?.kind ?? null;
  const running =
    session !== null && (session.status === 'starting' || session.status === 'running');
  const intent = derivePaneAttachmentIntent(session, running || userAttach);
  const initialInteractive = session?.status === 'running';

  const resolveUrl = useCallback(
    (options?: { readonly expectedProcessIncarnation?: string | undefined }) => {
      if (session === null) {
        return Effect.fail(new Error('No pane session is bound.'));
      }
      // The terminal subsystem runs this effect itself, so it gets the app's services bound in.
      return provideApp(
        registry,
        resolveSessionPtyWebSocketUrl(
          worktreeId,
          paneId,
          session,
          options?.expectedProcessIncarnation,
        ),
      );
    },
    [paneId, registry, session, worktreeId],
  );
  const refreshProjection = useCallback(
    () => invalidateKeys(registry, [keys.surface(surfaceId)]),
    [registry, surfaceId],
  );

  const composerNewline = session?.kind === 'agent_session' ? session.newline : null;
  const handleCustomKey = useCallback(
    (event: KeyboardEvent, sendInput: (data: string) => void) =>
      sendAgentComposerNewline(event, sendInput, composerNewline),
    [composerNewline],
  );
  const attachment = useTerminalAttachmentResource({
    identity: session ? { kind: session.kind, sessionId: session.id } : null,
    placement: { worktreeId, surfaceId, paneId },
    connect: intent.connect,
    mounted: intent.mounted,
    processIncarnation: session?.processIncarnation ?? null,
    attachmentRequest: attachEpoch,
    initiallyInteractive: initialInteractive,
    resolveUrl,
    onStaleProjection: refreshProjection,
    onCustomKey: handleCustomKey,
  });
  const snapshot = attachment.snapshot;
  const sealReason = snapshot.phase === 'sealed' ? snapshot.sealReason : null;
  const socketCode =
    snapshot.notice?.code && isPtyWebSocketErrorCode(snapshot.notice.code)
      ? snapshot.notice.code
      : null;

  // Reset connection-local state whenever the bound session identity changes.
  // Backend status / recovery updates flow through `derivePaneView` and must not
  // tear down a live connection, so they are deliberately not dependencies.
  useEffect(() => {
    setUserAttach(false);
    setAttachEpoch(0);
    autoAttachSessionKeyRef.current = null;
    setStartFreshError(null);
    // A successful "start fresh" intentionally leaves `creating` set until the new
    // session swaps in (so the button stays disabled across the refetch); clearing
    // it here — once that new session is bound — is what re-enables the button.
    setCreating(false);
  }, [sessionId, sessionKind]);

  // A failed or dropped attach releases the resume/reclaim request, so a stopped
  // session falls back to its backend-derived recovery prompt instead of holding
  // a dead terminal open. Running sessions stay connectable via `running`.
  //
  // Recovery normally arrives when the runtime-events push invalidates
  // surfaceDetail and flips the backend status; we also refetch here so the pane
  // does not depend on that push alone if its socket is mid-reconnect.
  useEffect(() => {
    if (sealReason !== null) {
      setUserAttach(false);
      invalidateKeys(registry, [keys.surface(surfaceId)]);
      // A launch-block code over the socket means the same thing as at claim time:
      // reproject the pane from a fresh control-plane snapshot.
      if (isLaunchBlockCode(socketCode)) {
        invalidateKeys(registry, [keys.controlPlane]);
      }
    }
  }, [sealReason, socketCode, registry, surfaceId]);

  const attach = useCallback(() => {
    setUserAttach(true);
    setAttachEpoch((epoch) => epoch + 1);
  }, []);

  useEffect(() => {
    if (!autoAttach || !isAutoAttachableSession(session, launch)) {
      return;
    }

    const sessionKey = `${session.kind}:${session.id}`;
    if (autoAttachSessionKeyRef.current === sessionKey) {
      return;
    }

    autoAttachSessionKeyRef.current = sessionKey;
    attach();
  }, [autoAttach, session, launch, attach]);

  // "Check again" for an unavailable pane: refresh authoritative host facts first,
  // reproject from the fresh snapshot, and only then retry attachment if the
  // harness is now launchable. Repeating the claim against stale facts would just
  // fail the same way. The snapshot read begins after the refresh, so it reflects
  // it; a read that fails attaches nothing (there is no fresh fact to act on).
  const checkAgain = useCallback(async () => {
    setChecking(true);
    try {
      const fresh = await app(
        Effect.andThen(refreshInventory(), Effect.option(refreshAndRead(controlPlaneQuery))),
      );
      if (
        Option.isSome(fresh) &&
        session?.kind === 'agent_session' &&
        harnessLaunch(fresh.value, session.harness).status === 'launchable'
      ) {
        attach();
      }
    } finally {
      setChecking(false);
    }
  }, [app, session, attach]);

  const startFresh = useCallback(() => {
    if (session === null || creating) {
      return;
    }
    setCreating(true);
    setStartFreshError(null);
    void app(createPaneSession(worktreeId, startFreshInputForSession(paneId, session))).then(
      () => {
        // The new session arrives via the surfaceDetail refetch, which swaps the
        // bound session id and resets this hook through the identity effect. We
        // never claim the old (replaced) session.
        invalidateKeys(registry, [keys.surface(surfaceId), keys.workspace]);
      },
      (error: unknown) => {
        // Surface the failure on the recovery prompt itself: "start fresh" is the
        // only valid action on a needs_fresh pane, so a silent re-enable would
        // hide a real failure.
        setStartFreshError(formatRuntimeError(error));
        setCreating(false);
      },
    );
  }, [session, creating, app, worktreeId, paneId, surfaceId, registry]);

  // The terminal-level facts the runtime's projection cannot see. A terminal that
  // failed to build and one whose cold restore never completed say different true
  // things — one never got a terminal, the other holds part of a session it refuses
  // to show — so the view keeps them apart.
  const presentationFailure: TerminalPresentationFailure | null = attachment.failure;
  const connection: PaneConnectionSnapshot = {
    code: socketCode,
    // The idle snapshot (no presentation yet) reads `connecting`, so only a stream
    // that actually opened counts as attached.
    attachRequested:
      userAttach ||
      (attachment.resource !== null &&
        (snapshot.phase === 'attached' || snapshot.phase === 'replaying')),
    sealReason,
    rejoinFailed: attachment.rejoinFailed,
    reconnecting: attachment.reconnecting,
    terminalFailure: presentationFailure
      ? { kind: 'build', detail: presentationFailure.detail }
      : snapshot.readiness.phase === 'failed'
        ? { kind: 'restore', detail: snapshot.readiness.detail }
        : null,
  };
  const view = derivePaneView(session, connection, launch);

  const attention = paneViewAttention(view, paneAttention, session);
  const statusLabel = paneStatusLabel(view, session, attaching(snapshot), snapshot.exit);
  const notice = paneNotice(view, session, snapshot.notice, snapshot.rendererWarning);
  const retainedOutput =
    sealReason !== null && snapshot.readiness.phase === 'revealed' ? attachment.resource : null;

  return {
    view,
    attention,
    statusLabel,
    notice,
    errored: paneViewErrored(view),
    dimmed: paneViewDimmed(view),
    presentation: attachment.resource,
    retainedOutput,
    unattended: attachment.unattended,
    attach,
    startFresh,
    startFreshPending: creating,
    startFreshError,
    checkAgain,
    checking,
  };
}

function resolveSessionPtyWebSocketUrl(
  worktreeId: number,
  paneId: number,
  session: PtyPaneSession,
  expectedProcessIncarnation: string | undefined,
): Effect.Effect<string, Error, RuntimeApi> {
  return Effect.gen(function* () {
    const claim = yield* claimPaneSession(
      worktreeId,
      claimInputForSession(paneId, session, expectedProcessIncarnation),
    );
    const urlEffect =
      session.kind === 'agent_session'
        ? resolveAgentSessionPtyWebSocketUrl(session.id, claim.attachToken)
        : resolveTerminalSessionPtyWebSocketUrl(session.id, claim.attachToken);

    return yield* urlEffect;
  });
}

function isAutoAttachableSession(
  session: PtyPaneSession | null,
  launch: HarnessLaunchProjection,
): session is PtyPaneSession {
  if (session === null || session.status === 'starting' || session.status === 'running') {
    return false;
  }
  if (session.kind === 'terminal_session') {
    return true;
  }
  if (session.recoveryAction === 'create_replacement') {
    return false;
  }
  // Do not auto-attach into a launch the runtime would block: the recovery would
  // create a process and fail. `connect_existing` is pure attach and stays allowed.
  return !(recoveryRequiresProcessCreation(session.recoveryAction) && launch.status === 'blocked');
}

function attaching(snapshot: TerminalAttachmentSnapshot): boolean {
  return snapshot.phase === 'connecting' || snapshot.phase === 'replaying';
}
