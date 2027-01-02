import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

import { Context, Duration, Effect, Layer, Queue, Ref, Scope, Semaphore } from 'effect';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from 'playwright-core';

import { DataDirectory } from '../../platform/persistence/index.js';
import { execCommand, isProcessAlive } from '../../platform/process/index.js';
import { ToolProvisioning } from '../../tools/index.js';
import {
  BrowserLaunchFailed,
  BrowserUnavailable,
  truncateDiagnostic,
  type BrowserHostError,
} from '../errors.js';
import { diagnoseChromiumLaunchFailure, HostDiagnosticsProbe } from './diagnostics.js';
import {
  GatedPlaywrightTransport,
  installPopupGate,
  RawCdpClient,
  type HeldPopupInfo,
  type InstalledPopupGate,
} from './popup-gate.js';

export const CHROMIUM_LAUNCH_TIMEOUT = Duration.seconds(15);
export const CHROMIUM_GRACEFUL_STOP_TIMEOUT = Duration.millis(1_500);
export const CHROMIUM_TARGET_CLOSE_TIMEOUT = Duration.millis(500);
export const CHROMIUM_REAP_POLL_INTERVAL = Duration.millis(100);
export const CHROMIUM_OWNER_FILE = '.isagi-chromium-owner.json';

const DEVTOOLS_LISTENING_PATTERN =
  /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/\S+)/;

/**
 * Software compositing cannot draw a page much larger than 1280x800 at 2x sixty times a second, so ANGLE
 * draws with the GPU: over Metal on macOS, and over EGL on Linux, where a host with no GPU Chromium accepts falls back
 * by itself to the software compositor `--disable-gpu` selects. `ISAGI_BROWSER_GPU=off` keeps a faulty driver out of it.
 */
function renderingArgs(platform: NodeJS.Platform, gpuSetting: string | undefined) {
  if (gpuSetting !== 'off' && platform === 'darwin') return ['--use-angle=metal'];
  if (gpuSetting !== 'off' && platform === 'linux') return ['--use-angle=gl-egl'];
  return ['--disable-gpu'];
}

/**
 * Exact launch arguments per program design §4.2.
 * Never passes `--remote-allow-origins=*` and never adds host-blocking rules (D3).
 */
export function buildChromiumLaunchArgs(
  profilePath: string,
  platform: NodeJS.Platform = process.platform,
  gpuSetting: string | undefined = process.env.ISAGI_BROWSER_GPU,
): readonly string[] {
  return [
    '--remote-debugging-port=0',
    `--user-data-dir=${profilePath}`,
    ...renderingArgs(platform, gpuSetting),
    '--force-device-scale-factor=2',
    '--disable-blink-features=AutomationControlled',
    '--disable-background-networking',
    '--disable-default-apps',
    '--no-first-run',
    '--no-default-browser-check',
  ];
}

function describeRendering(info: Record<string, unknown>) {
  const gpu = (info.gpu ?? {}) as {
    readonly auxAttributes?: { readonly glRenderer?: unknown };
    readonly featureStatus?: { readonly gpu_compositing?: unknown };
  };
  return {
    compositing: String(gpu.featureStatus?.gpu_compositing ?? 'unknown'),
    renderer: String(gpu.auxAttributes?.glRenderer ?? 'unknown'),
  };
}

export interface ChromiumOwnerRecord {
  readonly pid: number;
  readonly startedAt: string;
  readonly executablePath: string;
}

export interface ManagedBrowserPage {
  readonly targetId: string;
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly close: () => Effect.Effect<void>;
}

export type ChromiumDownloadEvent =
  | {
      readonly kind: 'will_begin';
      readonly guid: string;
      readonly frameId: string;
      readonly url: string;
      readonly suggestedFilename: string;
    }
  | {
      readonly kind: 'progress';
      readonly guid: string;
      readonly state: 'inProgress' | 'completed' | 'canceled';
      readonly receivedBytes: number;
      readonly totalBytes: number;
    };

/**
 * Internal handle owned by `ChromiumHost`. Never exported outside `apps/runtime/src/browser/`.
 */
