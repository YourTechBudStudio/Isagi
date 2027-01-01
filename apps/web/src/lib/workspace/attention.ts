import { Atom, type AtomRegistry } from 'effect/reactivity';

import type {
  AttentionSource,
  AttentionSourceIdentity,
  AttentionState,
  WorkflowRunSummary,
} from '@isagi/shared/contracts';

import type { Project, Surface, Worktree } from './types.js';
import type { AttachedRuns } from './workflow/attached.js';
import { workflowRunAttention } from './workflow/derive.js';

/**
 * Attention sources by `attentionSourceKey`, as the runtime-events socket last reported them. The
 * runtime owns these facts; this is the client's live copy, one per app session (registry).
 */
export const attentionSourcesAtom = Atom.make<Readonly<Record<string, AttentionSource>>>({}).pipe(
  Atom.keepAlive,
);

export function replaceAttentionSources(
  registry: AtomRegistry.AtomRegistry,
  sources: readonly AttentionSource[],
): void {
  registry.set(
    attentionSourcesAtom,
    Object.fromEntries(sources.map((source) => [attentionSourceKey(source.source), source])),
  );
}

export function upsertAttentionSource(
  registry: AtomRegistry.AtomRegistry,
  source: AttentionSource,
): void {
  registry.update(attentionSourcesAtom, (sourcesByKey) => ({
    ...sourcesByKey,
    [attentionSourceKey(source.source)]: source,
  }));
}

export function removeAttentionSource(
  registry: AtomRegistry.AtomRegistry,
  source: AttentionSourceIdentity,
): void {
  registry.update(attentionSourcesAtom, (sourcesByKey) => {
    const key = attentionSourceKey(source);
    if (!(key in sourcesByKey)) return sourcesByKey;
    const next = { ...sourcesByKey };
    delete next[key];
    return next;
  });
}

export function attentionSourceKey(source: AttentionSourceIdentity) {
  return `${source.kind}:${source.id}`;
}

export function attentionForPane(
  sourcesByKey: Readonly<Record<string, AttentionSource>>,
  paneId: number,
): AttentionState {
  return aggregateAttention(
    Object.values(sourcesByKey)
      .filter((source) => source.paneId === paneId)
      .map((source) => source.attention),
  );
}

export function applyAttentionToProjects(
  projects: readonly Project[],
  sourcesByKey: Readonly<Record<string, AttentionSource>>,
  attachedRuns: AttachedRuns = [],
): readonly Project[] {
  const sources = Object.values(sourcesByKey);
  // Indexed once per pass rather than scanned per surface: the same attached-run cache the bar and
  // the palette read, folded into the shape this traversal needs.
  const runBySurfaceId = new Map<number, WorkflowRunSummary>();
  for (const run of attachedRuns) {
    if (run.surfaceId !== null) runBySurfaceId.set(run.surfaceId, run);
  }
  return projects.map((project) => ({
    ...project,
    worktrees: project.worktrees.map((worktree) =>
      applyAttentionToWorktree(worktree, sources, runBySurfaceId),
    ),
  }));
}

function applyAttentionToWorktree(
  worktree: Worktree,
  sources: readonly AttentionSource[],
  runBySurfaceId: ReadonlyMap<number, WorkflowRunSummary>,
): Worktree {
  const resolved = worktree.surfaces.map((surface) =>
    applyAttentionToSurface(surface, sources, runBySurfaceId),
  );
  return {
    ...worktree,
    surfaces: resolved.map((entry) => entry.surface),
    attention: aggregateAttention(resolved.map((entry) => entry.worktreeContribution)),
  };
}

function isTerminalOnlySurface(surface: Surface): boolean {
  return (
    surface.panes.length > 0 && surface.panes.every((pane) => pane.kind === 'terminal_session')
  );
}

/**
 * A surface always shows its own full attention. What it contributes upward to the worktree can
 * be narrower: a terminal-only surface suppresses its terminal pane noise so a long-running or
 * failed command never implies an agent needs the user, but a workflow attached to that surface
 * still bubbles up because it can genuinely be waiting or failed.
 */
interface ResolvedSurfaceAttention {
  readonly surface: Surface;
  readonly worktreeContribution: AttentionState;
}

function applyAttentionToSurface(
  surface: Surface,
  sources: readonly AttentionSource[],
  runBySurfaceId: ReadonlyMap<number, WorkflowRunSummary>,
): ResolvedSurfaceAttention {
  const workflowAttention = workflowRunAttention(runBySurfaceId.get(surface.id));
  const paneAttention = aggregateAttention(
    sources.filter((source) => source.surfaceId === surface.id).map((source) => source.attention),
  );
  const attention =
    workflowAttention === null
      ? paneAttention
      : aggregateAttention([paneAttention, workflowAttention]);
  return {
    surface: { ...surface, attention },
    worktreeContribution: isTerminalOnlySurface(surface)
      ? (workflowAttention ?? 'idle')
      : attention,
  };
}

/**
 * Whether anything outside `currentSurfaceId` is waiting on the user.
 *
 * Read from the sources and attached runs rather than from the worktrees' combined attention, where
 * an agent at work hides one that waits beside it. A terminal never waits, so a terminal-only
 * surface counts only through its workflow, as it does upward in the rail.
 */
export function isWaitingElsewhere(
  projects: readonly Project[],
  sourcesByKey: Readonly<Record<string, AttentionSource>>,
  attachedRuns: AttachedRuns,
  currentSurfaceId: number | null,
): boolean {
  const waiting = new Set([
    ...Object.values(sourcesByKey)
      .filter((source) => source.attention === 'waiting')
      .map((source) => source.surfaceId),
    ...attachedRuns
      .filter((run) => workflowRunAttention(run) === 'waiting')
      .map((run) => run.surfaceId),
  ]);
  return projects.some((project) =>
    project.worktrees.some((worktree) =>
      worktree.surfaces.some(
        (surface) => surface.id !== currentSurfaceId && waiting.has(surface.id),
      ),
    ),
  );
}

export function aggregateAttention(attentions: readonly AttentionState[]): AttentionState {
  if (attentions.includes('error')) return 'error';
  if (attentions.includes('working')) return 'working';
  if (attentions.includes('waiting')) return 'waiting';
  return 'idle';
}
