import { Cause, Effect, Exit, Option } from 'effect';
import { AsyncResult, type AtomRegistry } from 'effect/reactivity';
import { useEffect, useRef } from 'react';

import type { SurfaceDetail } from '@isagi/shared/contracts';

import { toastCopy } from '../../copy/index.js';
import { holdsSelection } from '../dom-selection.js';
import { isPaletteOpen } from '../palette/store.js';
import { isPhoneShell, isTextEntryElement } from '../shell/index.js';
import { sessionObject } from '../state/channel.js';
import { patch, peek } from '../state/policy.js';
import { useRegistry } from '../state/registry.js';
import { forkApp } from '../state/runtime.js';
import { showToast } from '../toast/index.js';
import { resolveActivePaneId, type WorkspaceData } from './model.js';
import {
  cachedWorkspaceData,
  patchWorkspaceData,
  readFresh,
  refreshWorkspace,
  surfaceDetailAtom,
} from './queries.js';
import { setWorktreeEnvironmentFocus } from './runtime-data.js';
import {
  activePaneBySurfaceAtom,
  activeSurfaceByWorktreeAtom,
  diagramFullViewOpenAtom,
  drawerAtom,
  phoneOverlayCountAtom,
  selectionAtom,
  selectWorktree,
  setActivePane,
  setActiveSurface,
  workflowInspectorOpenAtom,
} from './store.js';

type Registry = AtomRegistry.AtomRegistry;

export interface ActivateSurfaceInput {
  readonly worktreeId: number;
  readonly surfaceId: number;
}

export interface ActivatePaneInput extends ActivateSurfaceInput {
  readonly paneId: number;
}

interface ActivateOptions {
  readonly persist?: boolean | undefined;
}

interface PaneFocusTarget {
  readonly priority: number;
  readonly focus: () => void;
}

interface PaneFocusRegistration extends PaneFocusTarget {
  readonly token: symbol;
}

/**
 * The workbench focus router's state, one per app session (registry). Imperative on purpose: focus
 * targets are DOM callbacks and frames are `requestAnimationFrame` handles, nothing renders from it.
 *
 * - focus revisions per worktree: a persistence or detail load only lands if no newer activation
 *   for that worktree started meanwhile (no request is aborted; stale outcomes are ignored);
 * - registered pane focus targets and the pending focus request;
 * - the scheduled focus frames and their revision;
 * - the drawer's focus function while it is open;
 * - whether keyboard focus is held back after a focus request from outside the app;
 * - whether the primary pointer is down, and whether a focus request came due meanwhile.
 */
interface WorkbenchFocus {
  readonly focusRevisionByWorktreeId: Map<number, number>;
  readonly focusTargetsByPaneKey: Map<string, PaneFocusRegistration[]>;
  pendingFocusKey: string | null;
  scheduledFocusRevision: number;
  scheduledFocusFrames: readonly number[];
  drawerFocusTarget: (() => void) | null;
  /**
   * Set by `applyFocusRequest`, cleared by the user's next activation (a click on a pane, a surface
   * or worktree selection, closing chrome: `activatePane`, `activateSurface`,
   * `restoreActivePaneFocus`), never by a pane re-asserting focus as it renders. While set, no pane takes keyboard focus, so keys the
   * user was typing elsewhere cannot answer the prompt the request brought into view.
   */
  keyboardHeld: boolean;
  /** Kept by `trackPointerPress`. Moving focus during a press would end the drag that selects text. */
  pointerPressed: boolean;
  /** The pending focus request came due during a press; `trackPointerPress` takes it up on release. */
  focusDueOnRelease: boolean;
}

export const workbenchFocusAtom = sessionObject((): WorkbenchFocus => ({
  focusRevisionByWorktreeId: new Map(),
  focusTargetsByPaneKey: new Map(),
  pendingFocusKey: null,
  scheduledFocusRevision: 0,
  scheduledFocusFrames: [],
  drawerFocusTarget: null,
  keyboardHeld: false,
  pointerPressed: false,
  focusDueOnRelease: false,
}));

