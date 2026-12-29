import type { AgentSessionMetadata, SurfaceDetail, SurfacePane } from '@isagi/shared/contracts';

import { EditorPaneContainer } from './editor/EditorPaneContainer.js';
import { FluidcastController } from './fluidcast/FluidcastController.js';
import { GuiController, type GuiAgentSession } from './gui/GuiController.js';
import { TerminalController } from './terminal/TerminalController.js';

export interface WorkspacePaneProps {
  readonly pane: SurfacePane;
  readonly surface: SurfaceDetail;
  readonly focused: boolean;
  readonly onFocus: () => void;
}

/**
 * Dispatches one workspace pane to its active pane module before any controller mounts.
 *
 * An editor pane never reaches PTY attach or terminal-presentation code, and an agent pane mounts
 * exactly one interface: the terminal in terminal mode, the Chat UI in gui mode, and Fluidcast (or
 * its failure) otherwise, so switching interfaces never leaves one attached behind another.
 */
export function WorkspacePane({ pane, surface, focused, onFocus }: WorkspacePaneProps) {
  if (pane.session?.kind === 'editor_context') {
    return (
      <EditorPaneContainer
        pane={pane}
        editorContext={pane.session.editorContext}
        surface={surface}
        focused={focused}
        onFocus={onFocus}
      />
    );
  }
  const agentSession = pane.session?.kind === 'agent_session' ? pane.session.agentSession : null;
  if (agentSession && isUnderFluidcast(agentSession)) {
    return (
      <FluidcastController
        pane={pane}
        surface={surface}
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
        surface={surface}
        agentSession={agentSession}
        focused={focused}
        onFocus={onFocus}
      />
    );
  }
  return <TerminalController pane={pane} surface={surface} focused={focused} onFocus={onFocus} />;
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
