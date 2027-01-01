import { Plus } from 'lucide-react';

import { Button } from '../../components/Button.js';
import { EmptyState } from '../../components/EmptyState.js';
import { canvasCopy } from '../../copy/index.js';
import { openPalette } from '../../lib/palette/store.js';
import { modKey } from '../../lib/platform.js';
import { useRegistry } from '../../lib/state/registry.js';
import { useWorkspace } from '../../lib/workspace/hooks.js';
import type { Worktree } from '../../lib/workspace/types.js';
import { MissingProjectState } from './MissingProjectState.js';
import { Surface } from './Surface.js';
import type { SurfaceLayoutMode } from './SurfaceLayout.js';

/**
 * The canvas — the hero. Renders the active worktree's active surface, or a calm
 * empty state when there's nothing to show. Navigation lives in the rail, so
 * the canvas carries no tab chrome.
 */
export function Canvas({
  layoutMode = 'split',
  shortcutHints = true,
}: {
  readonly layoutMode?: SurfaceLayoutMode;
  /** Off where there is no keyboard to press them on. */
  readonly shortcutHints?: boolean;
}) {
  const { activeWorktree, activeMissingProject, activeSurface } = useWorkspace();
  if (activeMissingProject) {
    // Keyed on the project, because everything the recovery surface holds is
    // about *that* project: an armed removal confirmation, a settled recheck
    // verdict, a failed check. Selecting a different missing project re-renders
    // this component rather than unmounting it, so without the key one
    // project's answer would sit under another project's actions.
    return <MissingProjectState key={activeMissingProject.id} project={activeMissingProject} />;
  }

  if (!activeWorktree) {
    return <FreshEmptyState shortcutHints={shortcutHints} />;
  }

  if (!activeSurface) {
    return <NoSurfaceState worktree={activeWorktree} />;
  }

  return <Surface key={activeSurface.id} surface={activeSurface} layoutMode={layoutMode} />;
}

function FreshEmptyState({ shortcutHints }: { readonly shortcutHints: boolean }) {
  const registry = useRegistry();

  return (
    <EmptyState
      title={canvasCopy.freshEmpty.title}
      body={canvasCopy.freshEmpty.body}
      actions={
        <Button
          icon={Plus}
          shortcut={shortcutHints ? `${modKey}N` : undefined}
          onClick={() => openPalette(registry, 'add-project')}
        >
          Add project
        </Button>
      }
      aside={canvasCopy.freshEmpty.aside}
    />
  );
}

function NoSurfaceState({ worktree }: { worktree: Worktree }) {
  return (
    <EmptyState
      title={canvasCopy.noSurface.title}
      body={canvasCopy.noSurface.body(worktree)}
      aside={canvasCopy.noSurface.aside}
    />
  );
}
