import type { CSSProperties, ReactNode } from 'react';

import type {
  AgentHarness,
  ArtifactDescriptorWire,
  LiveSdkEntryWire,
  ReadGuiArtifactOutput,
} from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import type { ChatSession, ChatState } from '../../lib/chat/reducer.js';
import { ArtifactPanel } from './ArtifactPanel.js';
import { LiveSwarmSidebar } from './LiveSwarmSidebar.js';
import { ShellPanel } from './ShellPanel.js';
import type { SidebarResizeHandlers } from './sidebar-resize.js';
import { SubagentPanel } from './SubagentPanel.js';
import type { SidebarTarget } from './useGuiActivity.js';
import { WorkflowPanel } from './WorkflowPanel.js';

const copy = activityCopy.sidebar;

export interface RightSidebarProps {
  readonly target: SidebarTarget | null;
  readonly chat: ChatState;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly width: number;
  readonly resize: SidebarResizeHandlers;
  readonly onClose: () => void;
  readonly messageSpawn: (spawnId: string, text: string) => Promise<void>;
  readonly stopSpawn: (spawnId: string) => Promise<void>;
  readonly onOpenSwarmAgent: (agentId: string | null) => void;
  readonly stopSwarm: () => Promise<void>;
  readonly readAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Promise<readonly LiveSdkEntryWire[]>;
  readonly readArtifact: (artifact: ArtifactDescriptorWire) => Promise<ReadGuiArtifactOutput>;
}

/**
 * The pane's right sidebar shell: inline and resizable while the pane is wide, or a sheet over a
 * scrim when the pane is too small for a side-by-side split (the pane's `data-side-overlay` styles
 * decide which). Delegates rendering via a single flat switch across peer panel components.
 */
export function RightSidebar(props: RightSidebarProps) {
  const { target, width, resize, onClose } = props;
  return (
    <>
      <div className="side-scrim" onClick={onClose} />
      <div className="split-resizer" title={copy.resize} {...resize} />
      <aside
        className="side-panel"
        aria-label={activityCopy.sidebar.label}
        aria-hidden={target === null}
        inert={target === null}
        style={{ '--side-w': `${width}px` } as CSSProperties}
      >
        {renderSidebarPanel(props)}
      </aside>
    </>
  );
}

function renderSidebarPanel(props: RightSidebarProps): ReactNode {
  const { target } = props;
  if (target === null) return null;
  switch (target.kind) {
    case 'subagent':
      return (
        <SubagentPanel
          key={target.spawn.id}
          spawn={target.spawn}
          chat={props.chat}
          session={props.session}
          harness={props.harness}
          harnessName={props.harnessName}
          onClose={props.onClose}
          messageSpawn={props.messageSpawn}
          stopSpawn={props.stopSpawn}
        />
      );
    case 'shell':
      return (
        <ShellPanel
          key={target.spawn.id}
          spawn={target.spawn}
          harnessName={props.harnessName}
          onClose={props.onClose}
          stopSpawn={props.stopSpawn}
        />
      );
    case 'workflow':
      return (
        <WorkflowPanel
          key={target.spawn.id}
          spawn={target.spawn}
          session={props.session}
          harness={props.harness}
          harnessName={props.harnessName}
          onClose={props.onClose}
          stopSpawn={props.stopSpawn}
          readAgentTranscript={props.readAgentTranscript}
        />
      );
    case 'swarm':
      return (
        <LiveSwarmSidebar
          key="swarm"
          swarm={target.swarm}
          agentId={target.agentId}
          chat={props.chat}
          session={props.session}
          harness={props.harness}
          harnessName={props.harnessName}
          onOpenAgent={props.onOpenSwarmAgent}
          onClose={props.onClose}
          stopSwarm={props.stopSwarm}
        />
      );
    case 'artifact':
      return (
        <ArtifactPanel
          key={target.artifact.key}
          artifact={target.artifact}
          onClose={props.onClose}
          readArtifact={props.readArtifact}
        />
      );
  }
}