const focusOf = (registry: Registry): WorkbenchFocus => registry.get(workbenchFocusAtom);

/**
 * Activate a surface as a workbench-level user action. The surface switches
 * immediately; once pane detail is known, the surface's active pane becomes the
 * keyboard target and the runtime focus row is persisted with both ids.
 */
export function activateSurface(registry: Registry, input: ActivateSurfaceInput) {
  focusOf(registry).keyboardHeld = false;
  const paneId = resolvePaneIdFromCache(registry, input.surfaceId);
  if (paneId !== null) releasePaneSelection(input.surfaceId, paneId);
  activateSurfaceUnheld(registry, input);
}

function activateSurfaceUnheld(registry: Registry, input: ActivateSurfaceInput) {
  const revision = nextFocusRevision(registry, input.worktreeId);
  setActiveSurface(registry, input.worktreeId, input.surfaceId);

  const cachedPaneId = resolvePaneIdFromCache(registry, input.surfaceId);
  if (cachedPaneId !== null) {
    activatePaneWithRevision(
      registry,
      { ...input, paneId: cachedPaneId },
      { persist: true },
      revision,
    );
    return;
  }

  // A fresh detail read (the old `fetchQuery({ staleTime: 0 })`), detached from any component.
  forkApp(
    registry,
    Effect.gen(function* () {
      const loaded = yield* Effect.exit(readFresh(surfaceDetailAtom(input.surfaceId)));
      if (!focusRevisionMatches(registry, input.worktreeId, revision)) {
        return;
      }
      if (Exit.isSuccess(loaded)) {
        const paneId = resolvePaneIdFromDetail(loaded.value);
        if (paneId !== null) {
          activatePaneWithRevision(registry, { ...input, paneId }, { persist: true }, revision);
          return;
        }
        persistEnvironmentFocus(registry, { ...input, activePaneId: null }, revision);
        return;
      }
      persistEnvironmentFocus(registry, { ...input, activePaneId: null }, revision);
      yield* Effect.logError(
        '[workspace] surface activation detail load failed',
        Cause.squash(loaded.cause),
      );
    }),
  );
}

/**
 * Activate a pane as a workbench-level user action. This is the semantic path:
 * active pane means keyboard focus belongs to the pane's registered target.
 */
export function activatePane(
  registry: Registry,
  input: ActivatePaneInput,
  options: ActivateOptions = {},
) {
  focusOf(registry).keyboardHeld = false;
  const revision = nextFocusRevision(registry, input.worktreeId);
  activatePaneWithRevision(registry, input, { persist: options.persist ?? true }, revision);
}

/**
 * Apply a focus request from outside the app (`isagi surfaces focus`) as navigation: select the
 * surface's worktree, then make the pane, or the surface when no pane is named, active and persist
 * that focus. Keyboard focus is not handed over: whatever had it loses it, and no pane takes it
 * until the user next activates something, so the request cannot redirect keys the user is typing
 * (see `keyboardHeld`). A worktree the held workspace does not list yet (one the CLI just opened)
 * is looked up on a fresh read, and the request is dropped if the user changed the selection
 * meanwhile or the worktree is gone.
 */
export function applyFocusRequest(
  registry: Registry,
  input: ActivateSurfaceInput & { readonly paneId: number | null },
) {
  const apply = (projectId: number) => {
    focusOf(registry).keyboardHeld = true;
    releaseKeyboardFocus();
    selectWorktree(registry, projectId, input.worktreeId);
    if (input.paneId === null) {
      activateSurfaceUnheld(registry, { worktreeId: input.worktreeId, surfaceId: input.surfaceId });
    } else {
      activatePaneWithRevision(
        registry,
        { ...input, paneId: input.paneId },
        { persist: true },
        nextFocusRevision(registry, input.worktreeId),
      );
    }
  };
  const projectId = projectIdOfWorktree(cachedWorkspaceData(registry), input.worktreeId);
  if (projectId !== null) {
    apply(projectId);
    return;
  }
  const selection = registry.get(selectionAtom);
  forkApp(
    registry,
    Effect.gen(function* () {
      const fresh = yield* Effect.exit(refreshWorkspace());
      if (registry.get(selectionAtom) !== selection) return;
      if (Exit.isFailure(fresh)) {
        return yield* Effect.logError(
          '[workspace] focus request workspace read failed',
          Cause.squash(fresh.cause),
        );
      }
      const freshProjectId = projectIdOfWorktree(fresh.value, input.worktreeId);
      if (freshProjectId !== null) apply(freshProjectId);
    }),
  );
}

