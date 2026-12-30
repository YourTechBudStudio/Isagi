import type {
  AgentHarness,
  AgentSessionMetadata,
  ArtifactDescriptorWire,
  ControlPlaneSnapshot,
  HarnessQuotaSnapshot,
  InteractionResponseWire,
  LiveSdkEventWire,
  LiveSdkObservationWire,
  LiveSdkSnapshotWire,
  SurfaceDetail,
  WorkspaceSnapshot,
} from '@isagi/shared/contracts';

import { requestBodyText } from '../request-body.js';
import {
  baseSnapshot,
  quotaSnapshots,
  scenarioEvents,
  T0,
  WORKFLOW_AGENT_TRANSCRIPT,
  type ScenarioName,
} from './scenarios.js';

/**
 * The runtime end of the Chat UI harness: a `fetch` stub that plays one hosted SDK session. The
 * page mounts the production `Surface` (so `GuiController` and everything under it), the real
 * runtime client, transport, decoder and reducer; only the runtime process is replaced.
 *
 * The session is a snapshot plus every event pushed since. A new event stream gets the folded
 * snapshot first, as the runtime's does. Answers behave as the runtime's do: an interaction answer
 * resolves the interaction (and a plan built becomes the approved plan), a prompt is recorded into
 * the history, a stop ends the spawn. Every request is recorded for the spec to read.
 */

export const RUNTIME_ORIGIN = window.location.origin;
export const WORKTREE_ID = 12;
export const SURFACE_ID = 51;
export const PANE_ID = 81;
export const AGENT_SESSION_ID = 181;
/** `?panes=2` adds a second, idle chat beside the scripted one. */
const SECOND_PANE_ID = 82;
const SECOND_SESSION_ID = 182;

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

export interface GuiChatControls {
  readonly play: (scenario: ScenarioName) => void;
  readonly push: (event: LiveSdkEventWire) => void;
  /** Ends every open event stream, as a dropped connection would. */
  readonly dropStreams: () => void;
  /** While set, opening the session fails with this code; `null` restores it. */
  readonly failOpens: (code: string | null) => void;
  /** While set, every prompt is refused with this code; `null` accepts them again. */
  readonly failMessages: (code: string | null) => void;
  /** While true, a swarm Stop is refused. Either way the spec pushes what the swarm does next. */
  readonly failSwarmStops: (fail: boolean) => void;
  /** What `GET /quotas` (and a refresh) answers from now on. */
  readonly setQuotas: (snapshots: readonly HarnessQuotaSnapshot[]) => void;
  /** Holds quota reads and refreshes unanswered until `releaseQuotas`. `?quotas=hold` starts held. */
  readonly holdQuotas: () => void;
  readonly releaseQuotas: () => void;
  /** Holds interaction answers unanswered (still recorded) until `releaseResponds`. */
  readonly holdResponds: () => void;
  readonly releaseResponds: () => void;
  /** Holds `PATCH .../gui/settings` unanswered (still recorded) until `releaseSettings`. */
  readonly holdSettings: () => void;
  readonly releaseSettings: () => void;
  /**
   * Makes `artifact` exist for the probe under each of `candidates`, its read answering `content`;
   * `content: null` keeps it probe-visible but missing on read (`artifact_not_found`).
   */
  readonly setArtifact: (
    candidates: readonly string[],
    artifact: ArtifactDescriptorWire,
    content: string | null,
  ) => void;
  /**
   * What `POST .../gui/compact` does: `start` answers and begins compacting (the spec pushes how it
   * ends), `queue` queues it behind the turn, `lost` accepts it as the stream drops so its events
   * never arrive, a refusal reason refuses it.
   */
  readonly onCompact: (behavior: 'start' | 'queue' | 'lost' | (string & {})) => void;
  /** Answers every rewind preview now waiting; each one waits until this names the first prompt to go, or `null` refuses it. */
  readonly answerRewindPreview: (firstRemovedPromptId: string | null) => void;
  readonly requests: () => readonly RecordedRequest[];
  readonly unmatched: () => readonly string[];
}

interface Stream {
  readonly send: (observation: LiveSdkObservationWire) => void;
  readonly close: () => void;
}

