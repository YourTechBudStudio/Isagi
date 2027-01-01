import { useAtomValue } from '@effect/atom-react';
import { AnimatePresence } from 'motion/react';

import { surfaceDetailCopy } from '../../copy/index.js';
import { queryError } from '../../lib/state/result.js';
import { formatRuntimeError, surfaceDetailAtom } from '../../lib/workspace/queries.js';
import type { Surface as WorkspaceSurface } from '../../lib/workspace/types.js';
import { workflowRunPresentation } from '../../lib/workspace/workflow/derive.js';
import { useAttachedWorkflowRun } from '../../lib/workspace/workflow/queries.js';
import { WorkspacePane } from '../../panes/index.js';
import { SurfaceFrameState } from './SurfaceFrameState.js';
import { SurfaceLayout, type SurfaceLayoutMode } from './SurfaceLayout.js';
import { WorkflowSurfaceGlow } from './WorkflowSurfaceGlow.js';

export function Surface({
  surface,
  layoutMode = 'split',
}: {
  readonly surface: WorkspaceSurface;
  readonly layoutMode?: SurfaceLayoutMode;
}) {
  const detail = useAtomValue(surfaceDetailAtom(surface.id));
  const workflowSummary = useAttachedWorkflowRun(surface.id);
  const workflowTone = workflowSummary ? workflowRunPresentation(workflowSummary).tone : null;

  if (detail._tag === 'Initial') {
    return (
      <SurfaceFrameState surface={surface} title={surface.title} body={surfaceDetailCopy.loading} />
    );
  }

  // A failure wins over data kept from an earlier read, as the old `detail.error` check did.
  if (detail._tag === 'Failure') {
    return (
      <SurfaceFrameState
        surface={surface}
        title={surface.title}
        body={surfaceDetailCopy.loadFailed(formatRuntimeError(queryError(detail)))}
        tone="error"
      />
    );
  }

  return (
    <div className="relative h-full min-h-0 min-w-0">
      <SurfaceLayout
        mode={layoutMode}
        detail={detail.value}
        renderPane={({ pane, focused, onFocus }) => (
          <WorkspacePane pane={pane} surface={detail.value} focused={focused} onFocus={onFocus} />
        )}
      />
      <AnimatePresence initial={false}>
        {workflowTone ? <WorkflowSurfaceGlow key="workflow-glow" tone={workflowTone} /> : null}
      </AnimatePresence>
    </div>
  );
}