function releaseKeyboardFocus() {
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  if (active instanceof HTMLElement) active.blur();
}

function projectIdOfWorktree(data: WorkspaceData | undefined, worktreeId: number) {
  const project = data?.projects.find(
    (candidate) =>
      candidate.status === 'present' &&
      candidate.worktrees.some((worktree) => worktree.id === worktreeId),
  );
  return project?.id ?? null;
}

/**
 * Surface detail can reveal the runtime-restored active pane after navigation or
 * app startup. This syncs local active-pane state and keyboard focus without
 * turning a read into a persistence mutation.
 */
export function syncActivePaneFromSurfaceDetail(
  registry: Registry,
  input: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly panes: SurfaceDetail['panes'];
    readonly detailActivePaneId: number | null;
    readonly preferredPaneId?: number | null | undefined;
  },
) {
  const paneId =
    input.preferredPaneId ??
    resolveActivePaneId(
      input.panes,
      registry.get(activePaneBySurfaceAtom)[input.surfaceId],
      input.detailActivePaneId,
    );
  if (paneId === null) {
    return;
  }
  setActivePane(registry, input.surfaceId, paneId);
  requestPaneFocus(registry, input.surfaceId, paneId);
}

/**
 * Return keyboard focus to the active pane after a person's action: closing focus-capturing chrome,
 * or selecting, opening or deleting a worktree. The action is the person's next activation, so it
 * ends a focus request's keyboard hold, and any text selection left in that pane, which would
 * otherwise keep the keyboard from it. Code that only re-asserts focus because a pane rendered
 * uses `reassertActivePaneFocus`.
 */
export function restoreActivePaneFocus(registry: Registry) {
  focusOf(registry).keyboardHeld = false;
  const target = resolveActivePaneTarget(registry);
  if (target) releasePaneSelection(target.surfaceId, target.paneId);
  reassertActivePaneFocus(registry);
}

/**
 * Re-assert keyboard focus on the active pane once it can take it (a terminal revealed, a player
 * mounted). Not a person's action: a focus request's keyboard hold still applies.
 */
export function reassertActivePaneFocus(registry: Registry) {
  const target = resolveActivePaneTarget(registry);
  if (!target) {
    return;
  }
  requestPaneFocus(registry, target.surfaceId, target.paneId);
}

/**
 * Register the commands drawer's keyboard-focus function while the drawer is
 * mounted open. Last registration wins; the returned unregister clears only its
 * own registration, mirroring `registerPaneFocusTarget`'s token discipline so a
 * late cleanup cannot strand a newer target.
 */
export function registerDrawerFocusTarget(registry: Registry, focus: () => void): () => void {
  const state = focusOf(registry);
  state.drawerFocusTarget = focus;
  return () => {
    if (state.drawerFocusTarget === focus) {
      state.drawerFocusTarget = null;
    }
  };
}

/**
 * Route keyboard focus to the current workbench owner after focus-capturing
 * chrome closes: the open drawer when present, else the active pane.
 *
 * When the drawer is open but its target has not registered yet (it mounted in
 * the same commit), this does nothing on purpose — the drawer's own
 * focus-on-open effect lands focus, whereas a pane restore here would schedule a
 * deferred focus that steals it back and misdirects keystrokes to a hidden PTY.
 *
 * The rule is owner-based, not handoff-based: if the drawer is open for any
 * reason, pane restoration is wrong. `drawer.open` in the store is synchronous
 * and authoritative even before the drawer component's effects run.
 *
 * `restorePaneFocus` is a unit-test seam only; production callers pass nothing.
 */