export function installFakeRuntime(): GuiChatControls {
  const params = new URLSearchParams(window.location.search);
  const harness = (params.get('harness') ?? 'claude') as AgentHarness;
  const theme = params.get('theme') === 'light' ? 'light' : 'dark';
  const verbosity = params.get('verbosity') === 'high' ? 'high' : 'medium';
  const executionState = params.get('execution') === 'inactive' ? 'inactive' : 'live';

  let snapshot: LiveSdkSnapshotWire = baseSnapshot(harness);
  if (params.get('empty') === '1') {
    snapshot = { ...snapshot, history: [], context: null };
  }
  let live = executionState === 'live';
  let openFailure: string | null = null;
  let messageFailure: string | null = null;
  let swarmStopsFail = false;
  let compactBehavior = 'start';
  const secondStreams = new Set<Stream>();
  let quotas: readonly HarnessQuotaSnapshot[] = quotaSnapshots();
  let quotaGate: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
  const holdQuotas = () => {
    if (quotaGate !== null) return;
    let release = () => undefined as void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    quotaGate = { promise, release };
  };
  if (params.get('quotas') === 'hold') holdQuotas();
  let respondGate: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
  let settingsGate: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
  const streams = new Set<Stream>();
  const requests: RecordedRequest[] = [];
  const unmatched: string[] = [];
  const rewindPreviews: ((firstRemovedPromptId: string | null) => void)[] = [];
  const artifactsByCandidate = new Map<string, ArtifactDescriptorWire>();
  const artifactContent = new Map<string, string | null>();

  const push = (event: LiveSdkEventWire) => {
    snapshot = fold(snapshot, event);
    for (const stream of streams) stream.send(event);
  };

  const controls: GuiChatControls = {
    play: (scenario) => {
      for (const event of scenarioEvents(scenario, harness)) push(event);
    },
    push,
    dropStreams: () => {
      for (const stream of [...streams]) stream.close();
    },
    failOpens: (code) => {
      openFailure = code;
    },
    failMessages: (code) => {
      messageFailure = code;
    },
    onCompact: (behavior) => {
      compactBehavior = behavior;
    },
    failSwarmStops: (fail) => {
      swarmStopsFail = fail;
    },
    setQuotas: (snapshots) => {
      quotas = snapshots;
    },
    holdQuotas,
    holdResponds: () => {
      if (respondGate !== null) return;
      let release = () => undefined as void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      respondGate = { promise, release };
    },
    releaseResponds: () => {
      const gate = respondGate;
      respondGate = null;
      gate?.release();
    },
    holdSettings: () => {
      if (settingsGate !== null) return;
      let release = () => undefined as void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      settingsGate = { promise, release };
    },
    releaseSettings: () => {
      const gate = settingsGate;
      settingsGate = null;
      gate?.release();
    },
    releaseQuotas: () => {
      const gate = quotaGate;
      quotaGate = null;
      gate?.release();
    },
    setArtifact: (candidates, artifact, content) => {
      for (const candidate of candidates) artifactsByCandidate.set(candidate, artifact);
      artifactContent.set(artifact.key, content);
    },
    answerRewindPreview: (firstRemovedPromptId) => {
      for (const answerPreview of rewindPreviews.splice(0)) answerPreview(firstRemovedPromptId);
    },
    requests: () => [...requests],
    unmatched: () => [...unmatched],
  };

  const answer = (requestId: string, response: InteractionResponseWire) => {
    const active = snapshot.activeInteraction;
    if (active === null || active.requestId !== requestId) {
      return failure(404, 'interaction_not_found', 'No such interaction.');
    }
    const outcome =
      response.kind === 'approval'
        ? response.optionId === 'deny'
          ? 'denied'
          : 'approved'
        : response.kind === 'question'
          ? response.cancelled
            ? 'cancelled'
            : 'answered'
          : response.decision === 'build'
            ? 'approved'
            : 'revised';
    push({ _tag: 'InteractionResolved', requestId, kind: active.kind, outcome });
    if (active.kind === 'plan' && response.kind === 'plan' && response.decision === 'build') {
      push({
        _tag: 'PlanApproved',
        plan: {
          ...active.plan,
          nativeSessionId: snapshot.sessionId ?? 'native-1',
          buildMode: response.buildMode,
          approvedAt: T0,
        },
      });
    }
    return success({ resolvedAt: new Date(T0).toISOString() });
  };

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      window.location.origin,
    );
    if (url.origin !== RUNTIME_ORIGIN || !url.pathname.startsWith('/api/')) {
      return realFetch(input as RequestInfo, init);
    }
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace('/api/v1', '');
    const gui = `/agent-sessions/${AGENT_SESSION_ID}/gui`;
    // An upload's body is the image's bytes; every other body is JSON.
    const upload = method === 'POST' && path === `${gui}/attachments`;
    const text = upload ? undefined : requestBodyText(init?.body);
    const body: unknown = text === undefined ? null : JSON.parse(text);
    requests.push({ method, path, body });

    if (method === 'GET' && path === '/workspace') return success(workspaceSnapshot());
    if (method === 'GET' && path === '/control-plane') return success(controlPlane());
    if (method === 'GET' && path === '/workspace/durable-sessions') {
      return success({ agentSessions: [], terminalSessions: [] });
    }
    if (method === 'GET' && path === `/surfaces/${SURFACE_ID}`) {
      return success(
        surface(projection(harness, live ? 'live' : 'inactive'), params.get('panes') === '2'),
      );
    }
    if (method === 'PUT' && path === `/worktrees/${WORKTREE_ID}/environment-focus`) {
      return success({
        worktreeId: WORKTREE_ID,
        activeSurfaceId: SURFACE_ID,
        activePaneId: PANE_ID,
      });
    }
    // What the command palette (mounted on `?palette=1`) reads when it opens: nothing to list.
    if (method === 'GET' && path === `/worktrees/${WORKTREE_ID}/commands`) {
      return success({
        worktreeId: WORKTREE_ID,
        status: 'configured',
        commands: [],
        removedCommands: [],
      });
    }
    if (method === 'POST' && path === '/workflows/descriptors') return success({ workflows: [] });
    if (method === 'GET' && path === '/client-settings') {
      return success({
        terminal: {
          scrollbackLines: 5_000,
          cache: { idleTtlMinutes: 180, maxHiddenSessions: 8, maxEstimatedBufferMiB: 64 },
        },
        appearance: { theme },
        chat: { verbosity },
      });
    }
    if (method === 'GET' && path === '/quotas') {
      await quotaGate?.promise;
      return success({ harnesses: quotas });
    }
    if (method === 'POST' && path === '/quotas/refresh') {
      await quotaGate?.promise;
      return success({ harnesses: quotas });
    }

    if (upload) {
      const filename = url.searchParams.get('filename') ?? 'image.png';
      return success({
        id: `att-${requests.length}`,
        filename,
        mimeType: 'image/png',
        byteSize: 68,
        previewUrl: `${gui}/attachments/att-${requests.length}`,
      });
    }
    if (method === 'POST' && path === `${gui}/open`) {
      if (openFailure !== null) return failure(500, openFailure, 'The fixture refused to open.');
      live = true;
      return success({ executionId: 'exec-1', generation: 1 });
    }
    // The next session starts from the scenario's own snapshot, swarm included.
    if (method === 'POST' && path === `${gui}/reset`)
      return success({ executionId: 'exec-2', generation: 2 });
    if (method === 'GET' && path === `${gui}/events`) {
      if (!live) return failure(409, 'gui_session_not_live', 'The session is not live.');
      return eventStream(snapshot, streams, init?.signal);
    }
    if (method === 'POST' && path === `${gui}/messages`) {
      const message = body as { readonly id: string; readonly prompt: string };
      if (messageFailure !== null) {
        const status = messageFailure === 'gui_action_failed' ? 500 : 409;
        return failure(status, messageFailure, 'The fixture refused the prompt.');
      }
      if (!snapshot.history.some((entry) => entry._tag === 'prompt' && entry.id === message.id)) {
        push({
          _tag: 'Entry',
          entry: {
            _tag: 'prompt',
            parentToolUseId: null,
            text: message.prompt,
            isMeta: false,
            id: message.id,
            createdAt: T0,
          },
        });
      }
      return success({ id: message.id, acceptedAt: new Date(T0).toISOString() });
    }
    if (method === 'POST' && path === `${gui}/compact`) {
      const { instructions = null } = body as { readonly instructions?: string };
      const id = `compact-${requests.length}`;
      const acceptedAt = new Date(T0).toISOString();
      if (compactBehavior === 'queue') {
        push({
          _tag: 'QueuedPromptsChanged',
          queuedPrompts: [
            ...(snapshot.queuedPrompts ?? []),
            {
              id,
              kind: 'compact',
              prompt: '/compact',
              modifiers: [],
              attachments: [],
              queuedAt: T0,
            },
          ],
        });
        return success({ id, acceptedAt, queued: true });
      }
      if (compactBehavior === 'lost') {
        controls.dropStreams();
        return success({ id, acceptedAt, queued: false });
      }
      if (compactBehavior !== 'start') {
        return failure(409, 'gui_compact_refused', 'The fixture refused to compact.', {
          reason: compactBehavior,
        });
      }
      push({
        _tag: 'CompactionState',
        compacting: true,
        startedAt: Date.now(),
        trigger: 'manual',
        instructions,
      });
      return success({ id, acceptedAt, queued: false });
    }
    if (method === 'GET' && path === `/agent-sessions/${SECOND_SESSION_ID}/gui/events`) {
      return eventStream(baseSnapshot(harness), secondStreams, init?.signal);
    }
    if (method === 'POST' && path === `${gui}/interrupt`) {
      push({
        _tag: 'Entry',
        entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
      });
      push({ _tag: 'Settled' });
      return success({ interruptedAt: new Date(T0).toISOString() });
    }
    const respond = new RegExp(`^${gui}/interactions/([^/]+)/respond$`).exec(path);
    if (method === 'POST' && respond) {
      await respondGate?.promise;
      return answer(decodeURIComponent(respond[1]!), body as InteractionResponseWire);
    }
    if (method === 'PATCH' && path === `${gui}/settings`) {
      await settingsGate?.promise;
      // Option picks merge per key, as the runtime applies `setOption(key, id)` per entry.
      const { options, ...rest } = body as { readonly options?: Record<string, string> };
      const settings = {
        ...snapshot.settings,
        ...rest,
        options: { ...snapshot.settings.options, ...options },
        effectiveOptions: { ...snapshot.settings.effectiveOptions, ...options },
      };
      push({ _tag: 'SettingsChanged', settings });
      return success({ settings });
    }
    const stop = new RegExp(`^${gui}/spawns/([^/]+)/stop$`).exec(path);
    if (method === 'POST' && stop) {
      const spawnId = decodeURIComponent(stop[1]!);
      const spawn = snapshot.spawns.find((candidate) => candidate.id === spawnId);
      if (spawn === undefined) return failure(404, 'spawn_not_found', 'No such spawn.');
      const startedAt = spawn.stretches.at(-1)?.startedAt ?? null;
      push({
        _tag: 'SpawnUpserted',
        spawn: {
          ...spawn,
          status: 'stopped',
          stretches: [{ state: 'ended', startedAt, endedAt: T0 }],
        },
      });
      return success({ stoppedAt: new Date(T0).toISOString() });
    }
    if (method === 'POST' && path === `${gui}/swarm/stop`) {
      return swarmStopsFail
        ? failure(500, 'gui_action_failed', 'The fixture refused to stop the swarm.')
        : success({ stoppedAt: new Date(T0).toISOString() });
    }
    if (method === 'POST' && new RegExp(`^${gui}/spawns/[^/]+/messages$`).test(path)) {
      return success({ sentAt: new Date(T0).toISOString() });
    }
    if (
      method === 'GET' &&
      new RegExp(`^${gui}/spawns/[^/]+/agents/[^/]+/transcript$`).test(path)
    ) {
      return success({ entries: WORKFLOW_AGENT_TRANSCRIPT });
    }

    if (method === 'POST' && path === `${gui}/artifacts/probe`) {
      const { candidates } = body as { readonly candidates: readonly string[] };
      return success({
        artifacts: candidates.flatMap((candidate) => {
          const artifact = artifactsByCandidate.get(candidate);
          return artifact === undefined ? [] : [{ candidate, artifact }];
        }),
      });
    }
    if (method === 'POST' && path === `${gui}/rewind/preview`) {
      const firstRemovedPromptId = await new Promise<string | null>((resolve) => {
        rewindPreviews.push(resolve);
      });
      return firstRemovedPromptId === null
        ? failure(409, 'gui_rewind_refused', 'Rewind refused.', { reason: 'busy' })
        : success({
            canRewind: true,
            firstRemovedPromptId,
            filesStatus: 'unsupported',
            files: null,
          });
    }
    if (method === 'POST' && path === `${gui}/rewind`)
      return success({ rewoundAt: new Date(T0).toISOString(), filesReverted: 0 });
    if (method === 'POST' && path === `${gui}/artifacts/read`) {
      const { key } = body as { readonly key: string };
      const content = artifactContent.get(key);
      if (content === undefined || content === null) {
        return failure(404, 'artifact_not_found', 'The fixture has no such artifact.');
      }
      const descriptor = [...artifactsByCandidate.values()].find((item) => item.key === key);
      return success({
        content,
        format: descriptor?.format ?? 'markdown',
        byteSize: content.length,
      });
    }
    if (method === 'POST' && path === `${gui}/artifacts/open`) {
      // As the runtime does: dedupe by key in place, stamp new entries, broadcast the list.
      const { artifact } = body as { readonly artifact: ArtifactDescriptorWire };
      const current = snapshot.openedArtifacts ?? [];
      const artifacts = current.some((item) => item.key === artifact.key)
        ? current
        : [...current, { ...artifact, openedAt: T0 }];
      push({ _tag: 'OpenedArtifactsChanged', artifacts });
      return success({ artifacts });
    }

    unmatched.push(`${method} ${path}`);
    console.error('[gui-chat test support] no route for', method, path);
    return failure(404, 'api_route_not_found', `No fixture route for ${method} ${path}`);
  };

  return controls;
}

