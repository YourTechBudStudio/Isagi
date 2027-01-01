import { Clock, Duration, Effect, Option, Schema, Stream } from 'effect';
import { Argument, Flag } from 'effect/cli';

import {
  apiEndpoints,
  browserControlRequestEventSchema,
  browserEventStreamEndpoints,
  type BrowserControlRequestEvent,
  type BrowserControlState,
  type BrowserInfoOutput,
} from '@isagi/shared/contracts';
import {
  RuntimeApiError,
  RuntimeClient,
  RuntimeDecodeError,
  RuntimeTransportError,
} from '@isagi/shared/runtime-client';

import { fromRuntimeError, type CliFailure } from '../errors.js';
import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { resolveWorktreeTarget } from './target-resolution.js';
import { argument, flag, integerInRange, positiveInteger } from './values.js';

const browser = apiEndpoints.browser;

export const browserWaitPollIntervalMs = 500;
const DEFAULT_REQUEST_CONTROL_TIMEOUT_SECONDS = 1_800;
const DEFAULT_WAIT_TIMEOUT_SECONDS = 1_800;

/**
 * Single-owner `cdp.wsUrl` composition (D5): derives the WebSocket URL solely from
 * `RuntimeClient.runtimeUrl` (`http:` -> `ws:`, `https:` -> `wss:`) plus the runtime-returned
 * path and pane-scoped capability token.
 */
export function buildCdpWsUrl(runtimeUrl: string, path: string, token: string): string {
  const url = new URL(runtimeUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = path;
  url.search = '';
  url.hash = '';
  url.searchParams.set('token', token);
  return url.toString();
}

function projectBrowserInfo(info: BrowserInfoOutput, runtimeUrl: string) {
  return {
    id: info.id,
    worktreeId: info.worktreeId,
    surfaceId: info.surfaceId,
    paneId: info.paneId,
    url: info.url,
    title: info.title,
    status: info.status,
    control: info.control,
    cdp: {
      wsUrl: buildCdpWsUrl(runtimeUrl, info.cdp.path, info.cdp.token),
    },
  };
}

const worktreeFlag = flag(
  'worktree',
  positiveInteger('worktreeId'),
  'Target worktree ID; defaults to the worktree containing the current working directory.',
).pipe(Flag.optional);

const browserIdArg = argument(positiveInteger('browserSessionId'), 'Durable browser session ID.');

const listCommand = clientCommand('list', {
  summary:
    'List durable browser panes in the target worktree with their current URL, title, runtime status, and control state.',
  examples: [
    { command: 'isagi browsers list --json', description: 'List browsers in the current worktree' },
    {
      command: 'isagi browsers list --worktree 3 --json',
      description: 'List browsers in a specific worktree',
    },
  ],
  config: {
    worktree: worktreeFlag,
  },
  run: ({ worktree }) =>
    Effect.gen(function* () {
      const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(worktree));
      return yield* call(browser.list, { worktreeId });
    }),
});

const openCommand = clientCommand('open', {
  summary:
    'Open a new durable browser pane in a new surface under agent control, wait until Chromium is running, and return its details including `cdp.wsUrl`.',
  examples: [
    {
      command: 'isagi browsers open https://example.com --json',
      description: 'Open a browser pane to a URL under agent control',
    },
    {
      command: 'isagi browsers open --worktree 3 --json',
      description: 'Open a blank browser pane in a specific worktree',
    },
  ],
  config: {
    url: Argument.optional(
      Argument.String('url').pipe(
        Argument.withDescription('Optional initial URL to navigate to once Chromium starts.'),
      ),
    ),
    worktree: worktreeFlag,
  },
  run: ({ url, worktree }) =>
    Effect.gen(function* () {
      const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(worktree));
      const opened = yield* call(browser.open, {
        worktreeId,
        placement: { kind: 'new_surface' },
        initialUrl: Option.getOrUndefined(url) ?? null,
        initialControl: 'agent',
      });
      const info = yield* call(browser.info, { browserSessionId: opened.browserSessionId });
      const client = yield* RuntimeClient;
      return projectBrowserInfo(info, client.runtimeUrl);
    }),
});

const infoCommand = clientCommand('info', {
  summary:
    'Inspect a durable browser pane by ID, returning its placement, status, control state, and pane-scoped `cdp.wsUrl`.',
  examples: [{ command: 'isagi browsers info 7 --json', description: 'Inspect browser pane 7' }],
  config: {
    browserSessionId: browserIdArg,
  },
  run: ({ browserSessionId }) =>
    Effect.gen(function* () {
      const info = yield* call(browser.info, { browserSessionId });
      const client = yield* RuntimeClient;
      return projectBrowserInfo(info, client.runtimeUrl);
    }),
});