export interface ChromiumConnection {
  readonly debugPort: number;
  readonly wsEndpoint: string;
  readonly pid: number | null;
  readonly browserUserAgent: string;
  readonly raw: RawCdpClient;
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly createPage: () => Effect.Effect<ManagedBrowserPage, BrowserLaunchFailed>;
  readonly attachPage: (targetId: string) => Effect.Effect<ManagedBrowserPage, BrowserLaunchFailed>;
}

export interface ChromiumHostShape {
  readonly ensureStarted: Effect.Effect<ChromiumConnection, BrowserHostError>;
  /** Returns the currently running connection without launching Chromium. */
  readonly currentConnection: Effect.Effect<ChromiumConnection | null>;
  readonly debugPort: Effect.Effect<number | null>;
  readonly onCrash: (listener: () => void) => () => void;
  readonly onPopupAttached: (listener: (popup: HeldPopupInfo) => void) => () => void;
  readonly onTargetDestroyed: (listener: (targetId: string) => void) => () => void;
  readonly onDownloadEvent: (listener: (event: ChromiumDownloadEvent) => void) => () => void;
}

export interface ProcessInspectorShape {
  readonly isAlive: (pid: number) => boolean;
  readonly readCommandLine: (pid: number) => Effect.Effect<string | null>;
  readonly signal: (pid: number, signal: NodeJS.Signals) => void;
}

export class ProcessInspector extends Context.Service<ProcessInspector, ProcessInspectorShape>()(
  'isagi/runtime/browser/ProcessInspector',
) {
  static readonly layer = Layer.succeed(
    ProcessInspector,
    ProcessInspector.of({
      isAlive: isProcessAlive,
      readCommandLine: (pid) =>
        execCommand('ps', ['-p', String(pid), '-o', 'command='], {
          timeout: Duration.seconds(3),
        }).pipe(
          Effect.map((result) => {
            const line = result.stdout.trim();
            return line.length > 0 ? line : null;
          }),
          Effect.catchTag('ExecFailed', () => Effect.succeed(null)),
        ),
      signal: (pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch {
          // process already exited
        }
      },
    }),
  );
}

/**
 * Pure check for orphan reaping (Correction 3):
 * requires BOTH `chrome-headless-shell` AND this runtime's exact `--user-data-dir=<profilePath>`
 * so a recycled PID or another Isagi instance's Chromium is never killed.
 */
export function commandLineMatchesOwnedChromium(
  commandLine: string | null,
  profilePath: string,
): boolean {
  if (!commandLine) return false;
  if (!commandLine.includes('chrome-headless-shell')) return false;
  const expectedFlag = `--user-data-dir=${profilePath}`;
  const index = commandLine.indexOf(expectedFlag);
  if (index === -1) return false;
  const after = commandLine[index + expectedFlag.length];
  return after === undefined || /\s/.test(after);
}

function readOwnerFile(ownerPath: string): ChromiumOwnerRecord | null {
  try {
    const raw = JSON.parse(readFileSync(ownerPath, 'utf8')) as Partial<ChromiumOwnerRecord>;
    if (
      typeof raw.pid === 'number' &&
      Number.isInteger(raw.pid) &&
      raw.pid > 0 &&
      typeof raw.startedAt === 'string' &&
      typeof raw.executablePath === 'string'
    ) {
      return { pid: raw.pid, startedAt: raw.startedAt, executablePath: raw.executablePath };
    }
    return null;
  } catch {
    return null;
  }
}

function writeOwnerFileAtomic(ownerPath: string, record: ChromiumOwnerRecord): void {
  const tempPath = `${ownerPath}.tmp-${process.pid}`;
  writeFileSync(tempPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempPath, ownerPath);
}

function removeOwnerFile(ownerPath: string): void {
  try {
    rmSync(ownerPath, { force: true });
  } catch {
    // ignore
  }
}