/** The runtime's fold, reduced to what a new stream's snapshot needs. */
function fold(snapshot: LiveSdkSnapshotWire, event: LiveSdkEventWire): LiveSdkSnapshotWire {
  switch (event._tag) {
    case 'Entry':
      return { ...snapshot, history: [...snapshot.history, event.entry] };
    case 'SpawnUpserted':
      return {
        ...snapshot,
        spawns: [...snapshot.spawns.filter((spawn) => spawn.id !== event.spawn.id), event.spawn],
      };
    case 'InteractionRequested':
      return { ...snapshot, activeInteraction: event.interaction };
    case 'InteractionResolved':
      return snapshot.activeInteraction?.requestId === event.requestId
        ? { ...snapshot, activeInteraction: null }
        : snapshot;
    case 'InteractionQueueChanged':
      return { ...snapshot, waitingInteractions: event.waiting };
    case 'SwarmUpdated':
      return {
        ...snapshot,
        swarm:
          event.swarm === null
            ? null
            : { ...event.swarm, messages: snapshot.swarm?.messages ?? [] },
      };
    case 'SwarmMessages':
      return snapshot.swarm == null
        ? snapshot
        : {
            ...snapshot,
            swarm: {
              ...snapshot.swarm,
              messages: [...snapshot.swarm.messages, ...event.messages],
            },
          };
    case 'PlanApproved':
      return { ...snapshot, approvedPlan: event.plan };
    case 'SettingsChanged':
      return { ...snapshot, settings: event.settings };
    case 'Settled':
      return { ...snapshot, busy: false };
    case 'CompactionState':
      return {
        ...snapshot,
        busy: snapshot.busy || event.compacting,
        compactingStartedAt: event.compacting ? (event.startedAt ?? T0) : null,
        compactingTrigger: event.compacting ? (event.trigger ?? null) : null,
        compactingInstructions: event.compacting ? (event.instructions ?? null) : null,
      };
    case 'CompactionUpdated':
      return {
        ...snapshot,
        history: snapshot.history.map((entry) =>
          entry._tag === 'compaction' && entry.id === event.compaction.id
            ? event.compaction
            : entry,
        ),
      };
    case 'ContextUpdated':
      return {
        ...snapshot,
        context: event.context,
        sessionCostUsd: event.sessionCostUsd,
        sessionTokens: event.sessionTokens ?? null,
        cacheHitRate: event.cacheHitRate,
      };
    case 'QueuedPromptsChanged':
      return { ...snapshot, queuedPrompts: event.queuedPrompts };
    case 'OpenedArtifactsChanged':
      return { ...snapshot, openedArtifacts: event.artifacts };
    default:
      return snapshot;
  }
}

