/**
 * Serialized ACP connection ownership and Bypass (`--dangerously-skip-permissions`) relaunch
 * state machine for Antigravity's `LiveSdkSessionSource`.
 *
 * Guarantees:
 * - Every `agy acp` transport lives in a child scope forked from `sourceScope` under
 *   `uninterruptibleMask` with `onInterrupt` cleanup so no detached process can leak.
 * - `relaunching` stays `true` (and `getConnection()` returns `null`) across the entire
 *   close -> open -> initialize -> session/load -> session/resume -> setConfigOption sequence,
 *   so incoming prompts are queued rather than sent to an unloaded session.
 * - A failed Bypass relaunch falls back to non-bypass and re-applies the previous native mode.
 * - A failed non-bypass relaunch (leaving Bypass) restores the prior Bypass connection or
 *   faults the session with `AntigravityExited` so the session never ends up silently dead.
 */
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect, Exit, Scope, Semaphore } from 'effect';

import type {
  DriverCapabilities,
  LiveSdkSourceEvent,
  SessionSettings,
} from '../../drivers/sdk/index.js';
import type { AcpLineTransport, AcpSpawnFailed } from './acp-process.js';
import type { AcpServerReply, AcpServerRequest } from './acp-rpc.js';
import { makeAcpConnection, type AcpConnection } from './acp-session.js';
import type { AcpInitializeResult, AcpOpenedSession } from './acp-updates.js';
import {
  antigravityNativeMode,
  parseAntigravityApprovalModeId,
  type AntigravityApprovalModeId,
} from './approval-modes.js';

export interface AntigravityConnectionManagerDeps {
  readonly sourceScope: Scope.Scope;
  readonly resolvedCwd: string;
  readonly openTransport: (options: {
    readonly bypass: boolean;
  }) => Effect.Effect<AcpLineTransport, AcpSpawnFailed, Scope.Scope>;
  readonly onServerRequest: (request: AcpServerRequest) => Effect.Effect<AcpServerReply>;
  readonly abortPendingResponders: () => Effect.Effect<void>;
  readonly emitSideEvent: (event: LiveSdkSourceEvent) => Effect.Effect<void>;
  readonly refreshCapabilitiesFromConfigOptions: (
    configOptions: readonly unknown[],
  ) => Effect.Effect<void>;
  readonly getState: () => {
    readonly sessionId: string | null;
    readonly settings: SessionSettings;
    readonly capabilities: DriverCapabilities;
  };
  readonly setModeState: (update: {
    readonly heldApprovalMode: AntigravityApprovalModeId;
    readonly settings: SessionSettings;
  }) => void;
  readonly onInitialized?: ((result: AcpInitializeResult) => Effect.Effect<void>) | undefined;
  readonly onConnectionAttached: (conn: AcpConnection) => Effect.Effect<void>;
  readonly onFatalDisconnect: (fault: ToolFault) => Effect.Effect<void>;
}

export interface AntigravityConnectionManager {
  readonly getConnection: () => AcpConnection | null;
  readonly getOpenedSession: () => AcpOpenedSession | null;
  readonly setOpenedSession: (session: AcpOpenedSession | null) => void;
  readonly isBypassLaunched: () => boolean;
  readonly isRelaunching: () => boolean;
  readonly hasConnection: () => boolean;
  readonly openConnection: (bypass: boolean) => Effect.Effect<AcpConnection, ToolFault>;
  readonly openIfNone: (bypass: boolean) => Effect.Effect<AcpConnection, ToolFault>;
  readonly performBypassRelaunch: (
    targetBypass: boolean,
    targetMode: AntigravityApprovalModeId,
    opts?: { readonly exitPlan?: boolean | undefined },
  ) => Effect.Effect<void, ToolFault>;
  readonly close: () => Effect.Effect<void>;
}