export function restoreWorkbenchFocus(
  registry: Registry,
  restorePaneFocus: () => void = () => restoreActivePaneFocus(registry),
) {
  if (registry.get(drawerAtom).open) {
    focusOf(registry).drawerFocusTarget?.();
    return;
  }
  restorePaneFocus();
}

/**
 * Whether the active pane may take keyboard focus right now: true only when no
 * focus-owning overlay is open and no outside focus request is holding keyboard
 * focus back (`keyboardHeld`). The command palette owns focus while open (its
 * focus effect asserts it in every view, the busy panel included); the commands
 * drawer owns it when open with the palette closed; the workflow inspector and
 * diagram full-view modal own it while open, even after a click on chrome below
 * drops focus to the body, because a terminal or plan reader that took focus or
 * keys then would swallow Escape or trigger hidden actions behind the overlay.
 *
 * One fact, two enforcement points: the focus scheduler below, and the terminal
 * presentation controller's self-asserting focus calls. Read at focus time,
 * never cached, so it is always current.
 */
export function paneFocusAllowed(registry: Registry): boolean {
  return (
    !focusOf(registry).keyboardHeld &&
    !isPaletteOpen(registry) &&
    !registry.get(drawerAtom).open &&
    !registry.get(workflowInspectorOpenAtom) &&
    !registry.get(diagramFullViewOpenAtom) &&
    registry.get(phoneOverlayCountAtom) === 0
  );
}

/**
 * Whether the user is pressing the pointer, or has text selected in this pane: focus that moves now
 * would take the selection away. Kept apart from `paneFocusAllowed`, which also gates shortcuts that
 * must keep working while text is selected.
 */
export function paneFocusInterruptsUser(registry: Registry, surfaceId: number, paneId: number) {
  return focusOf(registry).pointerPressed || paneHoldsSelection(paneFocusKey(surfaceId, paneId));
}

/** Follow the primary pointer on `target` (the window), so pane focus can wait for its release. */
export function trackPointerPress(registry: Registry, target: EventTarget): () => void {
  const state = focusOf(registry);
  const press = (event: Event) => {
    if ((event as PointerEvent).button === 0) state.pointerPressed = true;
  };
  const release = (event?: Event) => {
    const waiting = state.focusDueOnRelease || state.scheduledFocusFrames.length > 0;
    state.pointerPressed = false;
    state.focusDueOnRelease = false;
    const key = state.pendingFocusKey;
    if (!waiting || key === null) return;
    // Delivered before this press's `click`, so a menu that the click opens keeps the keyboard. A
    // selection still standing may be one this click is about to clear, so that is judged after it.
    if (event?.type === 'pointerup' && !paneHoldsSelection(key)) {
      state.scheduledFocusRevision += 1;
      cancelScheduledFocusFrames(state);
      deliverFocus(registry, key);
      return;
    }
    scheduleFocus(registry, key);
  };
  // A press can end without a pointerup here: the browser cancels it, or the window loses focus.
  const releases = ['pointerup', 'pointercancel'];
  target.addEventListener('pointerdown', press, true);
  for (const type of releases) target.addEventListener(type, release, true);
  // Not captured: that would also hear every element's blur, which the press itself causes.
  target.addEventListener('blur', release);
  return () => {
    target.removeEventListener('pointerdown', press, true);
    for (const type of releases) target.removeEventListener(type, release, true);
    target.removeEventListener('blur', release);
    release();
  };
}

/**
 * Whether programmatic focus may move onto a text-entry element (a textarea,
 * text input, terminal, or the browser's hidden page input). False whenever an
 * overlay owns focus or the session is running in the phone shell, where
 * focusing text entry from code would pop the software keyboard.
 */
export function programmaticTextFocusAllowed(registry: Registry): boolean {
  return paneFocusAllowed(registry) && !isPhoneShell(registry);
}

/**
 * Focuses `target` programmatically, respecting the phone text-entry rule.
 * When `target` is a text-entry element and programmatic text focus is
 * suppressed, does nothing — never substitutes a pane shell, which would close
 * an open keyboard if re-asserted during typing.
 */
