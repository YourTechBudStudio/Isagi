import { Plus } from 'lucide-react';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { Button } from '../../components/Button.js';
import { Overline } from '../../components/Overline.js';
import { useEditorAvailable } from '../../lib/control-plane/queries.js';
import { ROOM_LAYOUT_HOLD_MS, surfaceTransition } from '../../lib/motion.js';
import { openPalette } from '../../lib/palette/store.js';
import { modKey } from '../../lib/platform.js';
import { useRegistry } from '../../lib/state/registry.js';
import { useWorkspace } from '../../lib/workspace/hooks.js';
import { scopeKey, type RailOrderScope } from '../../lib/workspace/rail-order.js';
import type { MissingProject, PresentProject } from '../../lib/workspace/types.js';
import { DisconnectedProjectRow } from './DisconnectedProjectRow.js';
import { ProjectGroup, ProjectHeaderBody } from './ProjectGroup.js';
import { RailDragContext, useRailDragLayer } from './rail-drag-context.js';
import { RailTouchContext, staticRailDrag, useRailTouch } from './rail-touch.js';
import { RailDragProvider } from './RailDrag.js';
import { RailOrderNotice } from './RailOrderNotice.js';
import { RailUpdateFooter } from './RailUpdateFooter.js';
import { useDesktopUpdate } from './useDesktopUpdate.js';

/** Present projects are the only ordered project list; Disconnected is not one. */
const projectsScope: RailOrderScope = { kind: 'projects' };

/**
 * The Rail — Isagi's navigation spine. Brand at the top, the add-project
 * affordance, then projects split into two sections: `Active` (present projects,
 * each an expandable worktree group) and `Disconnected` (projects the runtime
 * can't reach right now), pinned at the foot of the list. The update footer sits
 * at the very bottom — the installed version and whatever the desktop update has
 * to say (see {@link ./RailUpdateFooter}). The host shell may provide a larger
 * top inset; the whole top is the drag region in desktop builds.
 *
 * The two sections share one `LayoutGroup`, and each project carries a stable
 * `layoutId`. Because a project is mounted in exactly one section at a time, a
 * project that flips status *travels* between the sections as a single element
 * rather than disappearing from one place and reappearing in another. Each row
 * uses `layout="position"` (not full `layout`): it animates only its *position*
 * — closing the gap a departing project leaves, or making room for an arriving
 * one — and never its *size*. Animating size here would scale the whole project
 * subtree whenever anything inside it (a worktree, a surface) is added or
 * removed, dragging unrelated rows around. Internal size changes instead reflow
 * naturally, and the removed item plays its own local collapse (see
 * {@link ./ProjectGroup} and {@link ./WorktreeBlock}).
 *
 * Present projects are also the rail's outermost reorder scope, and the scope
 * container stops short of the Disconnected section — so a project dragged over
 * a disconnected row simply never finds its own scope under the pointer, and the
 * Disconnected section needs no rule of its own to stay unordered. While any
 * rail drag is in flight, `layout` is switched off on every project wrapper:
 * picking a row up collapses it, and letting Motion animate that collapse would
 * put a second author on the same movement the drag is already describing.
 */
export function Rail() {
  return (
    <RailDragProvider>
      <RailBody />
    </RailDragProvider>
  );
}

/**
 * The same rail for a touch drawer: nothing drags, rows show their actions button, and picking a
 * surface leaves the drawer while picking a worktree stays, since a surface is usually next.
 */
export function TouchRail({
  onLeave,
  headerAction,
  footer,
}: {
  readonly onLeave: () => void;
  readonly headerAction: ReactNode;
  readonly footer: ReactNode;
}) {
  const touch = useMemo(() => ({ onLeave }), [onLeave]);
  return (
    <RailTouchContext.Provider value={touch}>
      <RailDragContext.Provider value={staticRailDrag}>
        <RailBody headerAction={headerAction} footer={footer} />
      </RailDragContext.Provider>
    </RailTouchContext.Provider>
  );
}

