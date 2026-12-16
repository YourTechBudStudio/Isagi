/**
 * Durable sidecar for an in-place Claude `resumeSessionAt` rewind point, shared by both the SDK
 * worker and the terminal driver so switching controllers preserves the rewind point.
 */
import { readFileSync, rmSync } from 'node:fs';

import { writeJsonFileAtomically } from '../drivers/sdk/shared.js';

export interface PersistedClaudeRewindPoint {
  readonly sessionId: string;
  readonly resumeSessionAt: string;
  /**
   * Native transcript leaf (last user/assistant message) UUID recorded at rewind time.
   * When either SDK or TUI appends new entries past `tailUuid`, this rewind point
   * self-invalidates and is deleted on the next read.
   */
  readonly tailUuid?: string;
}

export type RewindPointReadResult =
  | { readonly _tag: 'Ok'; readonly point: PersistedClaudeRewindPoint | undefined }
  | { readonly _tag: 'Corrupt'; readonly error: string };

export type RewindPointResolveResult =
  | { readonly _tag: 'None' }
  | { readonly _tag: 'Active'; readonly point: PersistedClaudeRewindPoint }
  | { readonly _tag: 'Superseded'; readonly clearError?: string }
  | { readonly _tag: 'Corrupt'; readonly error: string };

/**
 * Reads the persisted rewind point, distinguishing a missing file (`ENOENT` → `Ok(undefined)`)
 * from a corrupt JSON file or permission error (`Corrupt`), so callers can log and surface it.
 */
export function readClaudeRewindPointResult(
  path: string | undefined,
  sessionId: string | undefined,
): RewindPointReadResult {
  if (!path || !sessionId) return { _tag: 'Ok', point: undefined };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { _tag: 'Ok', point: undefined };
    }
    return { _tag: 'Corrupt', error: error instanceof Error ? error.message : String(error) };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { _tag: 'Corrupt', error: error instanceof Error ? error.message : String(error) };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { _tag: 'Corrupt', error: 'Rewind sidecar is not a JSON object.' };
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec['sessionId'] !== 'string' || typeof rec['resumeSessionAt'] !== 'string') {
    return { _tag: 'Corrupt', error: 'Rewind sidecar is missing required fields.' };
  }
  if (rec['tailUuid'] !== undefined && typeof rec['tailUuid'] !== 'string') {
    return { _tag: 'Corrupt', error: 'Rewind sidecar has invalid tailUuid field.' };
  }
  if (rec['sessionId'] === sessionId && rec['resumeSessionAt'].length > 0) {
    return {
      _tag: 'Ok',
      point: {
        sessionId: rec['sessionId'],
        resumeSessionAt: rec['resumeSessionAt'],
        ...(typeof rec['tailUuid'] === 'string' && rec['tailUuid'].length > 0
          ? { tailUuid: rec['tailUuid'] }
          : {}),
      },
    };
  }
  return { _tag: 'Ok', point: undefined };
}

/**
 * Checks whether a persisted rewind point is still active against `currentLeafUuid`.
 * If `point.tailUuid` was recorded and `currentLeafUuid` has moved past it, deletes the
 * superseded sidecar file and returns `{ _tag: 'Superseded' }`.
 */
export function resolveClaudeRewindPoint(
  path: string | undefined,
  sessionId: string | undefined,
  currentLeafUuid: string | undefined,
): RewindPointResolveResult {
  const read = readClaudeRewindPointResult(path, sessionId);
  if (read._tag === 'Corrupt') return read;
  const point = read.point;
  if (point === undefined) return { _tag: 'None' };
  if (
    point.tailUuid !== undefined &&
    currentLeafUuid !== undefined &&
    currentLeafUuid !== point.tailUuid
  ) {
    let clearError: string | undefined;
    try {
      clearClaudeRewindPoint(path);
    } catch (error) {
      clearError = error instanceof Error ? error.message : String(error);
    }
    return clearError !== undefined ? { _tag: 'Superseded', clearError } : { _tag: 'Superseded' };
  }
  return { _tag: 'Active', point };
}

export function readClaudeRewindPoint(
  path: string | undefined,
  sessionId: string | undefined,
): string | undefined {
  const res = readClaudeRewindPointResult(path, sessionId);
  return res._tag === 'Ok' ? res.point?.resumeSessionAt : undefined;
}

export function writeClaudeRewindPoint(
  path: string | undefined,
  point: PersistedClaudeRewindPoint,
): void {
  if (!path) return;
  writeJsonFileAtomically(path, point);
}

export function clearClaudeRewindPoint(path: string | undefined): void {
  if (!path) return;
  rmSync(path, { force: true });
}
