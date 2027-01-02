import type { Page, Route, WebSocketRoute } from '@playwright/test';

import type {
  AttentionSource,
  AttentionState,
  CommandStatus,
  SurfaceLayoutNode,
  WorkflowRunSummary,
} from '@isagi/shared/contracts';

import { workflowSummaryFixture } from '../../../src/lib/workspace/workflow/test-support.js';
import { baseSnapshot, quotaSnapshots } from '../../fixture/test-support/gui-chat/scenarios.js';
import { buildWorld, descriptorFor, PIN_ONE } from '../../fixture/workflow-inspector/world.js';

/**
 * One faked runtime for the phone shell: a workspace with several projects, worktrees and surfaces,
 * and panes of every kind the shell treats differently. It plays the runtime from outside the page,
 * as the other startup specs do, except for the Chat UI's event stream: a routed response cannot
 * stay open, so that one is answered in the page.
 */

export const MAIN = 10;
export const FEATURE = 11;
/** The surface the runtime says was last open: a chat and a terminal over a browser. */
export const SHELL_SURFACE = 501;
export const REVIEW_SURFACE = 502;
export const NOTES_SURFACE = 503;
export const FEATURE_SURFACE = 511;
/** In reading order: `CHAT`, `AGENT_TERMINAL`, `BROWSER`. Their ids are deliberately not. */
export const CHAT = 603;
export const AGENT_TERMINAL = 601;
export const BROWSER = 602;

type FakePane = {
  readonly id: number;
  title: string;
} & (
  | { kind: 'agent'; harness: 'claude' | 'codex'; mode: 'gui' | 'terminal'; status?: string }
  | { kind: 'terminal' }
  | { kind: 'browser' }
  | { kind: 'editor' }
);

interface FakeSurface {
  readonly id: number;
  title: string;
  activePaneId: number | null;
  panes: FakePane[];
  layout: SurfaceLayoutNode | null;
}

interface FakeWorktree {
  readonly id: number;
  readonly title: string;
  activeSurfaceId: number | null;
  surfaces: FakeSurface[];
}

export interface PhoneRuntimeOptions {
  readonly theme?: 'dark' | 'light';
  readonly activePaneId?: number;
  readonly attention?: readonly AttentionSource[];
  readonly runs?: readonly WorkflowRunSummary[];
  /** Makes the Notes surface hold the worktree's editor instead of a terminal. */
  readonly editor?: boolean;
  /** Shows the browser's page as a phone, as a desktop may have left it. */
  readonly browserDevice?: boolean;
  /** A JPEG the browser's page looks like. */
  readonly browserFrame?: Buffer;
  /** Overrides what the browser's page says about itself. */
  readonly browserPage?: Record<string, unknown>;
  /** Chats with nothing said yet, whose composer sits mid-pane and opens its menus downward. */
  readonly emptyChat?: boolean;
}

const leaf = (paneId: number): SurfaceLayoutNode => ({
  kind: 'leaf',
  nodeId: `leaf-${paneId}`,
  paneId,
  collapsed: false,
});

const split = (
  axis: 'row' | 'column',
  nodeId: string,
  children: SurfaceLayoutNode[],
): SurfaceLayoutNode => ({
  kind: 'split',
  nodeId,
  axis,
  sizing: 'auto',
  weights: children.map(() => 1 / children.length),
  children,
});

/** The same layout with `paneId`'s leaf replaced. */
const splitLeaf = (
  node: SurfaceLayoutNode,
  paneId: number,
  replace: (leaf: SurfaceLayoutNode) => SurfaceLayoutNode,
): SurfaceLayoutNode =>
  node.kind === 'leaf'
    ? node.paneId === paneId
      ? replace(node)
      : node
    : { ...node, children: node.children.map((child) => splitLeaf(child, paneId, replace)) };

export const agentAttention = (
  worktreeId: number,
  surfaceId: number,
  paneId: number,
  attention: AttentionState,
): AttentionSource => ({
  worktreeId,
  surfaceId,
  paneId,
  source: { kind: 'agent_session', id: 1_000 + paneId },
  attention,
});