function RailBody({
  headerAction,
  footer,
}: {
  readonly headerAction?: ReactNode;
  readonly footer?: ReactNode;
}) {
  const {
    projects,
    activeWorktreeId,
    selectedProjectId,
    selectWorktree,
    selectMissingProject,
    selectSurface,
    activeSurfaceByWorktreeId,
  } = useWorkspace();
  const editorAvailable = useEditorAvailable();
  const registry = useRegistry();
  const rail = useRailDragLayer();
  const touch = useRailTouch();
  // One switch for every project wrapper, including the disconnected ones. Two
  // rail movements suppress Motion's project-level projection:
  //
  // 1. Any rail drag (`rail.dragging`): picking a row up or reflowing siblings
  //    already owns the movement, and dropping `layoutId` too stops Motion from
  //    measuring the pre-drop baseline and replaying the reorder a second time.
  // 2. A worktree switch (`worktreeSwitching`): any mid-transition re-render
  //    (e.g. surface detail or attention updating) would otherwise cause Motion
  //    to measure shifted project rows and layer a competing FLIP transform on
  //    top of the CSS grid glide.
  //
  // Trade-off: `layoutId` is what glides a project between Active and
  // Disconnected on a status change; if a status flip lands on the exact same
  // render as a worktree switch, it snaps between sections instead of gliding.
  const worktreeSwitching = useWorktreeSwitchHold(activeWorktreeId);
  const suppressProjectLayout = rail.dragging || worktreeSwitching;
  const projectLayout = suppressProjectLayout ? false : ('position' as const);
  const projectIdentity = (projectId: number) =>
    suppressProjectLayout ? {} : { layoutId: `project-${projectId}` };

  const presentProjects = projects.filter(
    (project): project is PresentProject => project.status === 'present',
  );
  const missingProjects = projects.filter(
    (project): project is MissingProject => project.status === 'missing',
  );

  return (
    <aside
      data-rail-touch={touch ? '' : undefined}
      className={`relative isolate flex min-h-0 flex-col ${touch ? 'flex-1' : 'border-r border-line/20'}`}
    >
      {/* Keep the translucent backdrop blur on its own static layer so worktree
          expand/collapse transitions inside the scroll list never force the
          compositor to re-blur the rail on every frame. */}
      <div
        aria-hidden
        className={`pointer-events-none absolute inset-0 -z-10 bg-linear-to-b from-elevated/55 to-canvas/30 ${touch ? '' : 'backdrop-blur-md'}`}
      />
      <div
        className={
          touch
            ? 'flex h-13 flex-none items-center justify-between pr-1 pl-4'
            : 'px-4 pt-(--isagi-rail-top-inset,1rem) pb-2.5 [-webkit-app-region:drag]'
        }
      >
        <span className="font-display text-base font-bold tracking-[-0.04em]">
          isa<span className="text-blue">gi</span>
        </span>
        {headerAction}
      </div>

      <AddProjectButton
        shortcutHint={touch === null}
        onOpen={() => {
          openPalette(registry, 'add-project');
          touch?.onLeave();
        }}
      />

      <div
        ref={rail.scrollRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pt-1 pb-2.5 contain-[layout_style_paint] transform-gpu"
      >
        <LayoutGroup>
          <div className="flex-1" data-drag-scope={scopeKey(projectsScope)}>
            <Overline className="mx-2 mt-2 mb-1">Active</Overline>
            {presentProjects.map((project, index) => (
              // Three nested elements, deliberately: the outer one hosts the
              // refusal notice outside the measured source, the source itself
              // owns the spacing, and only the innermost carries the drag's
              // transform.
              //
              // The separation is `pt-4`, not `mt-4`, because the drag measures
              // this element's box to size the gap it opens. Padding is inside
              // that box; a margin would not be, and every project gap would
              // come out 16px short. `first:` cannot be used either — a refusal
              // notice can precede this element inside the wrapper, which would
              // shift the whole list by re-spacing the top project.
              <div key={project.id}>
                <RailOrderNotice scope={projectsScope} id={project.id} />
                <div
                  {...rail.sourceProps(projectsScope, project.id, () => (
                    <ProjectHeaderBody project={project} />
                  ))}
                  className={`cursor-grab ${index === 0 ? '' : 'pt-4'} ${rail.draggedClass(projectsScope, project.id)}`}
                >
                  <motion.div
                    layout={projectLayout}
                    {...projectIdentity(project.id)}
                    transition={surfaceTransition}
                  >
                    <div style={rail.reflowStyle(projectsScope, project.id)}>
                      <ProjectGroup
                        project={project}
                        editorAvailable={editorAvailable}
                        activeWorktreeId={activeWorktreeId}
                        onSelectWorktree={selectWorktree}
                        activeSurfaceByWorktreeId={activeSurfaceByWorktreeId}
                        onSelectSurface={(worktreeId, surfaceId) => {
                          selectSurface(worktreeId, surfaceId);
                          touch?.onLeave();
                        }}
                      />
                    </div>
                  </motion.div>
                </div>
              </div>
            ))}
          </div>

          {/* The section header fades on its own; the rows travel via layoutId. */}
          <AnimatePresence initial={false}>
            {missingProjects.length > 0 && (
              <motion.div
                key="disconnected-header"
                layout={!suppressProjectLayout}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={surfaceTransition}
              >
                <Overline className="mx-2 mt-5 mb-1 text-error/70">Disconnected</Overline>
              </motion.div>
            )}
          </AnimatePresence>

          {missingProjects.map((project) => (
            <motion.div
              key={project.id}
              layout={projectLayout}
              {...projectIdentity(project.id)}
              transition={surfaceTransition}
            >
              <DisconnectedProjectRow
                project={project}
                active={project.id === selectedProjectId}
                onSelect={() => {
                  selectMissingProject(project.id);
                  touch?.onLeave();
                }}
              />
            </motion.div>
          ))}
        </LayoutGroup>
      </div>

      <UpdateFooter />
      {footer}
    </aside>
  );
}

/**
 * Holds Motion's project-level layout projection off for the duration of a
 * worktree expand/collapse so CSS grid owns the vertical glide without a
 * competing FLIP measurement on mid-transition re-renders.
 */
function useWorktreeSwitchHold(activeWorktreeId: number | null): boolean {
  const previousWorktreeId = useRef(activeWorktreeId);
  const [holding, setHolding] = useState(false);
  const changed = previousWorktreeId.current !== activeWorktreeId;

  useEffect(() => {
    if (previousWorktreeId.current === activeWorktreeId) return;
    previousWorktreeId.current = activeWorktreeId;
    setHolding(true);
    const timer = setTimeout(() => setHolding(false), ROOM_LAYOUT_HOLD_MS);
    return () => clearTimeout(timer);
  }, [activeWorktreeId]);

  return holding || changed;
}

/**
 * The footer, or the space it will occupy. A desktop host that has not yet
 * answered still gets its geometry reserved: the whole point of this treatment
 * is that the rail never moves, and a footer that appears one IPC round trip
 * after mount would shove the project list up on the way in. A hosted web build
 * has no host and reserves nothing.
 */
export function UpdateFooter() {
  const update = useDesktopUpdate();
  if (update.presence === 'unsupported') return null;
  if (update.presence === 'unresolved') {
    // The same metrics as the populated footer, and nothing invented to fill
    // them: no version, no token, no skeleton.
    return (
      <div data-update-footer data-update-state="unresolved" aria-hidden>
        <div className="h-9" />
        <div className="h-0.5 w-full" />
      </div>
    );
  }
  return <RailUpdateFooter {...update} />;
}

function AddProjectButton({
  onOpen,
  shortcutHint,
}: {
  readonly onOpen: () => void;
  readonly shortcutHint: boolean;
}) {
  return (
    <div className="px-3 pt-1 pb-1.5">
      <Button
        size="sm"
        fullWidth
        icon={Plus}
        shortcut={shortcutHint ? `${modKey}N` : undefined}
        onClick={onOpen}
        className="hover:-translate-y-px in-data-rail-touch:min-h-11 in-data-rail-touch:justify-center"
      >
        Add project
      </Button>
    </div>
  );
}