export function focusProgrammatically(
  registry: Registry,
  target: HTMLElement | null | undefined,
  options?: FocusOptions,
): boolean {
  if (!target) return false;
  if (isTextEntryElement(target) && !programmaticTextFocusAllowed(registry)) {
    return false;
  }
  target.focus(options);
  return true;
}

export function cancelWorkbenchFocusPersistence(registry: Registry, worktreeId: number) {
  nextFocusRevision(registry, worktreeId);
}

export function registerPaneFocusTarget(
  registry: Registry,
  input: {
    readonly surfaceId: number;
    readonly paneId: number;
    readonly priority?: number | undefined;
    readonly focus: () => void;
  },
) {
  const state = focusOf(registry);
  const key = paneFocusKey(input.surfaceId, input.paneId);
  const registration: PaneFocusRegistration = {
    token: Symbol(`pane-focus-${key}`),
    priority: input.priority ?? 0,
    focus: input.focus,
  };
  const registrations = state.focusTargetsByPaneKey.get(key) ?? [];
  state.focusTargetsByPaneKey.set(key, [...registrations, registration]);

  if (state.pendingFocusKey === key || activePaneKey(registry) === key) {
    requestPaneFocus(registry, input.surfaceId, input.paneId);
  }

  return () => {
    const current = state.focusTargetsByPaneKey.get(key);
    if (!current) {
      return;
    }
    const next = current.filter((candidate) => candidate.token !== registration.token);
    if (next.length === 0) {
      state.focusTargetsByPaneKey.delete(key);
    } else {
      state.focusTargetsByPaneKey.set(key, next);
    }
  };
}

export function usePaneFocusTarget(input: {
  readonly surfaceId: number;
  readonly paneId: number;
  readonly priority?: number | undefined;
  readonly enabled?: boolean | undefined;
  readonly focus: () => void;
}) {
  const registry = useRegistry();
  const focusRef = useRef(input.focus);
  focusRef.current = input.focus;

  useEffect(() => {
    if (input.enabled === false) {
      return;
    }
    return registerPaneFocusTarget(registry, {
      surfaceId: input.surfaceId,
      paneId: input.paneId,
      priority: input.priority,
      focus: () => focusRef.current(),
    });
  }, [registry, input.enabled, input.paneId, input.priority, input.surfaceId]);
}

function activatePaneWithRevision(
  registry: Registry,
  input: ActivatePaneInput,
  options: Required<ActivateOptions>,
  revision: number,
) {
  setActiveSurface(registry, input.worktreeId, input.surfaceId);
  setActivePane(registry, input.surfaceId, input.paneId);
  requestPaneFocus(registry, input.surfaceId, input.paneId);
  if (options.persist) {
    persistEnvironmentFocus(registry, { ...input, activePaneId: input.paneId }, revision);
  }
}

function requestPaneFocus(registry: Registry, surfaceId: number, paneId: number) {
  const key = paneFocusKey(surfaceId, paneId);
  focusOf(registry).pendingFocusKey = key;
  scheduleFocus(registry, key);
}

function scheduleFocus(registry: Registry, key: string) {
  const state = focusOf(registry);
  state.scheduledFocusRevision += 1;
  const revision = state.scheduledFocusRevision;
  cancelScheduledFocusFrames(state);

  const run = () => {
    // A stale callback must not clear a newer request's pending key.
    if (revision === state.scheduledFocusRevision) deliverFocus(registry, key);
  };

  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    run();
    return;
  }

  let firstFrame = 0;
  let secondFrame = 0;
  firstFrame = window.requestAnimationFrame(() => {
    state.scheduledFocusFrames = state.scheduledFocusFrames.filter((frame) => frame !== firstFrame);
    secondFrame = window.requestAnimationFrame(() => {
      state.scheduledFocusFrames = state.scheduledFocusFrames.filter(
        (frame) => frame !== secondFrame,
      );
      run();
    });
    state.scheduledFocusFrames = [...state.scheduledFocusFrames, secondFrame];
  });
  state.scheduledFocusFrames = [firstFrame];
}

