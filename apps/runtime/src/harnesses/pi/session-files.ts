/**
 * Shared Pi session-file discovery and `/resume` listing (`program-design.md` §3.5).
 *
 * Shared by `pi/conversation.ts` and `pi/sdk/` (strictly outside `pi/sdk/` and `pi/terminal/`).
 * Honors `PI_CODING_AGENT_DIR`, matches Pi 1.10.0's `--<cwd>--` folder encoding, checks raw and
 * canonical `cwd` folders before falling back to sibling directories, and splits JSONL strictly
 * on LF (`\n`, never Node `readline`).
 */
import { realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { Data, Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';

export interface PiSessionFileMatch {
  readonly sessionId: string;
  readonly path: string;
}

export interface PiSessionFileSummary {
  readonly id: string;
  readonly path: string;
  readonly headerCwd: string | null;
  readonly name: string | null;
  readonly firstMessage: string | null;
  readonly messageCount: number;
  readonly modifiedAt: string;
}

export class PiSessionStoreError extends Data.TaggedError('PiSessionStoreError')<{
  readonly diagnostic: string;
}> {}

/** Resolves Pi's agent root directory (`PI_CODING_AGENT_DIR`, else `<HOME>/.pi/agent`). */
export function piAgentDirectory(environment?: NodeJS.ProcessEnv): string {
  const configured = environment?.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  const home = environment?.HOME?.trim() || homedir();
  return join(home, '.pi', 'agent');
}

/**
 * Resolves Pi's sessions directory. `legacyPiDirectory` preserves the existing `piDirectory` test
 * override (`<piDirectory>/agent/sessions`).
 */
export function piSessionsDirectory(
  environment?: NodeJS.ProcessEnv,
  legacyPiDirectory?: string,
): string {
  if (legacyPiDirectory) return join(legacyPiDirectory, 'agent', 'sessions');
  return join(piAgentDirectory(environment), 'sessions');
}

/**
 * Encodes a working directory using Pi 1.10.0's exact `session-manager.js` folder-name rule:
 * `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`.
 */
export function piSessionFolderName(cwd: string): string {
  const normalized = resolve(cwd)
    .replace(/^[/\\]/, '')
    .replace(/[/\\:]/g, '-');
  return `--${normalized}--`;
}

/** Returns `[rawCwd]` or `[rawCwd, canonicalCwd]` when `realpathSync(cwd)` differs. */
export function piCandidateCwds(cwd: string): readonly string[] {
  const resolved = resolve(cwd);
  try {
    const canonical = realpathSync(resolved);
    if (canonical && canonical !== resolved) {
      return [resolved, canonical];
    }
  } catch {
    // Non-existent or unreadable cwd: keep resolved raw path only.
  }
  return [resolved];
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

function isPiSessionFileName(name: string, sessionId: string): boolean {
  return name.endsWith(`_${sessionId}.jsonl`);
}

function splitLfLines(raw: string): readonly string[] {
  const lines = raw.split('\n');
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

function sessionFileMatchesId(raw: string, sessionId: string): boolean {
  for (const line of splitLfLines(raw)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as { readonly type?: unknown }).type === 'session' &&
        (parsed as { readonly id?: unknown }).id === sessionId
      ) {
        return true;
      }
    } catch {
      // Skip malformed JSONL lines defensively.
    }
  }
  return false;
}

function extractUserText(content: unknown): string | null {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const item of content) {
    if (
      item &&
      typeof item === 'object' &&
      (item as { readonly type?: unknown }).type === 'text' &&
      typeof (item as { readonly text?: unknown }).text === 'string'
    ) {
      const text = (item as { readonly text: string }).text.trim();
      if (text.length > 0) parts.push(text);
    }
  }
  if (parts.length === 0) return null;
  return parts.join('\n');
}

function toIsoTimestamp(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  return null;
}

/**
 * Parses a Pi session JSONL file into a summary using plain `\n` splitting (never `readline`).
 * Returns `null` if the file has no valid `type: 'session'` header with an `id`.
 */