/** A run on `surfaceId` waiting for an answer. */
export const waitingRun = (
  surfaceId: number,
  questions: readonly object[] = [
    { kind: 'confirm', key: 'ship', label: 'Ship it?', required: false },
    { kind: 'text', key: 'note', label: 'Anything to add?', required: false },
  ],
): WorkflowRunSummary =>
  workflowSummaryFixture({
    runId: 77,
    title: 'Review',
    status: 'waiting',
    surfaceId,
    current: {
      executionId: 9,
      invocationId: 1,
      graphKey: 'root',
      nodeId: 'ask',
      nodeKind: 'operation',
      label: null,
      wait: { kind: 'user_input', questions } as never,
    },
  });

export async function installPhoneRuntime(page: Page, options: PhoneRuntimeOptions = {}) {
  const worktrees: FakeWorktree[] = [
    {
      id: MAIN,
      title: 'main',
      activeSurfaceId: SHELL_SURFACE,
      surfaces: [
        {
          id: SHELL_SURFACE,
          title: 'Mobile shell',
          activePaneId: options.activePaneId ?? CHAT,
          layout: split('column', 'root', [
            split('row', 'top', [leaf(CHAT), leaf(AGENT_TERMINAL)]),
            leaf(BROWSER),
          ]),
          panes: [
            {
              id: AGENT_TERMINAL,
              title: 'Claude in a terminal',
              kind: 'agent',
              harness: 'claude',
              mode: 'terminal',
            },
            { id: BROWSER, title: 'Docs', kind: 'browser' },
            { id: CHAT, title: 'Plan the shell', kind: 'agent', harness: 'claude', mode: 'gui' },
          ],
        },
        {
          id: REVIEW_SURFACE,
          title: 'Review workflow',
          activePaneId: 611,
          layout: leaf(611),
          panes: [{ id: 611, title: 'Reviewer', kind: 'agent', harness: 'codex', mode: 'gui' }],
        },
        {
          id: NOTES_SURFACE,
          title: 'Notes',
          activePaneId: 621,
          layout: leaf(621),
          panes: [
            options.editor
              ? { id: 621, title: 'Editor', kind: 'editor' }
              : { id: 621, title: 'zsh', kind: 'terminal' },
          ],
        },
      ],
    },
    {
      id: FEATURE,
      title: 'feat/mobile-shell',
      activeSurfaceId: FEATURE_SURFACE,
      surfaces: [
        {
          id: FEATURE_SURFACE,
          title: 'Player bug',
          activePaneId: 631,
          layout: leaf(631),
          panes: [{ id: 631, title: 'Player bug', kind: 'agent', harness: 'claude', mode: 'gui' }],
        },
      ],
    },
  ];
  const commands: { name: string; status: CommandStatus; ports: unknown[] }[] = [
    {
      name: 'dev',
      status: 'running',
      ports: [
        {
          port: 5173,
          envVar: 'PORT',
          urls: [{ label: 'app', path: '/', url: 'http://localhost:5173/' }],
        },
      ],
    },
    { name: 'storybook', status: 'failed', ports: [] },
    { name: 'typecheck', status: 'stopped', ports: [] },
  ];
  let runs = [...(options.runs ?? [])];
  let attention = [...(options.attention ?? [])];
  let nextId = 900;
  const history = buildWorld({
    runId: 77,
    scenario: 'waiting_questions',
    pin: PIN_ONE,
    longHistory: false,
    replyArrived: false,
    extraEvents: [],
  });
  const requests: { method: string; path: string; body: unknown }[] = [];
  const refusals = new Map<string, string>();
  const gates = new Map<string, Promise<void>>();
  const browserMessages: { paneId: number; message: Record<string, unknown> }[] = [];
  const browserStreamUrls: string[] = [];
  const browserSockets = new Map<number, { send: (data: string | Buffer) => void }>();
  /** Who holds the browser's page. */
  let browserControl: Record<string, unknown> = UNCLAIMED;
  const browserStates = new Map<number, () => void>();
  const eventSockets: { send: (data: string) => void; close: () => unknown }[] = [];
  let eventsAnswer = true;
  const terminals = new Map<number, FakeTerminalProcess>();
  const terminal = (paneId: number): FakeTerminalProcess => {
    const known = terminals.get(paneId);
    if (known) return known;
    const process: FakeTerminalProcess = {
      input: [],
      resizes: [],
      claims: [],
      attached: 0,
      claimRefusal: null,
      replay: null,
      socket: null,
    };
    terminals.set(paneId, process);
    return process;
  };

  const surfaces = () => worktrees.flatMap((worktree) => worktree.surfaces);
  const surfaceOf = (paneId: number) =>
    surfaces().find((surface) => surface.panes.some((pane) => pane.id === paneId));

  const emit = (type: string, payload: unknown) => {
    for (const socket of eventSockets) {
      socket.send(
        JSON.stringify({
          id: `event-${++nextId}`,
          type,
          occurredAt: new Date().toISOString(),
          payload,
        }),
      );
    }
  };

  const session = (worktreeId: number, pane: FakePane) => {
    const base = {
      paneId: pane.id,
      worktreeId,
      cwd: '/repo/isagi',
      statusReason: null,
      status: 'running',
      processIncarnation: `process-${pane.id}`,
      diagnosticCode: null,
      diagnosticDetail: null,
      createdAt: '2026-12-13T09:00:00.000Z',
      updatedAt: '2026-12-13T09:00:00.000Z',
      lastSeenAt: null,
    };
    if (pane.kind === 'terminal') {
      return {
        kind: 'terminal_session',
        terminalSession: { ...base, id: 1_000 + pane.id, shellCommand: 'zsh', shellArgs: [] },
      };
    }
    if (pane.kind === 'editor') {
      return {
        kind: 'editor_context',
        editorContext: editorFacts(worktreeId, pane.id),
      };
    }
    if (pane.kind === 'browser') {
      return {
        kind: 'browser_session',
        browserSession: {
          paneId: pane.id,
          id: 1_000 + pane.id,
          worktreeId,
          targetId: `durable:${pane.id}`,
          lastUrl: 'http://localhost:3000/',
          title: pane.title,
          profileId: 'default',
          originArtifactKey: null,
          navigationError: null,
          failureReason: null,
          failureDiagnostic: null,
          missingLibraries: [],
          ...browserState,
          control: browserControl,
        },
      };
    }
    return {
      kind: 'agent_session',
      agentSession: {
        ...base,
        id: 1_000 + pane.id,
        harness: pane.harness,
        harnessSessionId: 'native-1',
        recoveryAction: 'connect_existing',
        status: pane.status ?? 'running',
        newline: '\n',
        interaction:
          pane.mode === 'gui'
            ? {
                mode: 'gui',
                generation: 1,
                fluidcast: 'unavailable',
                executionId: `exec-${pane.id}`,
                executionState: 'live',
                fault: null,
              }
            : { mode: 'terminal', generation: 2, fluidcast: 'unavailable', guiSupported: true },
      },
    };
  };

  const workspace = () => ({
    projects: [
      {
        id: 1,
        name: 'isagi',
        kind: 'git',
        rootPath: '/repo/isagi',
        status: 'present',
        worktrees: worktrees.map((worktree) => ({
          id: worktree.id,
          projectId: 1,
          title: worktree.title,
          path: `/repo/${worktree.title}`,
          branch: worktree.title,
          head: 'abcdef0',
          isRoot: worktree.id === MAIN,
          parked: false,
          activeSurfaceId: worktree.activeSurfaceId,
          surfaces: worktree.surfaces.map((surface) => ({
            id: surface.id,
            title: surface.title,
            activePaneId: surface.activePaneId,
            panes: surface.panes.map((pane) =>
              pane.kind === 'agent'
                ? { id: pane.id, kind: 'agent_session', harness: pane.harness }
                : pane.kind === 'terminal' || pane.kind === 'editor'
                  ? {
                      id: pane.id,
                      kind: pane.kind === 'editor' ? 'editor_context' : 'terminal_session',
                    }
                  : {
                      id: pane.id,
                      kind: 'browser_session',
                      browserSessionId: 1_000 + pane.id,
                      originArtifactKey: null,
                      lastUrl: 'http://localhost:3000/',
                    },
            ),
          })),
        })),
      },
      {
        id: 2,
        name: 'fluidcast',
        kind: 'git',
        rootPath: '/repo/fluidcast',
        status: 'missing',
        missingReason: 'not_found',
        worktrees: [],
      },
    ],
  });

  const detail = (surface: FakeSurface) => {
    const worktreeId = worktrees.find((item) => item.surfaces.includes(surface))!.id;
    return {
      id: surface.id,
      worktreeId,
      title: surface.title,
      layout: surface.layout,
      activePaneId: surface.activePaneId,
      panes: surface.panes.map((pane, sortOrder) => ({
        id: pane.id,
        surfaceId: surface.id,
        title: pane.title,
        sortOrder,
        session: session(worktreeId, pane),
      })),
    };
  };

  const reply = (route: Route, data: unknown) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data, meta: { requestId: 'phone-spec' } }),
    });
  const refuse = (route: Route, code: string) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code, status: 500, message: 'The fixture refused.', requestId: 'phone-spec' },
      }),
    });

  // --- Sockets -----------------------------------------------------------------------------------

  await page.routeWebSocket(/\/api\/v1\/events$/, (socket) => {
    eventSockets.push(socket);
    socket.onMessage((data) => {
      const { type } = JSON.parse(String(data)) as { type: string };
      if (!eventsAnswer) return;
      if (type === 'attention_snapshot_requested') {
        emit('attention_snapshot', { sources: attention });
      }
      if (type === 'workflow_run_snapshot_requested') {
        emit('workflow_run_snapshot', { summaries: runs });
      }
    });
  });

  await page.routeWebSocket(/\/(agent|terminal)-sessions\/\d+\/attach/, (socket) => {
    const paneId = Number(/sessions\/(\d+)/.exec(socket.url())![1]) - 1_000;
    const send = (message: unknown) => socket.send(JSON.stringify(message));
    const process = terminal(paneId);
    process.socket = socket;
    process.attached += 1;
    const text = [
      '~/isagi  \u001b[2mfeat/mobile-shell\u001b[0m',
      '',
      '> run the web checks and fix what breaks',
      '',
      '\u001b[32m●\u001b[0m Bash(pnpm --filter web check)',
      '  42 files checked, 1 error',
      '',
    ].join('\r\n');
    const replay = process.replay ?? text;
    send({ type: 'session', status: 'running', processIncarnation: `process-${paneId}` });
    send({ type: 'replay_start', bytes: replay.length });
    send({ type: 'output', data: replay, replay: true });
    send({ type: 'replay_end' });
    socket.onMessage((data) => {
      const message = JSON.parse(String(data)) as
        | { readonly type: 'input'; readonly data: string }
        | { readonly type: 'resize'; readonly cols: number; readonly rows: number };
      if (message.type === 'input') process.input.push(message.data);
      if (message.type === 'resize')
        process.resizes.push({ cols: message.cols, rows: message.rows });
    });
  });

  await page.routeWebSocket(/\/commands\/log-stream/, (socket) => {
    const name = new URL(socket.url()).searchParams.get('commandName') ?? 'dev';
    const send = (message: unknown) => socket.send(JSON.stringify(message));
    const text = `$ pnpm ${name}\r\n\r\nVITE ready in 412 ms\r\nLocal: http://localhost:5173/\r\n`;
    send({
      type: 'command_log_state',
      worktreeId: MAIN,
      commandName: name,
      status: 'running',
      latestRun: latestRun('running'),
      live: true,
    });
    send({ type: 'replay_start', bytes: text.length });
    send({ type: 'output', data: text, replay: true });
    send({ type: 'replay_end' });
    socket.onMessage(() => {});
  });

  await page.routeWebSocket(/\/browser\/targets\/[^/?]+\/stream/, (socket) => {
    const target = decodeURIComponent(/targets\/([^/?]+)\/stream/.exec(socket.url())![1]!);
    const paneId = Number(target.split(':')[1]);
    browserStreamUrls.push(socket.url());
    browserSockets.set(paneId, socket);
    const sendState = (size: { width: number; height: number }) => {
      browserStates.set(paneId, () => sendState(size));
      socket.send(
        JSON.stringify({
          type: 'state',
          url: 'http://localhost:3000/',
          title: 'Docs',
          navigationError: null,
          ...browserState,
          viewport: {
            ...browserState.viewport,
            ...(options.browserDevice
              ? { width: 390, height: 844, presetId: 'mobile_standard', mobile: true }
              : size),
          },
          control: browserControl,
          ...options.browserPage,
        }),
      );
    };
    sendState(browserState.viewport);
    if (options.browserFrame) socket.send(options.browserFrame);
    socket.onMessage((data) => {
      if (typeof data !== 'string') return;
      const message = JSON.parse(data) as Record<string, unknown>;
      browserMessages.push({ paneId, message });
      if (message.type === 'resize') {
        sendState({ width: message.width as number, height: message.height as number });
      }
    });
  });

  // The page answers its own chat streams; see the note at the top.
  await page.addInitScript(
    (snapshots) => {
      const realFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const match = /\/agent-sessions\/\d+\/gui\/events/.exec(url);
        if (!match) return realFetch(input, init);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(`: open\n\ndata: ${JSON.stringify(snapshots)}\n\n`),
            );
          },
        });
        return Promise.resolve(
          new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        );
      };
    },
    {
      ...baseSnapshot('claude'),
      ...(options.emptyChat ? { history: [], lastOutcome: null } : {}),
    } as never,
  );

  // The editor's own document, which the real runtime serves beside the API.
  await page.route(/\/editor\/\d+\//, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<body style="margin:0;background:#1e1e2e;color:#cdd6f4;font:13px monospace"><p style="padding:12px">src/App.tsx</p><textarea aria-label="Editor" style="width:90%;height:200px"></textarea></body>',
    }),
  );

  // --- Requests ----------------------------------------------------------------------------------

  await page.route(/\/api\/v1\/.*/, async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1/, '');
    const body: unknown = request.postData() ? request.postDataJSON() : null;
    requests.push({ method, path, body });
    const key = `${method} ${path}`;
    await gates.get(key);
    const refusal = refusals.get(key);
    if (refusal !== undefined) return refuse(route, refusal);

    switch (key) {
      case 'GET /control-plane':
        return reply(route, CONTROL_PLANE);
      case 'GET /client-settings':
        return reply(route, {
          terminal: {
            scrollbackLines: 5_000,
            cache: { idleTtlMinutes: 180, maxHiddenSessions: 4, maxEstimatedBufferMiB: 64 },
          },
          appearance: { theme: options.theme ?? 'dark' },
          chat: { verbosity: 'medium' },
        });
      case 'GET /auth/session':
        return reply(route, { credential: 'cookie' });
      case 'GET /quotas':
      case 'POST /quotas/refresh':
        return reply(route, { harnesses: quotaSnapshots() });
      case 'GET /workspace':
        return reply(route, workspace());
      case 'GET /workspace/active-context':
        return reply(route, { activeContext: { projectId: 1, worktreeId: MAIN } });
      case 'PUT /workspace/active-context':
        return reply(route, { activeContext: (body as { activeContext: unknown }).activeContext });
      case 'POST /workspace/reconcile':
        return reply(route, { findings: [] });
      case 'GET /workspace/durable-sessions':
        return reply(route, {
          sessions: worktrees.flatMap((worktree) =>
            worktree.surfaces.flatMap((surface) =>
              surface.panes
                .filter((pane) => pane.kind === 'agent' || pane.kind === 'terminal')
                .map((pane) => ({
                  kind: pane.kind === 'agent' ? 'agent_session' : 'terminal_session',
                  sessionId: 1_000 + pane.id,
                  worktreeId: worktree.id,
                })),
            ),
          ),
        });
      case 'POST /workflows/descriptors':
        return reply(route, { workflows: [] });
      case 'GET /projects/1/branches':
        return reply(route, { branches: [{ name: 'main', worktreeId: MAIN }] });
      case 'POST /projects/1/worktrees/setup/preflight':
        return reply(route, { projectId: 1, status: 'not_configured', summary: [] });
      case 'POST /projects/1/worktrees/open': {
        const id = ++nextId;
        const { branch } = body as { branch: string };
        worktrees.push({ id, title: branch, activeSurfaceId: null, surfaces: [] });
        return reply(route, {
          projectId: 1,
          worktreeId: id,
          branch,
          status: 'created',
          setup: { status: 'skipped', reason: 'not_configured' },
        });
      }
      case `POST /workflows/runs/77/advance`: {
        const run = runs[0]!;
        // A paused run stores the answer and stays on its wait until it is resumed.
        if (run.status === 'paused') return reply(route, { run });
        runs = [{ ...run, status: 'running', current: null }];
        emit('workflow_run_changed', runs[0]);
        return reply(route, { run: runs[0] });
      }
    }

    const worktreeMatch = /^\/worktrees\/(\d+)\/(.+)$/.exec(path);
    if (worktreeMatch) {
      const worktreeId = Number(worktreeMatch[1]);
      const worktree = worktrees.find((item) => item.id === worktreeId)!;
      switch (`${method} ${worktreeMatch[2]}`) {
        case 'GET commands':
          return reply(route, {
            status: 'configured',
            worktreeId,
            commands: worktreeId === MAIN ? commands : [],
            temporaryCommands: [],
            removedCommands: [],
          });
        case 'GET commands/log-metadata': {
          const name = new URL(request.url()).searchParams.get('commandName')!;
          const command = commands.find((item) => item.name === name)!;
          return reply(route, {
            worktreeId,
            commandName: name,
            status: command.status,
            latestRun: latestRun(command.status === 'idle' ? 'stopped' : command.status),
          });
        }
        case 'POST commands/run':
        case 'POST commands/stop': {
          const { commandName } = body as { commandName: string };
          const command = commands.find((item) => item.name === commandName)!;
          command.status = path.endsWith('run') ? 'running' : 'stopped';
          command.ports = [];
          return reply(route, { worktreeId, commandName, summary: command });
        }
        case 'PUT environment-focus': {
          const focus = body as { activeSurfaceId: number | null; activePaneId: number | null };
          worktree.activeSurfaceId = focus.activeSurfaceId;
          const surface = worktree.surfaces.find((item) => item.id === focus.activeSurfaceId);
          if (surface && focus.activePaneId !== null) surface.activePaneId = focus.activePaneId;
          return reply(route, { worktreeId, ...focus });
        }
        case 'POST pane-session-claims': {
          const claim = body as { action: string; paneId: number };
          const sessionId = 1_000 + claim.paneId;
          const process = terminal(claim.paneId);
          process.claims.push(
            (body as { expectedProcessIncarnation?: string }).expectedProcessIncarnation ?? null,
          );
          if (process.claimRefusal !== null) {
            return route.fulfill({
              status: 400,
              contentType: 'application/json',
              body: JSON.stringify({
                error: {
                  code: 'surface_rejected',
                  status: 400,
                  message: 'The fixture refused.',
                  requestId: 'phone-spec',
                  data: { reason: process.claimRefusal },
                },
              }),
            });
          }
          return reply(route, {
            worktreeId,
            surfaceId: surfaceOf(claim.paneId)!.id,
            paneId: claim.paneId,
            attachToken: `token-${claim.paneId}`,
            session:
              claim.action === 'claim_agent_session'
                ? { kind: 'agent_session', agentSessionId: sessionId }
                : { kind: 'terminal_session', terminalSessionId: sessionId },
          });
        }
        case 'POST pane-splits': {
          const { paneId, direction, newPane } = body as {
            paneId: number;
            direction: 'right' | 'down';
            newPane: { kind: string };
          };
          const surface = surfaceOf(paneId)!;
          const id = ++nextId;
          const agent = newPane.kind === 'agent_session';
          surface.panes.push(
            agent
              ? { id, title: 'Claude', kind: 'agent', harness: 'claude', mode: 'gui' }
              : { id, title: 'zsh', kind: 'terminal' },
          );
          surface.layout = splitLeaf(surface.layout!, paneId, (old) =>
            split(direction === 'right' ? 'row' : 'column', `split-${id}`, [old, leaf(id)]),
          );
          surface.activePaneId = id;
          return reply(route, {
            worktreeId,
            surfaceId: surface.id,
            paneId: id,
            title: agent ? 'Claude' : 'zsh',
            agentSessionId: agent ? 1_000 + id : null,
            terminalSessionId: agent ? null : 1_000 + id,
          });
        }
        case 'POST surfaces': {
          const surfaceId = ++nextId;
          const paneId = ++nextId;
          worktree.surfaces.push({
            id: surfaceId,
            title: 'Claude',
            activePaneId: paneId,
            layout: leaf(paneId),
            panes: [{ id: paneId, title: 'Claude', kind: 'agent', harness: 'claude', mode: 'gui' }],
          });
          worktree.activeSurfaceId = surfaceId;
          return reply(route, {
            worktreeId,
            surfaceId,
            paneId,
            title: 'Claude',
            agentSessionId: 1_000 + paneId,
            terminalSessionId: null,
          });
        }
      }
    }

    // The inspector's reads, all describing one history.
    if (method === 'GET' && path.startsWith('/workflows/')) {
      const execution = /^\/workflows\/executions\/(\d+)$/.exec(path);
      if (path === '/workflows/runs/77') return reply(route, history.detail);
      if (path === '/workflows/runs/77/events')
        return reply(route, { items: history.events, nextCursor: null });
      if (path === '/workflows/runs/77/structure') {
        const artifactHash =
          new URL(request.url()).searchParams.get('artifactHash') ?? history.summary.artifactHash;
        return reply(route, {
          artifactHash,
          workflowKey: history.summary.workflowKey,
          sdkVersion: '0.1.0',
          verifierVersion: '0.1.0',
          contractVersion: 5,
          firstSeenAt: history.summary.createdAt,
          descriptor: descriptorFor(artifactHash),
        });
      }
      if (execution) {
        return reply(route, { execution: history.executionDetails.get(Number(execution[1])) });
      }
    }

    if (/^\/browser\/targets\/[^/]+\/reload$/.test(path)) return reply(route, { reloaded: true });
    if (/^\/browser\/targets\/[^/]+\/(back|forward)$/.test(path))
      return reply(route, { navigated: true });
    if (/^\/browser\/sessions\/\d+\/control\//.test(path)) {
      const answered = path.endsWith('/respond');
      const mode = path.endsWith('/take') ? 'human' : 'unclaimed';
      if (!answered) browserControl = { ...UNCLAIMED, mode };
      for (const send of browserStates.values()) send();
      return reply(route, {
        ...(answered
          ? { applied: true }
          : { browserSessionId: Number(path.split('/')[3]), released: true }),
        control: browserControl,
      });
    }
    if (/^\/browser\/targets\/[^/]+\/navigate$/.test(path)) return reply(route, body);

    const editorMatch = /^\/editor-contexts\/(\d+)\/runtime$/.exec(path);
    if (editorMatch) {
      const paneId = Number(editorMatch[1]) - 1_000;
      const { paneId: _placement, ...editorContext } = editorFacts(MAIN, paneId);
      return reply(route, { editorContext });
    }

    const modeMatch = /^\/agent-sessions\/(\d+)\/interaction-mode$/.exec(path);
    if (method === 'PUT' && modeMatch) {
      const paneId = Number(modeMatch[1]) - 1_000;
      const { mode } = body as { mode: 'gui' | 'terminal' };
      const pane = surfaceOf(paneId)!.panes.find((item) => item.id === paneId)!;
      if (pane.kind === 'agent') pane.mode = mode;
      return reply(route, {
        mode,
        generation: mode === 'gui' ? 1 : 2,
        fluidcastSessionId: null,
        executionId: mode === 'gui' ? `exec-${paneId}` : null,
      });
    }

    const surfaceMatch = /^\/surfaces\/(\d+)$/.exec(path);
    if (surfaceMatch) {
      const surfaceId = Number(surfaceMatch[1]);
      const surface = surfaces().find((item) => item.id === surfaceId);
      if (method === 'GET' && surface) return reply(route, detail(surface));
      if (method === 'DELETE') {
        for (const worktree of worktrees) {
          worktree.surfaces = worktree.surfaces.filter((item) => item.id !== surfaceId);
        }
        return reply(route, {
          deletedSurfaceId: surfaceId,
          deletedPaneIds: surface?.panes.map((pane) => pane.id) ?? [],
        });
      }
    }
    if (method === 'POST' && /\/gui\/open$/.test(path)) {
      return reply(route, { executionId: 'exec-1', generation: 1 });
    }
    return reply(route, {});
  });

  return {
    requests,
    browserMessages,
    browserStreamUrls,
    /** Control of every browser page changes hands. */
    setBrowserControl: (control: Record<string, unknown>) => {
      browserControl = { ...UNCLAIMED, ...control };
      for (const send of browserStates.values()) send();
    },
    /** The page behind a browser pane says something to whoever watches it. */
    browserSays: (paneId: number, message: Record<string, unknown>) =>
      browserSockets.get(paneId)?.send(JSON.stringify(message)),
    emit,
    /** The process behind a terminal pane: what it was sent, and what it can do to its client. */
    terminal: (paneId: number) => {
      const process = terminal(paneId);
      return {
        process,
        /** Everything typed at it so far, as one string. */
        typed: () => process.input.join(''),
        output: (data: string) => process.socket?.send(JSON.stringify({ type: 'output', data })),
        error: (code: string) => process.socket?.send(JSON.stringify({ type: 'error', code })),
        drop: () => void process.socket?.close({ code: 1001 }),
      };
    },
    /** A connection that looks open and carries nothing, as after a phone has slept. */
    answerEvents: (answer: boolean) => {
      eventsAnswer = answer;
    },
    /** Refuses `METHOD /path` with a runtime error code until called with `null`. */
    refuse: (key: string, code: string | null) =>
      code === null ? void refusals.delete(key) : void refusals.set(key, code),
    /** Holds `METHOD /path` unanswered until the returned function is called. */
    hold: (key: string) => {
      let release = () => undefined as void;
      gates.set(
        key,
        new Promise<void>((resolve) => {
          release = () => {
            gates.delete(key);
            resolve();
          };
        }),
      );
      return () => release();
    },
    setAttention: (sources: readonly AttentionSource[]) => {
      attention = [...sources];
      emit('attention_snapshot', { sources });
    },
    setRuns: (next: readonly WorkflowRunSummary[]) => {
      runs = [...next];
      emit('workflow_run_snapshot', { summaries: runs });
    },
    setPaneStatus: (paneId: number, status: string) => {
      const surface = surfaceOf(paneId)!;
      const pane = surface.panes.find((item) => item.id === paneId)!;
      if (pane.kind === 'agent') pane.status = status;
      emit('surface_changed', {
        worktreeId: MAIN,
        surfaceId: surface.id,
        change: 'session_changed',
      });
    },
  };
}