function deliverFocus(registry: Registry, key: string) {
  const state = focusOf(registry);
  // Ownership is checked at fire time, not request time: that is what defeats
  // the steal. A palette row's `run()` may request pane focus while the
  // palette is still up; by the time the deferred callback runs an overlay
  // owns focus and the request dies here. `pendingFocusKey` is cleared so a
  // later pane registration cannot resurrect an obsolete request — each
  // overlay's own close path is the correctly ordered way pane focus returns.
  if (!paneFocusAllowed(registry)) {
    state.pendingFocusKey = null;
    return;
  }
  const target = bestTargetForKey(state, key);
  if (!target) {
    state.pendingFocusKey = key;
    return;
  }
  // The press may be the start of a text selection, so the request waits for the release.
  if (state.pointerPressed) {
    state.pendingFocusKey = key;
    state.focusDueOnRelease = true;
    return;
  }
  state.pendingFocusKey = null;
  if (paneHoldsSelection(key)) return;
  target.focus();
}

function cancelScheduledFocusFrames(state: WorkbenchFocus) {
  if (typeof window === 'undefined' || typeof window.cancelAnimationFrame !== 'function') {
    state.scheduledFocusFrames = [];
    return;
  }
  for (const frame of state.scheduledFocusFrames) {
    window.cancelAnimationFrame(frame);
  }
  state.scheduledFocusFrames = [];
}

function bestTargetForKey(state: WorkbenchFocus, key: string) {
  const targets = state.focusTargetsByPaneKey.get(key);
  if (!targets?.length) {
    return null;
  }
  return [...targets].sort((left, right) => right.priority - left.priority)[0] ?? null;
}

/**
 * Persist the worktree's focus row. The write is never aborted (uninterruptible, detached from
 * components); only a stale outcome is ignored, by the worktree's focus revision. Success patches
 * the held workspace and surface detail in place; a failure of the latest activation toasts.
 */
function persistEnvironmentFocus(
  registry: Registry,
  input: ActivateSurfaceInput & { readonly activePaneId: number | null },
  revision: number,
) {
  forkApp(
    registry,
    Effect.gen(function* () {
      const persisted = yield* Effect.exit(
        Effect.uninterruptible(
          setWorktreeEnvironmentFocus(input.worktreeId, {
            activeSurfaceId: input.surfaceId,
            activePaneId: input.activePaneId,
          }),
        ),
      );
      if (!focusRevisionMatches(registry, input.worktreeId, revision)) {
        return;
      }
      if (Exit.isSuccess(persisted)) {
        commitPersistedEnvironmentFocus(registry, input);
        return;
      }
      showToast(registry, {
        id: `surface-focus-persist-failed:${input.worktreeId}`,
        kind: 'warning',
        title: toastCopy.surfaceFocusPersistFailed.title,
        subtitle: toastCopy.surfaceFocusPersistFailed.subtitle,
      });
      yield* Effect.logError(
        '[workspace] surface focus persistence failed',
        Cause.squash(persisted.cause),
      );
    }),
  );
}

function commitPersistedEnvironmentFocus(
  registry: Registry,
  input: ActivateSurfaceInput & { readonly activePaneId: number | null },
) {
  patchWorkspaceData(registry, (data) => ({
    projects: data.projects.map((project) => {
      if (project.status !== 'present') {
        return project;
      }
      return {
        ...project,
        worktrees: project.worktrees.map((worktree) =>
          worktree.id === input.worktreeId &&
          worktree.surfaces.some((surface) => surface.id === input.surfaceId)
            ? {
                ...worktree,
                activeSurfaceId: input.surfaceId,
                surfaces: worktree.surfaces.map((surface) => ({
                  ...surface,
                  activePaneId:
                    surface.id === input.surfaceId &&
                    input.activePaneId !== null &&
                    surface.panes.some((pane) => pane.id === input.activePaneId)
                      ? input.activePaneId
                      : null,
                })),
              }
            : worktree,
        ),
      };
    }),
  }));

  patch(registry, surfaceDetailAtom(input.surfaceId), (detail) => ({
    ...detail,
    activePaneId: input.activePaneId,
  }));
}

