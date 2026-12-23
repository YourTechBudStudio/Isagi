/** Every path Antigravity (`agy`) reads or writes, and the shape of its conversation IDs (program design §3.3). */
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { SessionFolder } from '../ledger.js';

/** agy's own log for one session: passed as `--log-file`, wiped by agy at every launch. */
export const agyLogPath = (folder: Pick<SessionFolder, 'directory'>) =>
  join(folder.directory, 'agy.log');

/** The Isagi-owned identity record (ADR 0007): `Streaming conversation` lines copied from `agy.log`. */
export const agyIdentityRecordPath = (folder: Pick<SessionFolder, 'directory'>) =>
  join(folder.directory, 'agy-identity.jsonl');

/** agy conversation IDs are lower-case UUIDs; anything else is never joined into a path. */
export const agyConversationIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isAgyConversationId = (value: string) => agyConversationIdPattern.test(value);

/**
 * A conversation's agy-generated folders in agy's data directory on this host: its subagent records, its inbox of
 * agent messages (`<messageId>.json` plus `read.json`) and its step logs. agy writes these for the TUI and for
 * `agy acp` alike; Isagi only reads them. The caller checks `isAgyConversationId` first.
 */
export function agyBrainPaths(conversation: string, home: string = homedir()) {
  const generated = join(
    home,
    '.gemini',
    'antigravity-cli',
    'brain',
    conversation,
    '.system_generated',
  );
  const messages = join(generated, 'messages');
  const swarm = join(generated, 'swarm');
  return {
    subagents: join(generated, 'subagents'),
    messages,
    undelivered: join(messages, 'undelivered'),
    readMarkers: join(messages, 'read.json'),
    logs: join(generated, 'logs'),
    swarm,
    swarmMembers: join(swarm, 'members.json'),
    swarmBoard: join(swarm, 'board.jsonl'),
    swarmPlan: join(swarm, 'plan.json'),
  };
}

/**
 * A conversation's transcript files in agy's data directory on this host. `transcript.jsonl` trims fields over about
 * 4 KB; `transcript_full.jsonl` holds them whole. The caller checks `isAgyConversationId` first.
 */
export function agyTranscriptPaths(conversation: string, home: string = homedir()) {
  const { logs } = agyBrainPaths(conversation, home);
  return { transcript: join(logs, 'transcript.jsonl'), full: join(logs, 'transcript_full.jsonl') };
}

/** Root `.gemini` directory for Antigravity data on this host. */
export function agyGeminiRoot(environment: NodeJS.ProcessEnv): string {
  const home = environment.HOME?.trim() || homedir();
  return join(home, '.gemini');
}

/** SQLite summary index written by Antigravity. */
export function agySummariesDbPath(geminiRoot: string): string {
  return join(geminiRoot, 'antigravity', 'conversation_summaries.db');
}

/** CLI and IDE presence lock paths for a valid Antigravity conversation UUID (empty if invalid). */
export function agyPresenceLockPaths(geminiRoot: string, conversation: string): readonly string[] {
  if (!isAgyConversationId(conversation)) return [];
  return [
    join(geminiRoot, 'antigravity-cli', 'presence', `${conversation}.lock`),
    join(geminiRoot, 'antigravity', 'presence', `${conversation}.lock`),
  ];
}