export const reapOrphanedChromium = Effect.fnUntraced(function* (input: {
  readonly inspector: ProcessInspectorShape;
  readonly profilePath: string;
}) {
  const ownerPath = join(input.profilePath, CHROMIUM_OWNER_FILE);
  const record = readOwnerFile(ownerPath);
  if (!record) return false;

  if (!input.inspector.isAlive(record.pid)) {
    removeOwnerFile(ownerPath);
    return false;
  }

  const commandLine = yield* input.inspector.readCommandLine(record.pid);
  if (!commandLineMatchesOwnedChromium(commandLine, input.profilePath)) {
    yield* Effect.logInfo('Ignoring stale Chromium owner file for non-matching process').pipe(
      Effect.annotateLogs({ pid: record.pid }),
    );
    removeOwnerFile(ownerPath);
    return false;
  }

  yield* Effect.logWarning('Reaping orphaned Chromium process for profile').pipe(
    Effect.annotateLogs({ pid: record.pid }),
  );
  input.inspector.signal(record.pid, 'SIGTERM');

  const maxPolls = 15; // 15 * 100ms = 1,500ms
  for (let i = 0; i < maxPolls; i += 1) {
    if (!input.inspector.isAlive(record.pid)) {
      removeOwnerFile(ownerPath);
      return true;
    }
    yield* Effect.sleep(CHROMIUM_REAP_POLL_INTERVAL);
  }

  if (input.inspector.isAlive(record.pid)) {
    input.inspector.signal(record.pid, 'SIGKILL');
    yield* Effect.sleep(Duration.millis(50));
  }
  removeOwnerFile(ownerPath);
  return true;
});

interface RunningProcessState {
  readonly child: ChildProcess;
  readonly connection: ChromiumConnection;
  readonly gate: GatedPlaywrightTransport;
  readonly popupGate: InstalledPopupGate;
  readonly ownerPath: string;
  stopping: boolean;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // fall through to direct pid
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // already exited
  }
}

function awaitChildExit(child: ChildProcess): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.void);
      return;
    }
    const onExit = () => resume(Effect.void);
    child.once('exit', onExit);
    return Effect.sync(() => {
      child.off('exit', onExit);
    });
  });
}

function waitForDevToolsListening(
  child: ChildProcess,
  stderrCollector: { value: string },
): Effect.Effect<
  { readonly wsEndpoint: string; readonly debugPort: number },
  { readonly stderr: string; readonly message: string }
> {
  return Effect.callback((resume) => {
    let settled = false;

    const finish = (
      effect: Effect.Effect<
        { readonly wsEndpoint: string; readonly debugPort: number },
        { readonly stderr: string; readonly message: string }
      >,
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resume(effect);
    };

    const onData = (chunk: string) => {
      if (stderrCollector.value.length < 32_768) {
        stderrCollector.value += chunk;
      }
      const match = DEVTOOLS_LISTENING_PATTERN.exec(stderrCollector.value);
      if (match && match[1] && match[2]) {
        finish(Effect.succeed({ wsEndpoint: match[1], debugPort: Number(match[2]) }));
      }
    };
    const onError = (error: Error) => {
      finish(Effect.fail({ stderr: stderrCollector.value, message: error.message }));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(
        Effect.fail({
          stderr: stderrCollector.value,
          message: `Chromium exited before ready (code=${String(code)}, signal=${String(signal)})`,
        }),
      );
    };
    const cleanup = () => {
      child.stderr?.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
    };

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);

    return Effect.sync(cleanup);
  });
}

const stopRunningProcess = Effect.fnUntraced(function* (running: RunningProcessState) {
  running.stopping = true;
  running.popupGate.dispose();

  // Graceful close: Browser.close via raw CDP (or SIGTERM if CDP already closed),
  // waiting up to 1,500 ms so persistent cookies and localStorage flush cleanly.
  const closedViaCdp = yield* Effect.tryPromise({
    try: () => running.connection.raw.send('Browser.close'),
    catch: () => null,
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(500),
      orElse: () => Effect.succeed(null),
    }),
    Effect.map((result) => result !== null),
    Effect.catch(() => Effect.succeed(false)),
  );

  if (!closedViaCdp && running.child.exitCode === null) {
    try {
      running.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  const exitedCleanly = yield* awaitChildExit(running.child).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({
      duration: CHROMIUM_GRACEFUL_STOP_TIMEOUT,
      orElse: () => Effect.succeed(false),
    }),
  );

  if (!exitedCleanly && running.child.exitCode === null) {
    killProcessGroup(running.child.pid, 'SIGKILL');
    yield* awaitChildExit(running.child).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(500),
        orElse: () => Effect.void,
      }),
    );
  }

  running.connection.raw.close();
  running.gate.close();
  removeOwnerFile(running.ownerPath);
});

