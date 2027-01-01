import { useAtomValue } from '@effect/atom-react';
import { useMemo } from 'react';

import type { SurfacePane } from '@isagi/shared/contracts';

import { IconStack } from '../../../components/IconStack.js';
import { BottomSheet } from '../../../components/phone/index.js';
import { useRegistry } from '../../../lib/state/registry.js';
import { activatePane } from '../../../lib/workspace/activation.js';
import { attentionForPane, attentionSourcesAtom } from '../../../lib/workspace/attention.js';
import { computeLayoutGeometry } from '../../../lib/workspace/surface-geometry.js';
import { paneToolIconId } from '../../../lib/workspace/surface-presentation.js';
import type { AttentionState } from '../../../lib/workspace/types.js';
import type { ActivePanes } from './active-panes.js';
import { paneMapNote } from './pane-kind.js';

/**
 * The surface's panes as the desktop lays them out, and as a list to pick from. The picture says
 * where a pane is; the list says what it is and how it is doing.
 */
export function PaneMapSheet({
  open,
  onClose,
  panes,
  projectName,
  branch,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly panes: ActivePanes;
  readonly projectName: string | null;
  readonly branch: string | null;
}) {
  const registry = useRegistry();
  const sources = useAtomValue(attentionSourcesAtom);
  const { detail } = panes;
  const geometry = useMemo(() => computeLayoutGeometry(detail.layout), [detail.layout]);
  const pick = (pane: SurfacePane) => {
    activatePane(registry, {
      worktreeId: detail.worktreeId,
      surfaceId: detail.id,
      paneId: pane.id,
    });
    onClose();
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={detail.title}
      aside={
        <>
          {projectName}
          {projectName && branch ? ' / ' : null}
          {branch ? <span className="text-green">{branch}</span> : null}
        </>
      }
    >
      {panes.panes.length > 1 ? (
        <div aria-hidden className="relative mx-3.5 mt-3 h-30 landscape:h-20">
          {panes.panes.map((pane) => {
            const rect = geometry.paneRects.get(pane.id);
            if (!rect) return null;
            return (
              <button
                key={pane.id}
                type="button"
                tabIndex={-1}
                onClick={() => pick(pane)}
                style={{
                  left: `${rect.x * 100}%`,
                  top: `${rect.y * 100}%`,
                  width: `${rect.w * 100}%`,
                  height: `${rect.h * 100}%`,
                }}
                className="absolute p-0.75"
              >
                <span
                  className={`grid size-full place-items-center rounded-sm border ${
                    pane.id === panes.active.id
                      ? 'border-blue/55 bg-blue/16'
                      : 'border-line/18 bg-canvas/70'
                  }`}
                >
                  <PaneTile pane={pane} attention={attentionForPane(sources, pane.id)} />
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      <ul className="flex flex-col p-2">
        {panes.panes.map((pane) => {
          const attention = attentionForPane(sources, pane.id);
          const current = pane.id === panes.active.id;
          return (
            <li key={pane.id}>
              <button
                type="button"
                aria-current={current ? 'true' : undefined}
                onClick={() => pick(pane)}
                className={`flex min-h-12 w-full items-center gap-3 rounded-sm px-2.5 text-left ${
                  current ? 'bg-tint/8' : 'active:bg-tint/6'
                }`}
              >
                <PaneTile pane={pane} attention={attention} />
                <span className="min-w-0 flex-1 truncate text-[14.5px] text-fg">{pane.title}</span>
                <span className="flex-none text-[12.5px] text-fg-subtle">
                  {paneMapNote(pane, attention)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </BottomSheet>
  );
}

function PaneTile({
  pane,
  attention,
}: {
  readonly pane: SurfacePane;
  readonly attention: AttentionState;
}) {
  const tool = paneToolIconId(pane.session);
  return (
    <IconStack
      size="tile"
      items={tool ? [{ id: pane.id, tool }] : []}
      attention={attention}
      showAttentionBadge
      animated={false}
    />
  );
}
