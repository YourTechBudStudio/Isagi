import type { ActivatePaneInput } from '../workspace/activation.js';
import type { WorkspaceData } from '../workspace/model.js';

/**
 * The pane that already shows an artifact in its own surface, so clicking the artifact goes there instead of opening it
 * again. With several, the newest session wins: every client then picks the same one.
 */
export function promotedArtifactPane(
  workspace: WorkspaceData | undefined,
  worktreeId: number,
  artifactKey: string,
): ActivatePaneInput | null {
  let newest: (ActivatePaneInput & { readonly browserSessionId: number }) | null = null;
  for (const project of workspace?.projects ?? []) {
    const worktree = project.worktrees.find((candidate) => candidate.id === worktreeId);
    for (const surface of worktree?.surfaces ?? []) {
      for (const pane of surface.panes) {
        if (pane.kind !== 'browser_session' || pane.originArtifactKey !== artifactKey) continue;
        if (newest !== null && newest.browserSessionId > pane.browserSessionId) continue;
        newest = {
          worktreeId,
          surfaceId: surface.id,
          paneId: pane.id,
          browserSessionId: pane.browserSessionId,
        };
      }
    }
  }
  return newest === null
    ? null
    : { worktreeId, surfaceId: newest.surfaceId, paneId: newest.paneId };
}