const requestControlCommand = clientCommand('request-control', {
  summary:
    'Request agent control of a browser pane over a held-open event stream. If unclaimed, control is granted immediately once Chromium is running; if human-held, prompts the user until allow, keep control, release, leave, or timeout. Exiting early withdraws the request.',
  examples: [
    {
      command: 'isagi browsers request-control 7 --json',
      description: 'Request control of browser pane 7 with the default 30-minute timeout',
    },
    {
      command: 'isagi browsers request-control 7 --timeout 120 --json',
      description: 'Request control with a 2-minute timeout',
    },
  ],
  config: {
    browserSessionId: browserIdArg,
    timeout: flag(
      'timeout',
      integerInRange('seconds', 1, 3_600),
      'How long to wait for a human decision, in seconds (1–3600; default 1800).',
    ).pipe(Flag.optional),
  },
  run: ({ browserSessionId, timeout }) =>
    Effect.gen(function* () {
      const client = yield* RuntimeClient;
      const endpoint = browserEventStreamEndpoints.requestControl;
      const timeoutSeconds =
        Option.getOrUndefined(timeout) ?? DEFAULT_REQUEST_CONTROL_TIMEOUT_SECONDS;
      const errorContext = { endpointId: endpoint.id, runtimeUrl: client.runtimeUrl };

      let finalEvent:
        | Extract<BrowserControlRequestEvent, { readonly type: 'granted' | 'denied' | 'timeout' }>
        | undefined;

      yield* client.requestEventStream(endpoint, { browserSessionId }, { timeoutSeconds }).pipe(
        Stream.mapError((error) => fromRuntimeError(error, errorContext)),
        Stream.mapEffect((raw): Effect.Effect<BrowserControlRequestEvent, CliFailure> =>
          Schema.decodeUnknownEffect(browserControlRequestEventSchema)(raw).pipe(
            Effect.mapError((cause) =>
              fromRuntimeError(
                new RuntimeDecodeError({ endpointId: endpoint.id, cause }),
                errorContext,
              ),
            ),
          ),
        ),
        Stream.takeUntil((event) => event.type !== 'pending'),
        Stream.runForEach((event): Effect.Effect<void, CliFailure> => {
          if (event.type === 'pending') return Effect.void;
          if (event.type === 'failed') {
            return Effect.fail(
              fromRuntimeError(
                new RuntimeApiError({ endpointId: endpoint.id, apiError: event.error }),
                errorContext,
              ),
            );
          }
          finalEvent = event;
          return Effect.void;
        }),
      );

      if (finalEvent === undefined) {
        return yield* Effect.fail(
          fromRuntimeError(
            new RuntimeTransportError({
              endpointId: endpoint.id,
              cause: new Error(
                'Control request stream ended before a final outcome was received; the request was withdrawn.',
              ),
            }),
            errorContext,
          ),
        );
      }

      return {
        outcome: finalEvent.type,
        browserSessionId,
        control: finalEvent.control,
      };
    }),
});

const waitCommand = clientCommand('wait', {
  summary:
    'Poll browser pane state every 500 ms without mutating control until `control.mode` becomes `unclaimed` or `--timeout` elapses.',
  examples: [
    {
      command: 'isagi browsers wait 7 --json',
      description: 'Wait for browser pane 7 to become unclaimed',
    },
    {
      command: 'isagi browsers wait 7 --timeout 60 --json',
      description: 'Wait up to 60 seconds for browser pane 7',
    },
  ],
  config: {
    browserSessionId: browserIdArg,
    timeout: flag(
      'timeout',
      integerInRange('seconds', 1, 7_200),
      'Maximum seconds to wait before returning timeout (1–7200; default 1800).',
    ).pipe(Flag.optional),
  },
  run: ({ browserSessionId, timeout }) =>
    Effect.gen(function* () {
      const timeoutMs = (Option.getOrUndefined(timeout) ?? DEFAULT_WAIT_TIMEOUT_SECONDS) * 1_000;
      const startMs = yield* Clock.currentTimeMillis;
      const deadlineMs = startMs + timeoutMs;

      let latestControl: BrowserControlState;
      for (;;) {
        const info = yield* call(browser.info, { browserSessionId });
        latestControl = info.control;
        if (latestControl.mode === 'unclaimed') {
          return {
            outcome: 'unclaimed' as const,
            browserSessionId,
            control: latestControl,
          };
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const remainingMs = deadlineMs - nowMs;
        if (remainingMs <= 0) {
          return {
            outcome: 'timeout' as const,
            browserSessionId,
            control: latestControl,
          };
        }
        yield* Effect.sleep(Duration.millis(Math.min(browserWaitPollIntervalMs, remainingMs)));
      }
    }),
});

const releaseControlCommand = clientCommand('release-control', {
  summary:
    'Release agent control of a browser pane, disconnecting any active agent CDP socket and restoring the pane viewport.',
  examples: [
    {
      command: 'isagi browsers release-control 7 --json',
      description: 'Release agent control of browser pane 7',
    },
  ],
  config: {
    browserSessionId: browserIdArg,
  },
  run: ({ browserSessionId }) =>
    call(browser.releaseControl, { browserSessionId }, { actor: 'agent' }),
});

const closeCommand = clientCommand('close', {
  summary:
    'Close a durable browser pane, terminating its Chromium window, revoking its CDP token, and removing its pane (and surface if empty).',
  examples: [{ command: 'isagi browsers close 7 --json', description: 'Close browser pane 7' }],
  config: {
    browserSessionId: browserIdArg,
  },
  run: ({ browserSessionId }) => call(browser.close, { browserSessionId }),
});

export const browsersGroup = group('browsers', {
  summary:
    'Discover, open, inspect, coordinate control of, and close worktree-scoped browser panes for CDP automation.',
  examples: [
    { command: 'isagi browsers list --json', description: 'List browser panes in this worktree' },
    {
      command: 'isagi browsers open https://example.com --json',
      description: 'Open an agent-controlled browser pane and get its CDP URL',
    },
    {
      command: 'isagi browsers request-control 7 --json',
      description: 'Request agent control of browser pane 7',
    },
  ],
  commands: [
    listCommand,
    openCommand,
    infoCommand,
    requestControlCommand,
    waitCommand,
    releaseControlCommand,
    closeCommand,
  ],
});