function eventStream(
  snapshot: LiveSdkSnapshotWire,
  streams: Set<Stream>,
  signal: AbortSignal | null | undefined,
): Response {
  const encoder = new TextEncoder();
  let stream: Stream | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const current: Stream = {
        send: (observation) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(observation)}\n\n`));
          } catch {
            streams.delete(current);
          }
        },
        close: () => {
          streams.delete(current);
          try {
            controller.close();
          } catch {
            // Already cancelled by the reader.
          }
        },
      };
      stream = current;
      streams.add(current);
      controller.enqueue(encoder.encode(': open\n\n'));
      current.send(snapshot);
      signal?.addEventListener('abort', () => current.close());
    },
    cancel() {
      if (stream) streams.delete(stream);
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function projection(
  harness: AgentHarness,
  executionState: 'live' | 'inactive',
): AgentSessionMetadata {
  return {
    id: AGENT_SESSION_ID,
    paneId: PANE_ID,
    worktreeId: WORKTREE_ID,
    harness,
    cwd: '/work/isagi',
    harnessSessionId: 'native-1',
    statusReason: null,
    recoveryAction: 'connect_existing',
    interaction: {
      mode: 'gui',
      generation: 1,
      fluidcast: 'unavailable',
      executionId: executionState === 'live' ? 'exec-1' : null,
      executionState,
      fault: null,
    },
    newline: '\n',
    status: 'running',
    processIncarnation: null,
    diagnosticCode: null,
    diagnosticDetail: null,
    createdAt: '2026-12-13T09:00:00.000Z',
    updatedAt: '2026-12-13T09:00:00.000Z',
    lastSeenAt: null,
  };
}

const leaf = (nodeId: string, paneId: number) => ({
  kind: 'leaf' as const,
  nodeId,
  paneId,
  collapsed: false,
});

function surface(agentSession: AgentSessionMetadata, split: boolean): SurfaceDetail {
  return {
    id: SURFACE_ID,
    worktreeId: WORKTREE_ID,
    title: 'Chat',
    layout: split
      ? {
          kind: 'split',
          nodeId: 'root',
          axis: 'row',
          sizing: 'manual',
          children: [leaf('left', PANE_ID), leaf('right', SECOND_PANE_ID)],
          weights: [50, 50],
        }
      : leaf('only', PANE_ID),
    activePaneId: PANE_ID,
    panes: [
      {
        id: PANE_ID,
        surfaceId: SURFACE_ID,
        title: `${agentSession.harness} · chat`,
        sortOrder: 0,
        session: { kind: 'agent_session', agentSession },
      },
      ...(split
        ? [
            {
              id: SECOND_PANE_ID,
              surfaceId: SURFACE_ID,
              title: 'second · chat',
              sortOrder: 1,
              session: {
                kind: 'agent_session' as const,
                agentSession: { ...agentSession, id: SECOND_SESSION_ID, paneId: SECOND_PANE_ID },
              },
            },
          ]
        : []),
    ],
  };
}

function workspaceSnapshot(): WorkspaceSnapshot {
  return {
    projects: [
      {
        id: 1,
        name: 'isagi',
        rootPath: '/work/isagi',
        kind: 'git',
        status: 'present',
        worktrees: [
          {
            id: WORKTREE_ID,
            projectId: 1,
            title: 'feat/chat-ui',
            path: '/work/isagi',
            branch: 'feat/chat-ui',
            head: 'abcdef0',
            isRoot: false,
            parked: false,
            activeSurfaceId: SURFACE_ID,
            surfaces: [
              {
                id: SURFACE_ID,
                title: 'Chat',
                activePaneId: PANE_ID,
                panes: [{ id: PANE_ID, kind: 'agent_session', harness: 'claude' }],
              },
            ],
          },
        ],
      },
    ],
  };
}

function controlPlane(): ControlPlaneSnapshot {
  return {
    onboardingComplete: true,
    configStatus: 'valid',
    configDiagnostic: null,
    policyRevision: 'rev-1',
    inventory: { status: 'ready', generation: 1, environment: 'trusted' },
    harnesses: [],
    reconciliation: {
      desiredFingerprint: null,
      runningFingerprint: null,
      lastCompletedFingerprint: null,
      lastAppliedFingerprint: null,
      lastResult: null,
    },
    tools: {
      codeServer: { status: 'ready', version: '4.135.0' },
      chromium: { status: 'ready', version: '159.0.8154.112' },
    },
  };
}

function success(data: unknown): Response {
  return new Response(JSON.stringify({ data, meta: { requestId: 'req-gui-fixture' } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function failure(status: number, code: string, message: string, data?: unknown): Response {
  return new Response(
    JSON.stringify({ error: { code, status, message, requestId: 'req-gui-fixture', data } }),
    { status, headers: { 'content-type': 'application/json' } },
  );
}
