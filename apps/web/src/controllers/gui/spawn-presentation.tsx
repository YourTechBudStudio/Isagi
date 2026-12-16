import { FileText, SquareTerminal, User, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';

import type {
  ModelCapabilityWire,
  SpawnKindWire,
  SpawnRecordWire,
  SpawnStatusWire,
} from '@isagi/shared/contracts';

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

/** The `.g-dot` modifier class for a spawn's status, using semantic attention tokens. */
export function spawnStatusDotClass(status: SpawnStatusWire): string {
  switch (status) {
    case 'running':
      return 'run';
    case 'completed':
      return 'ok';
    case 'failed':
      return 'err';
    case 'stopped':
      return '';
  }
}

/** Resolves a model id to its display name from session capabilities when available. */
export function spawnModelLabel(
  model: string | null | undefined,
  models?: readonly ModelCapabilityWire[] | undefined,
): string | null {
  const trimmed = model?.trim();
  if (!trimmed) return null;
  const matched = models?.find((candidate) => candidate.id === trimmed);
  return matched?.displayName ?? trimmed;
}

function modelAndEffortParts(
  spawn: SpawnRecordWire,
  models?: readonly ModelCapabilityWire[] | undefined,
): readonly string[] {
  const model = spawnModelLabel(spawn.model, models);
  const effort = spawn.effort?.trim() || null;
  return [model, effort].filter((part): part is string => part !== null);
}

/** Formats `model · effort` (omitting empty parts). */
export function spawnModelEffort(
  spawn: SpawnRecordWire,
  models?: readonly ModelCapabilityWire[] | undefined,
): string | null {
  const parts = modelAndEffortParts(spawn, models);
  return parts.length === 0 ? null : parts.join(' · ');
}

/**
 * Quiet inline metadata strip for a sub-agent sidebar header: `model · effort · subtitle`
 * (deduplicated, omitting empty parts). Returns `null` when none exist.
 */
export function spawnMetaLine(
  spawn: SpawnRecordWire,
  models?: readonly ModelCapabilityWire[] | undefined,
): string | null {
  const subtitle = spawn.subtitle?.trim() || null;
  const parts = [...modelAndEffortParts(spawn, models)];
  if (subtitle !== null && !parts.includes(subtitle)) parts.push(subtitle);
  return parts.length === 0 ? null : parts.join(' · ');
}

/**
 * The one-line status beside a spawn's title.
 *
 * For sub-agents, the row's color-coded status dot already carries `running` / `done`, so we show
 * `model · effort` (or `subtitle`) without repeating `running` or `done`; `failed` and `stopped`
 * (or rows with zero metadata) still include the status word.
 *
 * For workflows, shells and artifacts, the status word leads, followed by the agent count (for
 * workflows that track agents) or the harness's subtitle.
 */
export function spawnStatusLine(
  spawn: SpawnRecordWire,
  models?: readonly ModelCapabilityWire[] | undefined,
): string {
  const status = copy.status[spawn.status];
  if (spawn.kind === 'subagent') {
    const meta = spawnModelEffort(spawn, models) ?? (spawn.subtitle?.trim() || null);
    if (spawn.status === 'failed' || spawn.status === 'stopped') {
      return meta === null ? status : `${status} · ${meta}`;
    }
    return meta ?? status;
  }
  const detail =
    spawn.kind === 'workflow' &&
    spawn.workflow !== undefined &&
    workflowTracksAgents(spawn.workflow)
      ? copy.workflow.agents(spawn.workflow.agents.length)
      : spawn.subtitle;
  return detail === null || detail === '' ? status : `${status} · ${detail}`;
}
