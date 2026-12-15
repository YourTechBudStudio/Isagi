import { Code, Maximize2, SquareChevronRight } from 'lucide-react';

import { Tooltip } from '../../components/Tooltip.js';
import { worktreeActionsCopy } from '../../copy/index.js';
import { useEditorAvailable } from '../../lib/control-plane/queries.js';
import type { IconType } from '../../lib/icon.js';
import {
  useCommandDispatcher,
  useDispatchedCommandErrorHandler,
} from '../../lib/palette/dispatcher.js';
import { useRegistry } from '../../lib/state/registry.js';
import { useWorkspace } from '../../lib/workspace/hooks.js';
import { branchLabel } from '../../lib/workspace/selectors.js';
import { openDrawer, setZen } from '../../lib/workspace/store.js';

/**
 * The slim workspace top bar — sits above the canvas (never overlapping panes) with the active
 * `project / branch / surface` breadcrumb on the left and the real worktree actions on the right.
 *
 * `Open editor` dispatches the palette command with an explicit worktree, and is hidden when the
 * runtime says the editor is unavailable. Hiding is only a UI gate so we don't offer a button that
 * cannot work; the runtime's `requireAvailable` refusal remains the authoritative backstop.
 */
export function ActionBar() {
  const { projects, selectedProjectId, activeWorktree, activeSurface } = useWorkspace();
  const registry = useRegistry();
  const dispatchCommand = useCommandDispatcher();
  const onDispatchError = useDispatchedCommandErrorHandler();
  const editorAvailable = useEditorAvailable();

  if (!activeWorktree) {
    return null;
  }

  const activeProject = projects.find(
    (project) => project.status === 'present' && project.id === selectedProjectId,
  );
  const branch = activeProject ? branchLabel(activeWorktree, activeProject.kind) : null;

  return (
    <ActionBarView
      projectName={activeProject?.name ?? null}
      branch={branch}
      surfaceTitle={activeSurface?.title ?? null}
      editorAvailable={editorAvailable}
      onOpenEditor={() => {
        void dispatchCommand('open-editor', { worktreeId: String(activeWorktree.id) }).catch(
          onDispatchError,
        );
      }}
      onOpenCommands={() => openDrawer(registry)}
      onEnterZen={() => setZen(registry, true)}
    />
  );
}

export function ActionBarView({
  projectName,
  branch,
  surfaceTitle,
  editorAvailable,
  onOpenEditor,
  onOpenCommands,
  onEnterZen,
}: {
  readonly projectName: string | null;
  readonly branch: string | null;
  readonly surfaceTitle: string | null;
  readonly editorAvailable: boolean;
  readonly onOpenEditor: () => void;
  readonly onOpenCommands: () => void;
  readonly onEnterZen: () => void;
}) {
  return (
    <header className="flex h-9 flex-none items-center justify-between gap-3 border-b border-line/15 bg-canvas/35 px-3 [-webkit-app-region:drag]">
      <div className="flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-fg-subtle">
        {projectName ? <span className="truncate text-fg-muted">{projectName}</span> : null}
        {branch ? (
          <>
            {projectName ? (
              <span aria-hidden className="text-fg-subtle/60">
                /
              </span>
            ) : null}
            <span className="truncate text-green">{branch}</span>
          </>
        ) : null}
        {surfaceTitle ? (
          <>
            {projectName || branch ? (
              <span aria-hidden className="text-fg-subtle/60">
                /
              </span>
            ) : null}
            <span className="truncate text-fg">{surfaceTitle}</span>
          </>
        ) : null}
      </div>

      <div className="flex flex-none items-center gap-0.5 [-webkit-app-region:no-drag]">
        {editorAvailable ? (
          <TopBarButton label={worktreeActionsCopy.openEditor} icon={Code} onClick={onOpenEditor} />
        ) : null}
        <TopBarButton label="Open commands" icon={SquareChevronRight} onClick={onOpenCommands} />
        <span aria-hidden className="mx-1 h-3.5 w-px bg-line/25" />
        <TopBarButton label="Focus mode" icon={Maximize2} iconSize={14} onClick={onEnterZen} />
      </div>
    </header>
  );
}

function TopBarButton({
  label,
  icon: Icon,
  iconSize = 15,
  onClick,
}: {
  readonly label: string;
  readonly icon: IconType;
  readonly iconSize?: number;
  readonly onClick: () => void;
}) {
  return (
    <Tooltip label={label} side="bottom">
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        className="grid size-7 place-items-center rounded-sm text-fg-muted transition-colors duration-micro ease-expo hover:bg-tint/8 hover:text-fg"
      >
        <Icon size={iconSize} />
      </button>
    </Tooltip>
  );
}