export function parsePiSessionFileSummary(
  path: string,
  raw: string,
  fallbackMtimeIso: string,
): PiSessionFileSummary | null {
  let id: string | null = null;
  let headerCwd: string | null = null;
  let headerTimestamp: string | null = null;
  let name: string | null = null;
  let firstMessage: string | null = null;
  let messageCount = 0;
  let latestMessageTimestampMs = -1;
  let latestMessageIso: string | null = null;

  for (const line of splitLfLines(raw)) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(line) as unknown;
      if (!value || typeof value !== 'object') continue;
      parsed = value as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryType = parsed.type;
    if (entryType === 'session') {
      if (typeof parsed.id === 'string' && parsed.id.trim().length > 0) {
        id = parsed.id;
      }
      if (typeof parsed.cwd === 'string' && parsed.cwd.trim().length > 0) {
        headerCwd = parsed.cwd;
      }
      headerTimestamp = toIsoTimestamp(parsed.timestamp) ?? headerTimestamp;
      continue;
    }

    if (entryType === 'session_info') {
      if (typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
        name = parsed.name.trim();
      }
      continue;
    }

    if (entryType === 'message') {
      const message =
        parsed.message && typeof parsed.message === 'object'
          ? (parsed.message as Record<string, unknown>)
          : null;
      if (!message) continue;
      const role = message.role;
      if (role !== 'user' && role !== 'assistant') continue;
      messageCount += 1;
      if (role === 'user' && firstMessage === null) {
        firstMessage = extractUserText(message.content);
      }
      const tsIso = toIsoTimestamp(parsed.timestamp) ?? toIsoTimestamp(message.timestamp);
      if (tsIso !== null) {
        const ms = Date.parse(tsIso);
        if (Number.isFinite(ms) && ms >= latestMessageTimestampMs) {
          latestMessageTimestampMs = ms;
          latestMessageIso = tsIso;
        }
      }
    }
  }

  if (id === null) return null;

  const modifiedAt = latestMessageIso ?? headerTimestamp ?? fallbackMtimeIso;
  return {
    id,
    path,
    headerCwd,
    name,
    firstMessage,
    messageCount,
    modifiedAt,
  };
}