export const makeAntigravityConnectionManager = (
  deps: AntigravityConnectionManagerDeps,
): Effect.Effect<AntigravityConnectionManager> =>
  Effect.gen(function* () {
    const connLock = yield* Semaphore.make(1);
    let connScope: Scope.Closeable | null = null;
    let connection: AcpConnection | null = null;
    let openedSession: AcpOpenedSession | null = null;
    let bypassLaunched = false;
    let relaunching = false;

    const closeLocked = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* deps.abortPendingResponders();
        connection = null;
        openedSession = null;
        if (connScope !== null) {
          const toClose = connScope;
          connScope = null;
          yield* Scope.close(toClose, Exit.void);
        }
      });

    /**
     * Opens a new transport + initialized `AcpConnection` inside a child scope of `sourceScope`.
     * When `publishImmediately` is false (used by `performBypassRelaunch`), `connection` stays
     * `null` until load/resume/mode-set complete so concurrent prompts queue instead of hitting
     * an unloaded session.
     */
    const openFreshLocked = (
      bypass: boolean,
      publishImmediately: boolean,
    ): Effect.Effect<
      { readonly conn: AcpConnection; readonly scope: Scope.Closeable },
      ToolFault
    > =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* closeLocked();
          const scope = yield* Scope.fork(deps.sourceScope);
          const result = yield* restore(
            Effect.gen(function* () {
              const transport = yield* deps.openTransport({ bypass });
              const conn = yield* makeAcpConnection(transport, {
                onServerRequest: deps.onServerRequest,
              });
              const init = yield* conn.initialize();
              return { conn, init };
            }).pipe(
              Scope.provide(scope),
              Effect.mapError(() => new ToolFault({ reason: 'AntigravityStartup' })),
            ),
          ).pipe(
            Effect.onInterrupt(() => Scope.close(scope, Exit.void)),
            Effect.result,
          );

          if (result._tag === 'Failure') {
            yield* Scope.close(scope, Exit.void);
            return yield* result.failure;
          }

          connScope = scope;
          bypassLaunched = bypass;
          if (deps.onInitialized !== undefined) {
            yield* deps.onInitialized(result.success.init);
          }
          if (publishImmediately) {
            connection = result.success.conn;
            yield* deps.onConnectionAttached(result.success.conn);
          }
          return { conn: result.success.conn, scope };
        }),
      );

    const publishConnectionLocked = (conn: AcpConnection): Effect.Effect<void> =>
      Effect.gen(function* () {
        connection = conn;
        yield* deps.onConnectionAttached(conn);
      });

    const loadAndResumeLocked = (
      conn: AcpConnection,
      sessionToResume: string,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const loadRes = yield* conn
          .loadSession({ sessionId: sessionToResume, cwd: deps.resolvedCwd })
          .pipe(Effect.result);
        if (loadRes._tag === 'Failure') {
          yield* Effect.logWarning('Antigravity relaunch session/load failed').pipe(
            Effect.annotateLogs({ sessionId: sessionToResume, error: String(loadRes.failure) }),
          );
        }
        const resumeRes = yield* conn
          .resumeSession({ sessionId: sessionToResume, cwd: deps.resolvedCwd })
          .pipe(Effect.result);
        if (resumeRes._tag === 'Success') {
          openedSession = resumeRes.success;
          if (openedSession.configOptions) {
            yield* deps.refreshCapabilitiesFromConfigOptions(openedSession.configOptions);
          }
          return true;
        }
        openedSession = null;
        yield* Effect.logWarning('Antigravity relaunch session/resume failed').pipe(
          Effect.annotateLogs({ sessionId: sessionToResume, error: String(resumeRes.failure) }),
        );
        return false;
      });

    const openConnection = (bypass: boolean): Effect.Effect<AcpConnection, ToolFault> =>
      connLock.withPermits(1)(
        Effect.sync(() => {
          relaunching = true;
        }).pipe(
          Effect.andThen(openFreshLocked(bypass, true).pipe(Effect.map(({ conn }) => conn))),
          Effect.ensuring(
            Effect.sync(() => {
              relaunching = false;
            }),
          ),
        ),
      );

    const openIfNone = (bypass: boolean): Effect.Effect<AcpConnection, ToolFault> =>
      connLock.withPermits(1)(
        Effect.gen(function* () {
          if (connection !== null) return connection;
          relaunching = true;
          return yield* openFreshLocked(bypass, true).pipe(
            Effect.map(({ conn }) => conn),
            Effect.ensuring(
              Effect.sync(() => {
                relaunching = false;
              }),
            ),
          );
        }),
      );

    const performBypassRelaunch = (
      targetBypass: boolean,
      targetMode: AntigravityApprovalModeId,
      opts?: { readonly exitPlan?: boolean | undefined },
    ): Effect.Effect<void, ToolFault> =>
      connLock.withPermits(1)(
        Effect.sync(() => {
          relaunching = true;
        }).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const { sessionId: sessionToResume, settings } = deps.getState();
              const previousMode: AntigravityApprovalModeId =
                parseAntigravityApprovalModeId(settings.effectiveOptions.approvalMode) ?? 'ask';
              const attempt = yield* openFreshLocked(targetBypass, false).pipe(Effect.result);

              if (attempt._tag === 'Failure') {
                if (targetBypass) {
                  // Fall back cleanly to non-bypass relaunch, re-applying previous native mode
                  const fallbackAttempt = yield* openFreshLocked(false, false).pipe(Effect.result);
                  if (fallbackAttempt._tag === 'Failure') {
                    yield* deps.onFatalDisconnect(new ToolFault({ reason: 'AntigravityExited' }));
                    return yield* fallbackAttempt.failure;
                  }
                  const fallbackConn = fallbackAttempt.success.conn;
                  if (sessionToResume) {
                    const resumed = yield* loadAndResumeLocked(fallbackConn, sessionToResume);
                    if (!resumed) {
                      yield* closeLocked();
                      yield* deps.onFatalDisconnect(new ToolFault({ reason: 'AntigravityExited' }));
                      return yield* new ToolFault({ reason: 'AntigravityStartup' });
                    }
                    const fallbackNativeMode =
                      previousMode !== 'bypass'
                        ? antigravityNativeMode(previousMode)
                        : opts?.exitPlan
                          ? 'default'
                          : null;
                    if (fallbackNativeMode !== null) {
                      yield* fallbackConn
                        .setConfigOption({
                          sessionId: sessionToResume,
                          configId: 'mode',
                          value: fallbackNativeMode,
                        })
                        .pipe(
                          Effect.catch((err) =>
                            Effect.logWarning('Antigravity fallback setConfigOption failed').pipe(
                              Effect.annotateLogs({
                                sessionId: sessionToResume,
                                error: String(err),
                              }),
                              Effect.as([]),
                            ),
                          ),
                        );
                    }
                  }
                  yield* publishConnectionLocked(fallbackConn);
                  const fallbackEffective: AntigravityApprovalModeId =
                    previousMode === 'bypass' ? 'ask' : previousMode;
                  const currentSettings = deps.getState().settings;
                  const { approvalMode: _clearedPending, ...restPending } =
                    currentSettings.pendingOptions;
                  const nextSettings: SessionSettings = {
                    ...currentSettings,
                    options: { ...currentSettings.options, approvalMode: fallbackEffective },
                    effectiveOptions: {
                      ...currentSettings.effectiveOptions,
                      approvalMode: fallbackEffective,
                    },
                    pendingOptions: restPending,
                    ...(opts?.exitPlan ? { plan: false, pendingPlan: null } : {}),
                  };
                  deps.setModeState({
                    heldApprovalMode: fallbackEffective,
                    settings: nextSettings,
                  });
                  yield* deps.emitSideEvent({
                    _tag: 'Notice',
                    tone: 'warn',
                    code: 'approval_mode_refused',
                    text: `Antigravity failed to relaunch in Bypass (${attempt.failure.reason}). Running in ${fallbackEffective}.`,
                    at: Date.now(),
                  });
                  yield* deps.emitSideEvent({ _tag: 'SettingsChanged', settings: nextSettings });
                  return;
                }

                // Leaving Bypass failed: try to restore prior Bypass connection; if that also fails, fault the session!
                yield* Effect.logWarning('Antigravity non-bypass relaunch failed').pipe(
                  Effect.annotateLogs({
                    sessionId: sessionToResume,
                    reason: attempt.failure.reason,
                  }),
                );
                const restoreAttempt = yield* openFreshLocked(true, false).pipe(Effect.result);
                if (restoreAttempt._tag === 'Success') {
                  const restoredConn = restoreAttempt.success.conn;
                  const restoredOk =
                    sessionToResume !== null
                      ? yield* loadAndResumeLocked(restoredConn, sessionToResume)
                      : true;
                  if (restoredOk) {
                    yield* publishConnectionLocked(restoredConn);
                    const currentSettings = deps.getState().settings;
                    const { approvalMode: _clearedPending, ...restPending } =
                      currentSettings.pendingOptions;
                    const restoredSettings: SessionSettings = {
                      ...currentSettings,
                      options: { ...currentSettings.options, approvalMode: 'bypass' },
                      effectiveOptions: {
                        ...currentSettings.effectiveOptions,
                        approvalMode: 'bypass',
                      },
                      pendingOptions: restPending,
                    };
                    deps.setModeState({ heldApprovalMode: 'bypass', settings: restoredSettings });
                    yield* deps.emitSideEvent({
                      _tag: 'Notice',
                      tone: 'warn',
                      code: 'approval_mode_refused',
                      text: `Antigravity failed to leave Bypass (${attempt.failure.reason}). Restored Bypass session.`,
                      at: Date.now(),
                    });
                    yield* deps.emitSideEvent({
                      _tag: 'SettingsChanged',
                      settings: restoredSettings,
                    });
                    return yield* attempt.failure;
                  }
                  yield* closeLocked();
                }

                yield* deps.emitSideEvent({
                  _tag: 'Notice',
                  tone: 'warn',
                  code: 'approval_mode_refused',
                  text: `Antigravity failed to leave Bypass (${attempt.failure.reason}) and could not restore the session.`,
                  at: Date.now(),
                });
                yield* deps.onFatalDisconnect(new ToolFault({ reason: 'AntigravityExited' }));
                return yield* attempt.failure;
              }

              const conn = attempt.success.conn;
              const resumedOk =
                sessionToResume !== null ? yield* loadAndResumeLocked(conn, sessionToResume) : true;
              if (!resumedOk) {
                yield* closeLocked();
                yield* deps.emitSideEvent({
                  _tag: 'Notice',
                  tone: 'warn',
                  code: 'relaunched_bypass',
                  text: 'Antigravity relaunched, but could not resume the previous conversation.',
                  at: Date.now(),
                });
                yield* deps.onFatalDisconnect(new ToolFault({ reason: 'AntigravityExited' }));
                return yield* new ToolFault({ reason: 'AntigravityStartup' });
              }

              // Set native mode after relaunch: non-bypass targets set their native mode, and
              // exiting Plan into Bypass resets native mode from 'plan' to 'default'.
              const nativeModeToSet =
                !targetBypass && targetMode !== 'bypass'
                  ? antigravityNativeMode(targetMode)
                  : opts?.exitPlan
                    ? 'default'
                    : null;
              if (nativeModeToSet !== null && sessionToResume) {
                const modeRes = yield* conn
                  .setConfigOption({
                    sessionId: sessionToResume,
                    configId: 'mode',
                    value: nativeModeToSet,
                  })
                  .pipe(Effect.result);
                if (modeRes._tag === 'Failure') {
                  yield* publishConnectionLocked(conn);
                  const currentSettings = deps.getState().settings;
                  const currentEffective = parseAntigravityApprovalModeId(
                    currentSettings.effectiveOptions.approvalMode,
                  );
                  const actualEffective: AntigravityApprovalModeId = targetBypass
                    ? 'bypass'
                    : currentEffective === 'bypass'
                      ? 'ask'
                      : (currentEffective ?? 'ask');
                  const { approvalMode: _clearedPending, ...restPending } =
                    currentSettings.pendingOptions;
                  const actualSettings: SessionSettings = {
                    ...currentSettings,
                    options: { ...currentSettings.options, approvalMode: actualEffective },
                    effectiveOptions: {
                      ...currentSettings.effectiveOptions,
                      approvalMode: actualEffective,
                    },
                    pendingOptions: restPending,
                  };
                  deps.setModeState({
                    heldApprovalMode: actualEffective,
                    settings: actualSettings,
                  });
                  yield* Effect.logWarning('Antigravity post-relaunch setConfigOption failed').pipe(
                    Effect.annotateLogs({
                      sessionId: sessionToResume,
                      targetMode,
                      nativeModeToSet,
                      error: String(modeRes.failure),
                    }),
                  );
                  yield* deps.emitSideEvent({
                    _tag: 'Notice',
                    tone: 'warn',
                    code: 'approval_mode_refused',
                    text: `Antigravity relaunched, but failed to apply mode ${targetMode}.`,
                    at: Date.now(),
                  });
                  yield* deps.emitSideEvent({
                    _tag: 'SettingsChanged',
                    settings: actualSettings,
                    capabilities: deps.getState().capabilities,
                  });
                  return yield* new ToolFault({ reason: 'AntigravitySetModeFailed' });
                }
                if (modeRes.success.length > 0) {
                  yield* deps.refreshCapabilitiesFromConfigOptions(modeRes.success);
                }
              }

              yield* publishConnectionLocked(conn);
              const currentSettings = deps.getState().settings;
              const { approvalMode: _clearedPending, ...restPending } =
                currentSettings.pendingOptions;
              const nextSettings: SessionSettings = {
                ...currentSettings,
                options: { ...currentSettings.options, approvalMode: targetMode },
                effectiveOptions: {
                  ...currentSettings.effectiveOptions,
                  approvalMode: targetBypass ? 'bypass' : targetMode,
                },
                pendingOptions: restPending,
                ...(opts?.exitPlan ? { plan: false, pendingPlan: null } : {}),
              };
              deps.setModeState({ heldApprovalMode: targetMode, settings: nextSettings });
              if (targetBypass) {
                yield* deps.emitSideEvent({
                  _tag: 'Notice',
                  tone: 'info',
                  code: 'relaunched_bypass',
                  text: 'Relaunched Antigravity in Bypass · conversation resumed',
                  at: Date.now(),
                });
              }
              yield* deps.emitSideEvent({
                _tag: 'SettingsChanged',
                settings: nextSettings,
                capabilities: deps.getState().capabilities,
              });
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              relaunching = false;
            }),
          ),
        ),
      );

    const close = (): Effect.Effect<void> =>
      connLock.withPermits(1)(
        Effect.gen(function* () {
          relaunching = true;
          yield* closeLocked();
        }),
      );

    return {
      getConnection: () => (relaunching ? null : connection),
      getOpenedSession: () => openedSession,
      setOpenedSession: (session) => {
        openedSession = session;
      },
      isBypassLaunched: () => bypassLaunched,
      isRelaunching: () => relaunching,
      hasConnection: () => connection !== null,
      openConnection,
      openIfNone,
      performBypassRelaunch,
      close,
    };
  });
