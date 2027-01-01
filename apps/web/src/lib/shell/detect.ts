import { useAtomValue } from '@effect/atom-react';
import { Atom, type AtomRegistry } from 'effect/reactivity';

export type ShellKind = 'desktop' | 'phone';

/**
 * Maximum shorter screen side (in CSS px) for a coarse-pointer device to be
 * classified as a phone. Stable across orientation changes, software keyboard,
 * and split screen because it reads physical screen geometry, not viewport size.
 */
export const PHONE_MAX_SHORT_SIDE_PX = 600;

export interface ShellEnvironment {
  readonly coarsePrimaryPointer: boolean;
  readonly screenWidth: number;
  readonly screenHeight: number;
}

/**
 * Pure shell classification: a phone has a coarse primary pointer and a shorter
 * screen side under 600 CSS px. Intentionally does not require `hover: none`
 * because some Android phones misreport hover capability.
 */
export function detectShellKind(env: ShellEnvironment): ShellKind {
  if (!env.coarsePrimaryPointer) return 'desktop';
  if (env.screenWidth <= 0 || env.screenHeight <= 0) return 'desktop';
  return Math.min(env.screenWidth, env.screenHeight) < PHONE_MAX_SHORT_SIDE_PX
    ? 'phone'
    : 'desktop';
}

/** Evaluates shell kind once against the current browser window. */
export function detectCurrentShellKind(): ShellKind {
  if (typeof window === 'undefined') return 'desktop';
  const coarsePrimaryPointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const screenWidth = window.screen?.width ?? 0;
  const screenHeight = window.screen?.height ?? 0;
  return detectShellKind({ coarsePrimaryPointer, screenWidth, screenHeight });
}

/**
 * The active shell for this page load. Decided once at startup, never on
 * resize, and seedable in tests and browser fixtures via `setShellKind`.
 */
export const shellKindAtom = Atom.make<ShellKind>(detectCurrentShellKind()).pipe(Atom.keepAlive);

/** Reads whether the current session is running in the phone shell. */
export function isPhoneShell(registry: AtomRegistry.AtomRegistry): boolean {
  return registry.get(shellKindAtom) === 'phone';
}

/**
 * Sets `data-shell` on the document root before first render. It is for styling
 * only: the phone's root tokens, and the `phone:` variant (`styles.css`) that
 * sizes shared components for touch. Code never queries it; behaviour and
 * structure come from `shellKindAtom`, in the shell and pane adapters, or props.
 */
export function applyDocumentShell(
  kind: ShellKind,
  root: { readonly dataset: DOMStringMap } | undefined = typeof document === 'undefined'
    ? undefined
    : document.documentElement,
): void {
  if (root !== undefined && root.dataset.shell !== kind) {
    root.dataset.shell = kind;
  }
}

/** Seeds the shell kind in the registry and keeps the root styling attribute in sync. */
export function setShellKind(
  registry: AtomRegistry.AtomRegistry,
  kind: ShellKind,
  root?: { readonly dataset: DOMStringMap },
): void {
  registry.set(shellKindAtom, kind);
  applyDocumentShell(kind, root);
}

/** Subscribes to the session's shell kind. */
export function useShellKind(): ShellKind {
  return useAtomValue(shellKindAtom);
}
