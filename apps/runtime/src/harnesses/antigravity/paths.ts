/** Every path Antigravity (`agy`) reads or writes, and the shape of its conversation IDs (program design §3.3). */
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { SessionFolder } from '../ledger.js';

/** agy's own log for one session: passed as `--log-file`, wiped by agy at every launch. */
export const agyLogPath = (folder: Pick<SessionFolder, 'directory'>) =>
  join(folder.directory, 'agy.log');

/** The Isagi-owned identity record (ADR 0007 as amended): `Streaming conversation` lines copied from `agy.log`. */
export const agyIdentityRecordPath = (folder: Pick<SessionFolder, 'directory'>) =>
  join(folder.directory, 'agy-identity.jsonl');

/** agy conversation IDs are lower-case UUIDs; anything else is never joined into a path. */
export const agyConversationIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isAgyConversationId = (value: string) => agyConversationIdPattern.test(value);

/**
 * A conversation's transcript files in agy's data directory on this host. `transcript.jsonl` trims fields over about
 * 4 KB; `transcript_full.jsonl` holds them whole. The caller checks `isAgyConversationId` first.
 */
export function agyTranscriptPaths(conversation: string, home: string = homedir()) {
  const logs = join(
    home,
    '.gemini',
    'antigravity-cli',
    'brain',
    conversation,
    '.system_generated',
    'logs',
  );
  return { transcript: join(logs, 'transcript.jsonl'), full: join(logs, 'transcript_full.jsonl') };
}
