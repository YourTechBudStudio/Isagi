import { useAtomValue } from '@effect/atom-react';
import { AnimatePresence } from 'motion/react';

import type { AgentSessionMetadata } from '@isagi/shared/contracts';

import { FluidcastController } from '../../controllers/FluidcastController.js';
import { GuiController, type GuiAgentSession } from '../../controllers/GuiController.js';
import { TerminalController } from '../../controllers/TerminalController.js';
import { surfaceDetailCopy } from '../../copy/index.js';
import { queryError } from '../../lib/state/result.js';
import { formatRuntimeError, surfaceDetailAtom } from '../../lib/workspace/queries.js';
import type { Surface as WorkspaceSurface } from '../../lib/workspace/types.js';
import { workflowRunPresentation } from '../../lib/workspace/workflow/derive.js';
import { useAttachedWorkflowRun } from '../../lib/workspace/workflow/queries.js';
import { EditorPaneContainer } from './EditorPaneContainer.js';
import { SurfaceFrameState } from './SurfaceFrameState.js';
import { SurfaceLayout } from './SurfaceLayout.js';
import { WorkflowSurfaceGlow } from './WorkflowSurfaceGlow.js';

export function Surface({ surface }: { surface: WorkspaceSurface }) {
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
        detail={detail.value}
        // The kind dispatch happens here, before any controller, so an editor
        // pane never reaches PTY attach or terminal-presentation code at all, and
        // an agent pane mounts exactly one interface: the terminal only in
        // terminal mode, the Chat UI only in gui mode, and Fluidcast (or its
        // failure) otherwise, so nothing auto-attaches behind another.
        renderPane={({ pane, focused, onFocus }) => {
          if (pane.session?.kind === 'editor_context') {
            return (
              <EditorPaneContainer
                pane={pane}
                editorContext={pane.session.editorContext}
                surface={detail.value}
                focused={focused}
                onFocus={onFocus}
              />
            );
          }
          const agentSession =
            pane.session?.kind === 'agent_session' ? pane.session.agentSession : null;
          if (agentSession && isUnderFluidcast(agentSession)) {
            return (
              <FluidcastController
                pane={pane}
                surface={detail.value}
                agentSession={agentSession}
                focused={focused}
                onFocus={onFocus}
              />
            );
          }
          if (agentSession && isGuiMode(agentSession)) {
            return (
              <GuiController
                pane={pane}
                surface={detail.value}
                agentSession={agentSession}
                focused={focused}
                onFocus={onFocus}
              />
            );
          }
          return (
            <TerminalController
              pane={pane}
              surface={detail.value}
              focused={focused}
              onFocus={onFocus}
            />
          );
        }}
      />
      <AnimatePresence initial={false}>
        {workflowTone ? <WorkflowSurfaceGlow key="workflow-glow" tone={workflowTone} /> : null}
      </AnimatePresence>
    </div>
  );
}

function isUnderFluidcast(
  agentSession: AgentSessionMetadata,
): agentSession is Parameters<typeof FluidcastController>[0]['agentSession'] {
  const { mode } = agentSession.interaction;
  return mode === 'fluidcast' || mode === 'fluidcast_failed';
}

function isGuiMode(agentSession: AgentSessionMetadata): agentSession is GuiAgentSession {
  return agentSession.interaction.mode === 'gui';
}
