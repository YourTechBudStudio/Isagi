import type {
  SwarmMemberWire,
  SwarmMessageWire,
  SwarmStatusWire,
  SwarmWire,
} from '@isagi/shared/contracts';

import { swarmCopy as copy } from '../../copy/index.js';

export type SwarmStatus = SwarmStatusWire;
/** Identified by its conversation id, never by name or by the call that added it. */
export type SwarmAgent = SwarmMemberWire;
export type SwarmMessage = SwarmMessageWire;
/** What the swarm components draw of the session's swarm. */
export type SwarmView = Pick<SwarmWire, 'title' | 'status' | 'span' | 'members' | 'messages'>;

export interface SwarmCounts {
  readonly agents: number;
  readonly working: number;
  readonly waiting: number;
  readonly removed: number;
}

/** Counts of real agents. `agents` leaves out removed ones as well as helpers. */
export function swarmCounts(members: readonly SwarmAgent[]): SwarmCounts {
  const counts = { working: 0, waiting: 0, removed: 0 };
  for (const member of members) if (member.role === 'agent') counts[member.state]++;
  return { ...counts, agents: counts.working + counts.waiting };
}

/** Roster order, with removed agents last. */
export function listedAgents(members: readonly SwarmAgent[]): readonly SwarmAgent[] {
  return [
    ...members.filter((member) => member.state !== 'removed'),
    ...members.filter((member) => member.state === 'removed'),
  ];
}

/**
 * Above this many agents, counted as `swarmCounts` does, the chat row folds everyone who is not
 * working into one line.
 */
export const rowAgentLimit = 8;

export interface RowAgents {
  readonly shown: readonly SwarmAgent[];
  readonly folded: readonly SwarmAgent[];
}

/** Which agents the chat row lists, and which it folds behind "N more waiting". */
export function rowAgents(members: readonly SwarmAgent[]): RowAgents {
  const listed = listedAgents(members);
  if (swarmCounts(members).agents <= rowAgentLimit) return { shown: listed, folded: [] };
  return {
    shown: listed.filter((member) => member.state === 'working'),
    folded: listed.filter((member) => member.state !== 'working'),
  };
}

/** Names an `@mention` can refer to: every agent, and the coordinator. */
export function mentionNames(members: readonly SwarmAgent[]): readonly string[] {
  return ['coordinator', ...members.map((member) => member.name)];
}

/** A message as one plain line for the chat row; CSS cuts it to the row's width. */
export function messagePreview(text: string): string {
  return text
    .slice(0, 600)
    .replace(/^\s*(?:```|~~~).*$/gm, ' ')
    .replace(/^\s*(?:[-*+]|\d+\.|#{1,6}|>)\s+/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whether a message is long enough to start cut, with a "show all" beneath it. */
export function isLongMessage(text: string): boolean {
  return text.length > 330 || text.split('\n').length > 9;
}

/** The `.g-dot` modifier for a swarm's status. Only a live swarm breathes. */
export const swarmDotClass: Readonly<Record<SwarmStatus, string>> = {
  live: 'g-dot run',
  idle: 'g-dot idle',
  finished: 'g-dot ok',
  stopped: 'g-dot idle',
};

export const swarmTitle = (swarm: SwarmView) => swarm.title?.trim() || copy.untitled;

/** `5 agents · 3 working · 2 waiting`; helpers are not counted. */
export function swarmSummary(swarm: SwarmView): string {
  const counts = swarmCounts(swarm.members);
  return [copy.agentCount(counts.agents), copy.summary(counts)]
    .filter((part) => part !== '')
    .join(' · ');
}