interface FakeTerminalProcess {
  readonly input: string[];
  readonly resizes: { readonly cols: number; readonly rows: number }[];
  /** The process each claim expected, or `null` for a claim someone asked for. */
  readonly claims: (string | null)[];
  attached: number;
  /** Refuses every claim with this reason while set. */
  claimRefusal: 'session_already_attached' | 'process_incarnation_stale' | null;
  /** What a new client is shown; `null` for the default transcript. */
  replay: string | null;
  socket: WebSocketRoute | null;
}

export type PhoneRuntime = Awaited<ReturnType<typeof installPhoneRuntime>>;

const latestRun = (status: string) => ({
  id: 1,
  startedAt: '2026-12-13T09:00:00.000Z',
  completedAt: null,
  status,
  ptyProcessId: 1,
  hasPtyProcess: true,
  diagnostic: null,
});

/** A running editor, its workbench ready to frame. */
const editorFacts = (worktreeId: number, paneId: number) => ({
  paneId,
  id: 1_000 + paneId,
  worktreeId,
  activePtyProcessId: 1,
  attempt: { state: 'none' },
  processStatus: 'running',
  processDiagnostic: null,
  processDiagnosticDetail: null,
  workbenchReadiness: 'ready',
  readinessDetail: null,
  endpoint: { path: `/editor/${1_000 + paneId}/` },
  hasDiagnostics: false,
  createdAt: '2026-12-13T09:00:00.000Z',
  updatedAt: '2026-12-13T09:00:00.000Z',
});