async function targetIdOfPlaywrightPage(
  context: BrowserContext,
  page: Page,
): Promise<{ readonly targetId: string; readonly cdp: CDPSession } | null> {
  try {
    const cdp = await context.newCDPSession(page);
    try {
      const info = (await cdp.send('Target.getTargetInfo')) as {
        readonly targetInfo?: { readonly targetId?: string };
      };
      const targetId = info.targetInfo?.targetId;
      if (typeof targetId === 'string' && targetId.length > 0) {
        return { targetId, cdp };
      }
      await cdp.detach().catch(() => {});
      return null;
    } catch {
      await cdp.detach().catch(() => {});
      return null;
    }
  } catch {
    return null;
  }
}

class TargetDestroyedBeforeBindError extends Error {
  constructor(targetId: string) {
    super(`Target ${targetId} was destroyed before page bound`);
  }
}

/**
 * Finds the exact Playwright `Page` corresponding to `expectedTargetId` by verifying
 * `Target.getTargetInfo().targetInfo.targetId`, preventing concurrent creates or discarded
 * popups from ever binding the wrong page.
 *
 * Subscribes to `context` events before scanning existing pages so no page event can be
 * missed during the initial scan, and removes all listeners on settlement or interruption.
 */
function bindPageForTargetId(
  context: BrowserContext,
  expectedTargetId: string,
  observedPages: readonly Page[],
  onTargetDestroyed?: (listener: (targetId: string) => void) => () => void,
): Effect.Effect<{ readonly page: Page; readonly cdp: CDPSession }, Error> {
  return Effect.callback((resume) => {
    const checked = new WeakSet<Page>();
    let settled = false;
    let unsubscribeDestroyed: (() => void) | null = null;

    const cleanup = () => {
      context.off('page', onPage);
      context.off('close', onClose);
      unsubscribeDestroyed?.();
      unsubscribeDestroyed = null;
    };

    const finish = (
      effect: Effect.Effect<{ readonly page: Page; readonly cdp: CDPSession }, Error>,
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resume(effect);
    };

    const inspectCandidate = (page: Page) => {
      if (settled || checked.has(page)) return;
      checked.add(page);
      void targetIdOfPlaywrightPage(context, page).then((resolved) => {
        if (!resolved) return;
        if (resolved.targetId !== expectedTargetId) {
          void resolved.cdp.detach().catch(() => {});
          return;
        }
        if (settled) {
          void resolved.cdp.detach().catch(() => {});
          return;
        }
        finish(Effect.succeed({ page, cdp: resolved.cdp }));
      });
    };

    const onPage = (page: Page) => {
      inspectCandidate(page);
    };

    const onClose = () => {
      finish(
        Effect.fail(new Error(`Browser context closed before target ${expectedTargetId} bound`)),
      );
    };

    // Subscribe BEFORE scanning so an event arriving mid-scan is never missed.
    context.on('page', onPage);
    context.once('close', onClose);
    if (onTargetDestroyed) {
      unsubscribeDestroyed = onTargetDestroyed((destroyedId) => {
        if (destroyedId === expectedTargetId) {
          finish(Effect.fail(new TargetDestroyedBeforeBindError(expectedTargetId)));
        }
      });
    }

    for (const candidate of [...observedPages, ...context.pages()]) {
      inspectCandidate(candidate);
    }

    return Effect.sync(() => {
      settled = true;
      cleanup();
    });
  });
}