function scanDirectoryForSessionId(
  directory: string,
  sessionId: string,
  seenPaths: Set<string>,
): Effect.Effect<readonly PiSessionFileMatch[]> {
  return Effect.gen(function* () {
    const entries = yield* Effect.tryPromise({
      try: () => readdir(directory, { withFileTypes: true }),
      catch: (error) => error,
    }).pipe(Effect.catch(() => Effect.succeed([])));

    const matches: PiSessionFileMatch[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isPiSessionFileName(entry.name, sessionId)) continue;
      const fullPath = join(directory, entry.name);
      if (seenPaths.has(fullPath)) continue;
      seenPaths.add(fullPath);

      const raw = yield* Effect.tryPromise({
        try: () => readFile(fullPath, 'utf8'),
        catch: (error) => error,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (raw === null) continue;
      if (!sessionFileMatchesId(raw, sessionId)) continue;
      matches.push({ sessionId, path: fullPath });
    }
    return matches;
  });
}

/**
 * Resolves all Pi session JSONL files matching `sessionId`, checking the encoded folders for raw
 * and canonical `cwd` first, then falling back to sibling directories under `sessions/`.
 */
export function resolvePiSessionFiles(input: {
  readonly cwd?: string | null | undefined;
  readonly sessionId: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly piDirectory?: string | undefined;
}): Effect.Effect<readonly PiSessionFileMatch[]> {
  return Effect.gen(function* () {
    if (!input.sessionId) return [];
    const sessionsDir = piSessionsDirectory(input.environment, input.piDirectory);
    const seenDirs = new Set<string>();
    const seenPaths = new Set<string>();
    const matches: PiSessionFileMatch[] = [];

    if (input.cwd) {
      for (const candidateCwd of piCandidateCwds(input.cwd)) {
        const dir = join(sessionsDir, piSessionFolderName(candidateCwd));
        if (seenDirs.has(dir)) continue;
        seenDirs.add(dir);
        matches.push(...(yield* scanDirectoryForSessionId(dir, input.sessionId, seenPaths)));
      }
    }

    const siblingEntries = yield* Effect.tryPromise({
      try: () => readdir(sessionsDir, { withFileTypes: true }),
      catch: (error) => error,
    }).pipe(Effect.catch(() => Effect.succeed([])));

    for (const entry of siblingEntries) {
      if (!entry.isDirectory()) continue;
      const dir = join(sessionsDir, entry.name);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      matches.push(...(yield* scanDirectoryForSessionId(dir, input.sessionId, seenPaths)));
    }

    return matches;
  });
}

/** Resolves the first matching absolute `.jsonl` file path for `sessionId`, or `null` if absent. */
export function resolvePiSessionFile(input: {
  readonly cwd?: string | null | undefined;
  readonly sessionId: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly piDirectory?: string | undefined;
}): Effect.Effect<string | null> {
  return resolvePiSessionFiles(input).pipe(Effect.map((matches) => matches[0]?.path ?? null));
}

/**
 * Lists Pi session files in the encoded folders for raw and canonical `cwd`, capped to the newest
 * `limit` files by mtime (default `100`). Missing folders return `[]`; unreadable stores fail with
 * `PiSessionStoreError`.
 */
export function listPiSessionFiles(input: {
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly piDirectory?: string | undefined;
  readonly limit?: number | undefined;
}): Effect.Effect<readonly PiSessionFileSummary[], PiSessionStoreError> {
  const limit = input.limit ?? 100;
  return Effect.gen(function* () {
    const sessionsDir = piSessionsDirectory(input.environment, input.piDirectory);
    const seenDirs = new Set<string>();
    const seenFiles = new Set<string>();
    const candidates: Array<{ readonly path: string; readonly mtimeMs: number }> = [];

    for (const candidateCwd of piCandidateCwds(input.cwd)) {
      const dir = join(sessionsDir, piSessionFolderName(candidateCwd));
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);

      const entries = yield* Effect.tryPromise({
        try: () => readdir(dir, { withFileTypes: true }),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          isMissingError(error)
            ? Effect.succeed([] as const)
            : Effect.fail(
                new PiSessionStoreError({
                  diagnostic: `Failed to read Pi sessions directory: ${describeOperationalCause(error)}`,
                }),
              ),
        ),
      );

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const fullPath = join(dir, entry.name);
        if (seenFiles.has(fullPath)) continue;
        seenFiles.add(fullPath);

        const fileStat = yield* Effect.tryPromise({
          try: () => stat(fullPath),
          catch: (error) => error,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (fileStat === null) continue;
        candidates.push({ path: fullPath, mtimeMs: fileStat.mtimeMs });
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bounded = candidates.slice(0, limit);

    const summaries: PiSessionFileSummary[] = [];
    for (const item of bounded) {
      const raw = yield* Effect.tryPromise({
        try: () => readFile(item.path, 'utf8'),
        catch: (error) => error,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (raw === null) continue;
      const summary = parsePiSessionFileSummary(
        item.path,
        raw,
        new Date(item.mtimeMs).toISOString(),
      );
      if (summary !== null) summaries.push(summary);
    }

    summaries.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
    return summaries;
  });
}

/** Reads and parses a single Pi session file into a `PiSessionFileSummary`, or `null` if unreadable. */
export function readPiSessionFileSummary(path: string): Effect.Effect<PiSessionFileSummary | null> {
  return Effect.gen(function* () {
    const fileStat = yield* Effect.tryPromise({
      try: () => stat(path),
      catch: (error) => error,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (fileStat === null) return null;

    const raw = yield* Effect.tryPromise({
      try: () => readFile(path, 'utf8'),
      catch: (error) => error,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (raw === null) return null;

    return parsePiSessionFileSummary(path, raw, new Date(fileStat.mtimeMs).toISOString());
  });
}