const UNCLAIMED = {
  mode: 'unclaimed',
  idleExpiresAt: null,
  leaseExpiresAt: null,
  pendingRequest: null,
};

const browserState = {
  status: 'ready',
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  devToolsTargetId: 'devtools:1',
  debuggerPaused: false,
  viewport: {
    width: 390,
    height: 700,
    deviceScaleFactor: 2,
    presetId: 'responsive',
    orientation: 'portrait',
    mobile: false,
  },
};

const harness = (name: 'claude' | 'codex') => ({
  harness: name,
  availability: 'available',
  policy: { enabled: true, installIsagiDocs: false },
  interface: 'gui',
  chatUi: { supported: true, protocolLabel: null },
  launch: { status: 'launchable' },
});

const CONTROL_PLANE = {
  onboardingComplete: true,
  configStatus: 'valid',
  configDiagnostic: null,
  policyRevision: 'phone-spec',
  inventory: { status: 'ready', generation: 1, environment: 'trusted' },
  harnesses: [harness('claude'), harness('codex')],
  reconciliation: {
    desiredFingerprint: null,
    runningFingerprint: null,
    lastCompletedFingerprint: null,
    lastAppliedFingerprint: null,
    lastResult: null,
  },
  tools: {
    codeServer: { status: 'ready', version: '1.0.0' },
    chromium: { status: 'ready', version: '159.0.8154.112' },
  },
};
