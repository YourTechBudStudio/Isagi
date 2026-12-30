import type { AgentHarness, SurfaceDetail, WorkflowLaunchOrigin } from '@isagi/shared/contracts';

import type { Project, Worktree } from '../workspace/types.js';
import type { PaletteContext } from './types.js';

function findWorktreeProject(
  projects: readonly Project[],
  worktree: Worktree | null,
): Project | null {
  if (!worktree) {
    return null;
  }
  return projects.find((project) => project.worktrees.some((s) => s.id === worktree.id)) ?? null;
}

export function buildPaletteContext(
  projects: readonly Project[],
  activeWorktreeId: number | null,
  options: {
    readonly registry: PaletteContext['registry'];
    readonly app: PaletteContext['app'];
    readonly launchableHarnesses: readonly AgentHarness[];
    readonly editorAvailable: boolean;
    readonly focusedBrowserPane: PaletteContext['focusedBrowserPane'];
    readonly activeSurfaceByWorktreeId?: Readonly<Record<number, number>>;
    readonly activePaneBySurfaceId?: Readonly<Record<number, number>>;
    readonly workflowDescriptors?: PaletteContext['workflowDescriptors'];
    readonly activeSurfaceWorkflowSummary?: PaletteContext['activeSurfaceWorkflowSummary'];
    readonly workflowFailure?: PaletteContext['workflowFailure'];
    readonly configuredCommands?: PaletteContext['configuredCommands'];
    readonly configuredCommandsFailure?: PaletteContext['configuredCommandsFailure'];
  },
): PaletteContext {
  const activeWorktree =
    projects
      .flatMap((project) => project.worktrees)
      .find((worktree) => worktree.id === activeWorktreeId) ?? null;
  const storedActiveSurfaceId = activeWorktree
    ? options.activeSurfaceByWorktreeId?.[activeWorktree.id]
    : null;
  const storedActiveSurface =
    activeWorktree?.surfaces.find((surface) => surface.id === storedActiveSurfaceId) ?? null;
  const runtimeActiveSurface =
    activeWorktree?.surfaces.find((surface) => surface.id === activeWorktree.activeSurfaceId) ??
    null;
  const activeSurface = storedActiveSurface ?? runtimeActiveSurface;

  return {
    registry: options.registry,
    app: options.app,
    projects,
    activeWorktree,
    activeProject: findWorktreeProject(projects, activeWorktree),
    activeSurface,
    activePaneId: activeSurface
      ? (options.activePaneBySurfaceId?.[activeSurface.id] ?? null)
      : null,
    launchableHarnesses: options.launchableHarnesses,
    editorAvailable: options.editorAvailable,
    focusedBrowserPane:
      activeSurface && options.focusedBrowserPane?.surfaceId === activeSurface.id
        ? options.focusedBrowserPane
        : null,
    workflowDescriptors: options.workflowDescriptors,
    activeSurfaceWorkflowSummary: options.activeSurfaceWorkflowSummary,
    workflowFailure: options.workflowFailure,
    configuredCommands: options.configuredCommands,
    configuredCommandsFailure: options.configuredCommandsFailure,
  };
}

export function workflowOriginFromSurfaceDetail(input: {
  readonly worktreeId: number;
  readonly surfaceId: number;
  readonly activePaneId: number | null;
  readonly detail: SurfaceDetail;
}): WorkflowLaunchOrigin {
  const paneId = input.activePaneId ?? input.detail.activePaneId;
  const pane =
    paneId === null
      ? null
      : (input.detail.panes.find((candidate) => candidate.id === paneId) ?? null);
  const agentSessionId =
    pane?.session?.kind === 'agent_session' ? pane.session.agentSession.id : null;

  return {
    worktreeId: input.worktreeId,
    surfaceId: input.surfaceId,
    paneId,
    agentSessionId,
  };
}
