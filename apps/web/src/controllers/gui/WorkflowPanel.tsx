import type { AgentHarness, LiveSdkEntryWire, SpawnRecordWire } from '@isagi/shared/contracts';

import type { ChatSession } from '../../lib/chat/reducer.js';
import { entryItems } from '../../lib/chat/transcript.js';
import {
  SidebarErrorBanner,
  SidebarHeader,
  SidebarTranscript,
  SpawnHeaderSubtitle,
  SpawnStopButton,
} from './sidebar-parts.js';
import { useSpawnStopAction } from './useSpawnStopAction.js';
import { WorkflowVisualizer } from './WorkflowVisualizer.js';

export interface WorkflowPanelProps {
  readonly spawn: SpawnRecordWire;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly onClose: () => void;
  readonly stopSpawn: (spawnId: string) => Promise<void>;
  readonly readAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Promise<readonly LiveSdkEntryWire[]>;
}

/**
 * Right-sidebar panel for a dynamic workflow spawn: header with optional Stop control,
 * `WorkflowVisualizer` body, and error banner.
 */
export function WorkflowPanel({
  spawn,
  session,
  harness,
  harnessName,
  onClose,
  stopSpawn,
  readAgentTranscript,
}: WorkflowPanelProps) {
  const running = spawn.status === 'running';
  const { error, stopping, stop } = useSpawnStopAction(spawn.id, running, stopSpawn);
  const canStop = spawn.canStop && running;

  return (
    <div className="side-main" data-spawn-kind="workflow" data-status={spawn.status}>
      <SidebarHeader
        title={spawn.title}
        subtitle={<SpawnHeaderSubtitle kind="workflow" running={running} />}
        actions={canStop ? <SpawnStopButton stopping={stopping} onStop={stop} /> : null}
        onClose={onClose}
      />
      <div className="side-body">
        {spawn.workflow !== undefined ? (
          <WorkflowVisualizer
            spawn={spawn}
            workflow={spawn.workflow}
            harnessName={harnessName}
            readAgentTranscript={readAgentTranscript}
            renderTranscript={(entries, agentRunning) => (
              <SidebarTranscript
                items={entryItems(entries, agentRunning)}
                session={session}
                harness={harness}
                harnessName={harnessName}
              />
            )}
          />
        ) : null}
        <SidebarErrorBanner error={error} />
      </div>
    </div>
  );
}