const make = Effect.gen(function* () {
  const dataDir = yield* DataDirectory;
  const tools = yield* ToolProvisioning;
  const probe = yield* HostDiagnosticsProbe;
  const inspector = yield* ProcessInspector;
  const hostScope = yield* Effect.scope;

  const launchLock = yield* Semaphore.make(1);
  const currentRef = yield* Ref.make<RunningProcessState | null>(null);
  const crashListeners = new Set<() => void>();
  const popupListeners = new Set<(popup: HeldPopupInfo) => void>();
  const destroyedListeners = new Set<(targetId: string) => void>();
  const downloadListeners = new Set<(event: ChromiumDownloadEvent) => void>();

  const profilePath = join(dataDir.paths.browsersPath, 'profiles', 'default');
  const downloadsPath = join(dataDir.paths.browsersPath, 'downloads');
  const ownerPath = join(profilePath, CHROMIUM_OWNER_FILE);

  // ADR 0011: callbacks push onto this scope-owned queue rather than calling `Effect.runFork`.
  const crashQueue = yield* Queue.unbounded<RunningProcessState>();
  yield* Effect.forever(
    Queue.take(crashQueue).pipe(
      Effect.flatMap((failedState) =>
        Effect.gen(function* () {
          if (failedState.stopping) return;
          const current = yield* Ref.get(currentRef);
          if (current !== failedState) return;
          yield* Ref.set(currentRef, null);
          failedState.popupGate.dispose();
          failedState.connection.raw.close();
          failedState.gate.close();
          removeOwnerFile(failedState.ownerPath);
          yield* Effect.logWarning('Chromium process exited unexpectedly').pipe(
            Effect.annotateLogs({
              pid: failedState.child.pid ?? null,
              exitCode: failedState.child.exitCode,
            }),
          );
          for (const listener of [...crashListeners]) {
            try {
              listener();
            } catch {
              // isolate listener errors
            }
          }
        }),
      ),
    ),
  ).pipe(Effect.forkIn(hostScope));

  const spawnAndConnect = Effect.fnUntraced(function* (): Effect.fn.Return<
    RunningProcessState,
    BrowserHostError
  > {
    const resolved = yield* tools
      .requireReady('chromium')
      .pipe(
        Effect.mapError(
          (unavailable) => new BrowserUnavailable({ diagnostic: unavailable.diagnostic }),
        ),
      );

    mkdirSync(profilePath, { recursive: true, mode: 0o700 });
    mkdirSync(downloadsPath, { recursive: true, mode: 0o700 });
    yield* reapOrphanedChromium({ inspector, profilePath });

    // Own the spawned process and all partial resources from the instant of `spawn`:
    // if this launch fails or is interrupted (client disconnect or layer shutdown),
    // the release finalizer kills the child process group and cleans up so zero orphans leak.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        let handedOff = false;
        let rawToClean: RawCdpClient | null = null;
        let gateToClean: GatedPlaywrightTransport | null = null;
        let popupGateToClean: InstalledPopupGate | null = null;

        const args = buildChromiumLaunchArgs(profilePath);
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            spawn(resolved.executablePath, [...args], {
              detached: process.platform !== 'win32',
              stdio: ['ignore', 'ignore', 'pipe'],
            }),
          ),
          (spawned) =>
            Effect.suspend(() => {
              if (handedOff) return Effect.void;
              popupGateToClean?.dispose();
              rawToClean?.close();
              gateToClean?.close();
              if (spawned.exitCode === null) {
                killProcessGroup(spawned.pid, 'SIGKILL');
              }
              removeOwnerFile(ownerPath);
              return awaitChildExit(spawned).pipe(
                Effect.timeoutOrElse({
                  duration: Duration.millis(500),
                  orElse: () => Effect.void,
                }),
              );
            }),
        );

        const stderrCollector = { value: '' };
        const listening = yield* waitForDevToolsListening(child, stderrCollector).pipe(
          Effect.timeoutOrElse({
            duration: CHROMIUM_LAUNCH_TIMEOUT,
            orElse: () =>
              Effect.fail({
                stderr: stderrCollector.value,
                message: 'Timed out waiting for Chromium DevTools endpoint',
              }),
          }),
          Effect.result,
        );

        if (listening._tag === 'Failure') {
          const diagnosed = yield* diagnoseChromiumLaunchFailure({
            probe,
            executablePath: resolved.executablePath,
            stderr: listening.failure.stderr,
            fallbackMessage: listening.failure.message,
          });
          return yield* diagnosed;
        }

        const { wsEndpoint, debugPort } = listening.success;
        if (child.pid) {
          writeOwnerFileAtomic(ownerPath, {
            pid: child.pid,
            startedAt: new Date().toISOString(),
            executablePath: resolved.executablePath,
          });
        }

        // 1. Raw browser-level CDP connection attaches FIRST and installs the popup gate.
        const raw = yield* Effect.tryPromise({
          try: () => RawCdpClient.open(wsEndpoint),
          catch: (error) =>
            new BrowserLaunchFailed({
              reason: 'launch_failed',
              diagnostic: truncateDiagnostic(
                error instanceof Error ? error.message : String(error),
              ),
              status: 503,
            }),
        });
        rawToClean = raw;

        const gate = new GatedPlaywrightTransport();
        gateToClean = gate;

        const popupGate = yield* installPopupGate({
          raw,
          gate,
          scope: hostScope,
          downloadPath: downloadsPath,
          onPopupAttached: (popup) => {
            if (popupListeners.size === 0) {
              popup.safeDiscard();
              return;
            }
            for (const listener of [...popupListeners]) {
              try {
                listener(popup);
              } catch {
                // isolate listener errors
              }
            }
          },
        }).pipe(
          Effect.mapError(
            (error) =>
              new BrowserLaunchFailed({
                reason: 'launch_failed',
                diagnostic: truncateDiagnostic(error.message),
                status: 503,
              }),
          ),
        );
        popupGateToClean = popupGate;

        raw.on('Target.targetDestroyed', (params) => {
          const targetId = typeof params.targetId === 'string' ? params.targetId : null;
          if (!targetId) return;
          for (const listener of [...destroyedListeners]) {
            try {
              listener(targetId);
            } catch {
              // isolate listener errors
            }
          }
        });

        raw.on('Browser.downloadWillBegin', (params) => {
          const guid = typeof params.guid === 'string' ? params.guid : null;
          const frameId = typeof params.frameId === 'string' ? params.frameId : '';
          const url = typeof params.url === 'string' ? params.url : '';
          const suggestedFilename =
            typeof params.suggestedFilename === 'string' ? params.suggestedFilename : '';
          if (!guid) return;
          const event: ChromiumDownloadEvent = {
            kind: 'will_begin',
            guid,
            frameId,
            url,
            suggestedFilename,
          };
          for (const listener of [...downloadListeners]) {
            try {
              listener(event);
            } catch {
              // isolate listener errors
            }
          }
        });

        raw.on('Browser.downloadProgress', (params) => {
          const guid = typeof params.guid === 'string' ? params.guid : null;
          const rawState = params.state;
          const state =
            rawState === 'completed' || rawState === 'canceled' || rawState === 'inProgress'
              ? rawState
              : null;
          if (!guid || !state) return;
          const receivedBytes =
            typeof params.receivedBytes === 'number' && Number.isFinite(params.receivedBytes)
              ? params.receivedBytes
              : 0;
          const totalBytes =
            typeof params.totalBytes === 'number' && Number.isFinite(params.totalBytes)
              ? params.totalBytes
              : 0;
          const event: ChromiumDownloadEvent = {
            kind: 'progress',
            guid,
            state,
            receivedBytes,
            totalBytes,
          };
          for (const listener of [...downloadListeners]) {
            try {
              listener(event);
            } catch {
              // isolate listener errors
            }
          }
        });

        // 2. Playwright connects SECOND through the gated transport with `{ noDefaults: true }`.
        const { browser, context, browserUserAgent } = yield* Effect.tryPromise({
          try: async () => {
            const transport = await gate.connect(wsEndpoint);
            const connectedBrowser = await chromium.connectOverCDP(transport, {
              noDefaults: true,
            });
            const defaultContext = connectedBrowser.contexts()[0];
            if (!defaultContext) {
              throw new Error('Chromium exposed no default browser context');
            }
            // Prevent Playwright from auto-dismissing JS dialogs on any page (including
            // newly created popups that call alert() while loading); our CDP bridge owns them.
            defaultContext.on('dialog', () => {});
            const versionInfo = await raw.send('Browser.getVersion');
            const ua =
              typeof versionInfo.userAgent === 'string' && versionInfo.userAgent.length > 0
                ? versionInfo.userAgent
                : 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36';
            return {
              browser: connectedBrowser,
              context: defaultContext,
              browserUserAgent: ua,
            };
          },
          catch: (error) =>
            new BrowserLaunchFailed({
              reason: 'launch_failed',
              diagnostic: truncateDiagnostic(
                error instanceof Error ? error.message : String(error),
              ),
              status: 503,
            }),
        });

        // Nothing waits for this. It says in the log why one machine streams smoothly and another does not.
        yield* Effect.tryPromise(() => raw.send('SystemInfo.getInfo')).pipe(
          Effect.timeout(CHROMIUM_LAUNCH_TIMEOUT),
          Effect.flatMap((info) =>
            Effect.logInfo('Chromium is rendering').pipe(
              Effect.annotateLogs(describeRendering(info)),
            ),
          ),
          Effect.ignore,
          Effect.forkIn(hostScope),
        );

        const pageCreateLock = Semaphore.makeUnsafe(1);
        const closeOrphanTargetId = (orphanedId: string): Effect.Effect<void> => {
          popupGate.forgetTarget(orphanedId);
          return Effect.tryPromise({
            try: () => raw.send('Target.closeTarget', { targetId: orphanedId }),
            catch: () => undefined,
          }).pipe(
            Effect.timeoutOrElse({
              duration: CHROMIUM_TARGET_CLOSE_TIMEOUT,
              orElse: () => Effect.void,
            }),
            Effect.catch(() => Effect.void),
            Effect.asVoid,
          );
        };

        const createPage = (): Effect.Effect<ManagedBrowserPage, BrowserLaunchFailed> =>
          pageCreateLock.withPermits(1)(
            Effect.gen(function* () {
              const observed: Page[] = [];
              const onPage = (page: Page) => observed.push(page);
              context.on('page', onPage);

              let createdTargetId: string | null = null;
              let pageBound = false;
              let cleanedUp = false;
              let closedOrphan = false;

              const cleanupOrphanIdAsync = (orphanedId: string) => {
                if (closedOrphan) return;
                closedOrphan = true;
                popupGate.forgetTarget(orphanedId);
                void raw.send('Target.closeTarget', { targetId: orphanedId }).catch(() => {});
              };

              return yield* Effect.gen(function* () {
                // Record `createdTargetId` synchronously inside `.then` so an interruption
                // in the exact microtick `Target.createTarget` resolves can never lose the ID:
                // either `.then` sees `cleanedUp === true` and closes it, or `Effect.ensuring`
                // sees `createdTargetId !== null` and closes it.
                const targetId = yield* Effect.tryPromise({
                  try: () =>
                    popupGate.createOwnTarget().then((id) => {
                      createdTargetId = id;
                      if (cleanedUp && !pageBound) {
                        cleanupOrphanIdAsync(id);
                      }
                      return id;
                    }),
                  catch: (error) =>
                    new BrowserLaunchFailed({
                      reason: 'target_create_failed',
                      diagnostic: truncateDiagnostic(
                        error instanceof Error ? error.message : String(error),
                      ),
                      status: 503,
                    }),
                });
                const { page, cdp } = yield* bindPageForTargetId(context, targetId, observed).pipe(
                  Effect.mapError(
                    (error) =>
                      new BrowserLaunchFailed({
                        reason: 'target_create_failed',
                        diagnostic: truncateDiagnostic(error.message),
                        status: 503,
                      }),
                  ),
                  Effect.timeoutOrElse({
                    duration: Duration.seconds(10),
                    orElse: () =>
                      Effect.fail(
                        new BrowserLaunchFailed({
                          reason: 'target_create_failed',
                          diagnostic: `Timed out binding Playwright page for target ${targetId}`,
                          status: 503,
                        }),
                      ),
                  }),
                );

                pageBound = true;
                return {
                  targetId,
                  page,
                  cdp,
                  close: () => closeOrphanTargetId(targetId),
                } satisfies ManagedBrowserPage;
              }).pipe(
                Effect.ensuring(
                  Effect.suspend(() => {
                    cleanedUp = true;
                    context.off('page', onPage);
                    if (!pageBound && !closedOrphan && createdTargetId !== null) {
                      closedOrphan = true;
                      return closeOrphanTargetId(createdTargetId);
                    }
                    return Effect.void;
                  }),
                ),
              );
            }),
          );

        const attachPage = (
          targetId: string,
        ): Effect.Effect<ManagedBrowserPage, BrowserLaunchFailed> =>
          bindPageForTargetId(context, targetId, [], (listener) => {
            destroyedListeners.add(listener);
            return () => {
              destroyedListeners.delete(listener);
            };
          }).pipe(
            Effect.mapError(
              (error) =>
                new BrowserLaunchFailed({
                  reason: 'target_create_failed',
                  diagnostic: truncateDiagnostic(error.message),
                  status: 503,
                  ...(error instanceof TargetDestroyedBeforeBindError
                    ? { targetDestroyed: true }
                    : {}),
                }),
            ),
            Effect.timeoutOrElse({
              duration: Duration.minutes(5),
              orElse: () =>
                Effect.fail(
                  new BrowserLaunchFailed({
                    reason: 'target_create_failed',
                    diagnostic: `Timed out binding Playwright page for popup target ${targetId}`,
                    status: 503,
                  }),
                ),
            }),
            Effect.map(
              ({ page, cdp }) =>
                ({
                  targetId,
                  page,
                  cdp,
                  close: () => closeOrphanTargetId(targetId),
                }) satisfies ManagedBrowserPage,
            ),
          );

        const connection: ChromiumConnection = {
          debugPort,
          wsEndpoint,
          pid: child.pid ?? null,
          browserUserAgent,
          raw,
          browser,
          context,
          createPage,
          attachPage,
        };

        const runningState: RunningProcessState = {
          child,
          connection,
          gate,
          popupGate,
          ownerPath,
          stopping: false,
        };

        // Hand off ownership from the launch scope to `hostScope` atomically and uninterruptibly.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            handedOff = true;
            yield* Ref.set(currentRef, runningState);
            child.once('exit', () => {
              Queue.offerUnsafe(crashQueue, runningState);
            });
            browser.on('disconnected', () => {
              Queue.offerUnsafe(crashQueue, runningState);
            });
          }),
        );

        return runningState;
      }),
    );
  });

  // Register graceful shutdown finalizer on the layer scope.
  yield* Scope.addFinalizer(
    hostScope,
    Effect.gen(function* () {
      const current = yield* Ref.getAndSet(currentRef, null);
      if (current) {
        yield* stopRunningProcess(current);
      }
    }),
  );

  const ensureStarted = launchLock.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* Ref.get(currentRef);
      if (existing && !existing.stopping && existing.child.exitCode === null) {
        return existing.connection;
      }
      const started = yield* spawnAndConnect();
      return started.connection;
    }),
  );

  const currentConnection = Effect.map(Ref.get(currentRef), (state) =>
    state && !state.stopping && state.child.exitCode === null ? state.connection : null,
  );

  return ChromiumHost.of({
    ensureStarted,
    currentConnection,
    debugPort: Effect.map(currentConnection, (conn) => conn?.debugPort ?? null),
    onCrash: (listener) => {
      crashListeners.add(listener);
      return () => {
        crashListeners.delete(listener);
      };
    },
    onPopupAttached: (listener) => {
      popupListeners.add(listener);
      return () => {
        popupListeners.delete(listener);
      };
    },
    onTargetDestroyed: (listener) => {
      destroyedListeners.add(listener);
      return () => {
        destroyedListeners.delete(listener);
      };
    },
    onDownloadEvent: (listener) => {
      downloadListeners.add(listener);
      return () => {
        downloadListeners.delete(listener);
      };
    },
  });
});

export class ChromiumHost extends Context.Service<ChromiumHost, ChromiumHostShape>()(
  'isagi/runtime/browser/ChromiumHost',
) {
  static readonly layerNoDeps = Layer.effect(ChromiumHost, make);
  static readonly layer = ChromiumHost.layerNoDeps.pipe(
    Layer.provide([HostDiagnosticsProbe.layer, ProcessInspector.layer]),
  );
}
