import { FileText, SquareTerminal, User, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';

import type { SpawnKindWire, SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy as copy } from '../../copy/index.js';
import { workflowTracksAgents } from '../../lib/chat/activity.js';

/** The kind chip's class, as the reviewed styles name it. */
export const spawnKindClass: Readonly<Record<SpawnKindWire, string>> = {
  subagent: 'agent',
  workflow: 'wf',
  shell: 'shell',
  artifact: 'file',
};

export const spawnKindIcon: Readonly<Record<SpawnKindWire, ReactNode>> = {
  subagent: <User size={13} strokeWidth={2} />,
  workflow: <Workflow size={13} strokeWidth={2} />,
  shell: <SquareTerminal size={13} strokeWidth={2} />,
  artifact: <FileText size={13} strokeWidth={2} />,
};

/**
 * The one-line status beside a spawn's title: its state, then what the harness said about it. A
 * workflow that reports agents shows their count; a script-only one never lists any, so it keeps
 * the harness's subtitle instead of a meaningless `0 agents`.
 */
export function spawnStatusLine(spawn: SpawnRecordWire): string {
  const status = copy.status[spawn.status];
  const detail =
    spawn.kind === 'workflow' &&
    spawn.workflow !== undefined &&
    workflowTracksAgents(spawn.workflow)
      ? copy.workflow.agents(spawn.workflow.agents.length)
      : spawn.subtitle;
  return detail === null || detail === '' ? status : `${status} · ${detail}`;
}