function resolvePaneIdFromCache(registry: Registry, surfaceId: number) {
  const storePaneId = registry.get(activePaneBySurfaceAtom)[surfaceId];
  if (storePaneId !== undefined) {
    return storePaneId;
  }
  const detail = Option.getOrUndefined(
    Option.flatMap(peek(registry, surfaceDetailAtom(surfaceId)), AsyncResult.value),
  );
  return detail ? resolvePaneIdFromDetail(detail) : null;
}

function resolvePaneIdFromDetail(detail: SurfaceDetail) {
  return resolveActivePaneId(detail.panes, null, detail.activePaneId);
}

/**
 * The worktree's active surface: the one activated here, or the one the runtime remembers until something has been.
 * `null` when it has none, `undefined` while the worktree is not known.
 */
function activeSurfaceIdOf(registry: Registry, worktreeId: number): number | null | undefined {
  const activated = registry.get(activeSurfaceByWorktreeAtom)[worktreeId];
  if (activated !== undefined) return activated;
  return cachedWorkspaceData(registry)
    ?.projects.filter((project) => project.status === 'present')
    .flatMap((project) => project.worktrees)
    .find((candidate) => candidate.id === worktreeId)?.activeSurfaceId;
}

/**
 * Whether the workbench has moved on from this surface, rather than only redrawn it (zen mode remounts the canvas).
 * A workspace that is not known yet is no evidence of leaving.
 */
export function hasLeftSurface(registry: Registry, input: ActivateSurfaceInput): boolean {
  const selection = registry.get(selectionAtom);
  if (selection.kind !== 'worktree' || selection.worktreeId !== input.worktreeId) return true;
  const active = activeSurfaceIdOf(registry, input.worktreeId);
  return active !== undefined && active !== input.surfaceId;
}

function resolveActivePaneTarget(registry: Registry): ActivatePaneInput | null {
  const selection = registry.get(selectionAtom);
  if (selection.kind !== 'worktree') {
    return null;
  }
  const worktreeId = selection.worktreeId;
  const data = cachedWorkspaceData(registry);
  const worktree = data?.projects
    .filter((project) => project.status === 'present')
    .flatMap((project) => project.worktrees)
    .find((candidate) => candidate.id === worktreeId);
  if (!worktree) {
    return null;
  }
  const surfaceId = activeSurfaceIdOf(registry, worktreeId);
  if (surfaceId === null || surfaceId === undefined) {
    return null;
  }
  const paneId = resolvePaneIdFromCache(registry, surfaceId);
  return paneId === null ? null : { worktreeId, surfaceId, paneId };
}

function activePaneKey(registry: Registry) {
  const target = resolveActivePaneTarget(registry);
  return target ? paneFocusKey(target.surfaceId, target.paneId) : null;
}

/** Names a pane to the router. `SurfaceLayout` puts it on the pane's wrapper as `data-pane-focus-key`. */
export function paneFocusKey(surfaceId: number, paneId: number) {
  return `${surfaceId}:${paneId}`;
}

function paneHoldsSelection(key: string) {
  if (typeof document === 'undefined') return false;
  const root = document.querySelector(`[data-pane-focus-key="${key}"]`);
  return root !== null && holdsSelection(root);
}

function releasePaneSelection(surfaceId: number, paneId: number) {
  if (paneHoldsSelection(paneFocusKey(surfaceId, paneId))) window.getSelection()?.removeAllRanges();
}

function nextFocusRevision(registry: Registry, worktreeId: number) {
  const revisions = focusOf(registry).focusRevisionByWorktreeId;
  const revision = (revisions.get(worktreeId) ?? 0) + 1;
  revisions.set(worktreeId, revision);
  return revision;
}

function focusRevisionMatches(registry: Registry, worktreeId: number, revision: number) {
  return focusOf(registry).focusRevisionByWorktreeId.get(worktreeId) === revision;
}
