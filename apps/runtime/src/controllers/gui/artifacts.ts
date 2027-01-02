import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Data, Effect } from 'effect';

import {
  guiArtifactMaxBytes,
  type ArtifactDescriptorWire,
  type ArtifactFormatWire,
  type ArtifactProbeMatchWire,
  type ArtifactSourceWire,
  type ArtifactUnreadableReason,
} from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { isLoopbackHostname } from '../../platform/http/index.js';

const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_PROBE_CONCURRENCY = 6;
const DEFAULT_READ_TIMEOUT_MS = 10_000;
const READ_CHUNK_BYTES = 65_536;

const NON_FILE_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

export type GuiArtifactErrorDetail =
  | { readonly code: 'artifact_not_found'; readonly message: string }
  | { readonly code: 'artifact_too_large'; readonly maxBytes: number; readonly message: string }
  | {
      readonly code: 'artifact_unreadable';
      readonly reason: ArtifactUnreadableReason;
      readonly message: string;
    };

export class GuiArtifactError extends Data.TaggedError('GuiArtifactError')<{
  readonly detail: GuiArtifactErrorDetail;
}> {}

function formatFromExtension(filePath: string): ArtifactFormatWire | null {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.md') return 'markdown';
  if (ext === '.html' || ext === '.htm') return 'html';
  return null;
}

function formatFromContentType(contentType: string | null): ArtifactFormatWire | null {
  if (!contentType) return null;
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType === 'text/html') return 'html';
  if (mediaType === 'text/markdown') return 'markdown';
  return null;
}

function normalizeHttpUrl(raw: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  parsed.hash = '';
  return parsed;
}

function isHttpUrlCandidate(raw: string): boolean {
  const lower = raw.toLowerCase();
  return lower.startsWith('http://') || lower.startsWith('https://');
}

function resolveLocalCandidatePath(raw: string, cwd: string, homeDir: string): string | null {
  if (raw.toLowerCase().startsWith('file://')) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'file:') return null;
      return fileURLToPath(parsed);
    } catch {
      return null;
    }
  }
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || (process.platform === 'win32' && raw.startsWith('~\\'))) {
    return join(homeDir, raw.slice(2));
  }
  if (NON_FILE_SCHEME_RE.test(raw) && !WINDOWS_DRIVE_RE.test(raw)) {
    return null;
  }
  if (isAbsolute(raw)) {
    return resolve(raw);
  }
  return resolve(cwd, raw);
}

function canonicalizePath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function formatLocalDisplayPath(
  canonicalFilePath: string,
  canonicalCwd: string,
  canonicalHome: string,
): string {
  const relCwd = relative(canonicalCwd, canonicalFilePath);
  if (relCwd.length > 0 && !relCwd.startsWith('..') && !isAbsolute(relCwd)) {
    return relCwd.replaceAll('\\', '/');
  }
  const relHome = relative(canonicalHome, canonicalFilePath);
  if (relHome.length > 0 && !relHome.startsWith('..') && !isAbsolute(relHome)) {
    return `~/${relHome.replaceAll('\\', '/')}`;
  }
  return canonicalFilePath;
}

function describeUrlArtifact(url: URL, format: ArtifactFormatWire): ArtifactDescriptorWire {
  const normalized = url.toString();
  const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
  const lastSegment = segments.at(-1);
  let name = url.host;
  if (lastSegment) {
    try {
      name = decodeURIComponent(lastSegment) || url.host;
    } catch {
      name = lastSegment;
    }
  }
  const pathAndQuery = `${url.pathname === '/' ? '' : url.pathname}${url.search}`;
  const displayPath = `${url.host}${pathAndQuery}`;
  return {
    key: normalized,
    source: 'url',
    format,
    name,
    displayPath,
    location: normalized,
  };
}

function isLocalDevHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return bare === '0.0.0.0' || isLoopbackHostname(bare);
}

interface UrlProbeMatch {
  readonly artifact: ArtifactDescriptorWire;
  readonly unconfirmed?: true;
}

async function probeUrlCandidate(
  url: URL,
  parentSignal: AbortSignal,
  timeoutMs: number,
): Promise<UrlProbeMatch | null> {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(timeoutMs)]);
  const loopbackFallback = (): UrlProbeMatch | null =>
    !parentSignal.aborted && isLocalDevHost(url)
      ? { artifact: describeUrlArtifact(url, 'html'), unconfirmed: true }
      : null;

  let response: Response;
  try {
    response = await fetch(url, { method: 'HEAD', redirect: 'follow', signal });
  } catch {
    return loopbackFallback();
  }
  await response.body?.cancel().catch(() => undefined);

  if (response.ok) {
    const contentType = response.headers.get('content-type');
    if (contentType !== null && contentType.trim().length > 0) {
      const format = formatFromContentType(contentType);
      return format ? { artifact: describeUrlArtifact(url, format) } : null;
    }
  }

  // HEAD returned non-2xx or 2xx without Content-Type: fall back to GET.
  let getResponse: Response;
  try {
    getResponse = await fetch(url, { method: 'GET', redirect: 'follow', signal });
  } catch {
    return loopbackFallback();
  }
  const ok = getResponse.ok;
  const contentType = getResponse.headers.get('content-type');
  await getResponse.body?.cancel().catch(() => undefined);
  if (!ok) return null;
  const format = formatFromContentType(contentType);
  return format ? { artifact: describeUrlArtifact(url, format) } : null;
}

function probeLocalCandidate(
  raw: string,
  cwd: string,
  homeDir: string,
  canonicalCwd: string,
  canonicalHome: string,
): ArtifactDescriptorWire | null {
  const resolved = resolveLocalCandidatePath(raw, cwd, homeDir);
  if (!resolved) return null;
  if (!formatFromExtension(resolved)) return null;

  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    return null;
  }
  if (!stats.isFile()) return null;

  const canonicalPath = canonicalizePath(resolved);
  const format = formatFromExtension(canonicalPath);
  if (!format) return null;

  return {
    key: canonicalPath,
    source: 'file',
    format,
    name: basename(canonicalPath),
    displayPath: formatLocalDisplayPath(canonicalPath, canonicalCwd, canonicalHome),
    location: canonicalPath,
  };
}

/**
 * Verifies a batch of candidate local file paths and HTTP(S) URLs against disk and network.
 * Non-qualifying, missing, or timed-out candidates are omitted without failing the batch, except
 * unreachable/timed-out loopback and `0.0.0.0` URLs, which return an `unconfirmed` HTML fallback.
 */
export function probeGuiArtifacts(input: {
  readonly cwd: string;
  readonly candidates: readonly string[];
  readonly homeDir?: string | undefined;
  readonly probeTimeoutMs?: number | undefined;
  readonly probeConcurrency?: number | undefined;
}): Effect.Effect<readonly ArtifactProbeMatchWire[]> {
  const timeoutMs = input.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const concurrency = input.probeConcurrency ?? DEFAULT_PROBE_CONCURRENCY;
  const homeDir = input.homeDir ?? homedir();
  const canonicalCwd = canonicalizePath(input.cwd);
  const canonicalHome = canonicalizePath(homeDir);

  const seen = new Set<string>();
  const uniqueCandidates: string[] = [];
  for (const candidate of input.candidates) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0 || seen.has(candidate)) continue;
    seen.add(candidate);
    uniqueCandidates.push(candidate);
  }

  return Effect.forEach(
    uniqueCandidates,
    (candidate): Effect.Effect<ArtifactProbeMatchWire | null> => {
      const trimmed = candidate.trim();
      if (isHttpUrlCandidate(trimmed)) {
        const url = normalizeHttpUrl(trimmed);
        if (!url) return Effect.succeed(null);
        return Effect.tryPromise({
          try: (signal) => probeUrlCandidate(url, signal, timeoutMs),
          catch: () => null,
        }).pipe(
          Effect.map((match) =>
            match
              ? {
                  candidate,
                  artifact: match.artifact,
                  ...(match.unconfirmed ? { unconfirmed: true } : {}),
                }
              : null,
          ),
          Effect.catch(() => Effect.succeed(null)),
        );
      }

      return Effect.sync(() => {
        const artifact = probeLocalCandidate(
          trimmed,
          input.cwd,
          homeDir,
          canonicalCwd,
          canonicalHome,
        );
        return artifact ? { candidate, artifact } : null;
      });
    },
    { concurrency },
  ).pipe(
    Effect.map((results) =>
      results.filter((entry): entry is ArtifactProbeMatchWire => entry !== null),
    ),
  );
}

function isFileNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function readLocalArtifact(
  filePath: string,
  maxBytes: number,
): Effect.Effect<
  { readonly content: string; readonly format: ArtifactFormatWire; readonly byteSize: number },
  GuiArtifactError
> {
  return Effect.gen(function* () {
    if (!isAbsolute(filePath)) {
      return yield* new GuiArtifactError({
        detail: {
          code: 'artifact_unreadable',
          reason: 'unsupported_format',
          message: `Artifact file key must be an absolute path: ${filePath}.`,
        },
      });
    }
    const format = formatFromExtension(filePath);
    if (!format) {
      return yield* new GuiArtifactError({
        detail: {
          code: 'artifact_unreadable',
          reason: 'unsupported_format',
          message: `Unsupported artifact file extension: ${filePath}.`,
        },
      });
    }

    return yield* Effect.try({
      try: () => {
        const preStats = statSync(filePath);
        if (!preStats.isFile()) {
          throw new GuiArtifactError({
            detail: {
              code: 'artifact_unreadable',
              reason: 'read_failed',
              message: `Artifact path is not a regular file: ${filePath}.`,
            },
          });
        }
        const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
        const fd = openSync(filePath, openFlags);
        try {
          const stats = fstatSync(fd);
          if (!stats.isFile()) {
            throw new GuiArtifactError({
              detail: {
                code: 'artifact_unreadable',
                reason: 'read_failed',
                message: `Artifact path is not a regular file: ${filePath}.`,
              },
            });
          }
          if (stats.size > maxBytes) {
            throw new GuiArtifactError({
              detail: {
                code: 'artifact_too_large',
                maxBytes,
                message: `Artifact exceeds the ${maxBytes}-byte limit.`,
              },
            });
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
          for (;;) {
            const bytesRead = readSync(fd, scratch, 0, scratch.length, null);
            if (bytesRead === 0) break;
            totalBytes += bytesRead;
            if (totalBytes > maxBytes) {
              throw new GuiArtifactError({
                detail: {
                  code: 'artifact_too_large',
                  maxBytes,
                  message: `Artifact exceeds the ${maxBytes}-byte limit.`,
                },
              });
            }
            chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
          }

          return {
            content: Buffer.concat(chunks, totalBytes).toString('utf8'),
            format,
            byteSize: totalBytes,
          };
        } finally {
          closeSync(fd);
        }
      },
      catch: (cause) => {
        if (cause instanceof GuiArtifactError) return cause;
        if (isFileNotFoundError(cause)) {
          return new GuiArtifactError({
            detail: {
              code: 'artifact_not_found',
              message: `Artifact file was not found: ${filePath}.`,
            },
          });
        }
        return new GuiArtifactError({
          detail: {
            code: 'artifact_unreadable',
            reason: 'read_failed',
            message: `Reading artifact file failed: ${describeOperationalCause(cause)}`,
          },
        });
      },
    });
  });
}

function isTimeoutFailure(error: unknown, combinedSignal: AbortSignal, parentSignal: AbortSignal) {
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  return combinedSignal.aborted && !parentSignal.aborted;
}

function readUrlArtifact(
  rawUrl: string,
  maxBytes: number,
  timeoutMs: number,
): Effect.Effect<
  { readonly content: string; readonly format: ArtifactFormatWire; readonly byteSize: number },
  GuiArtifactError
> {
  return Effect.gen(function* () {
    const url = normalizeHttpUrl(rawUrl);
    if (!url) {
      return yield* new GuiArtifactError({
        detail: {
          code: 'artifact_unreadable',
          reason: 'unsupported_format',
          message: `Unsupported artifact URL: ${rawUrl}.`,
        },
      });
    }

    return yield* Effect.tryPromise({
      try: async (parentSignal) => {
        const combinedSignal = AbortSignal.any([parentSignal, AbortSignal.timeout(timeoutMs)]);
        try {
          const response = await fetch(url, {
            method: 'GET',
            redirect: 'follow',
            signal: combinedSignal,
          });
          if (response.status === 404 || response.status === 410) {
            await response.body?.cancel().catch(() => undefined);
            throw new GuiArtifactError({
              detail: {
                code: 'artifact_not_found',
                message: `Artifact URL returned HTTP ${response.status}.`,
              },
            });
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new GuiArtifactError({
              detail: {
                code: 'artifact_unreadable',
                reason: 'fetch_failed',
                message: `Artifact URL returned HTTP ${response.status}.`,
              },
            });
          }

          const format = formatFromContentType(response.headers.get('content-type'));
          if (!format) {
            await response.body?.cancel().catch(() => undefined);
            throw new GuiArtifactError({
              detail: {
                code: 'artifact_unreadable',
                reason: 'unsupported_format',
                message: 'Artifact URL did not return text/html or text/markdown.',
              },
            });
          }

          const contentLengthHeader = response.headers.get('content-length');
          if (contentLengthHeader !== null) {
            const declaredLength = Number(contentLengthHeader);
            if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
              await response.body?.cancel().catch(() => undefined);
              throw new GuiArtifactError({
                detail: {
                  code: 'artifact_too_large',
                  maxBytes,
                  message: `Artifact exceeds the ${maxBytes}-byte limit.`,
                },
              });
            }
          }

          if (!response.body) {
            return { content: '', format, byteSize: 0 };
          }

          const reader = response.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              totalBytes += value.byteLength;
              if (totalBytes > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new GuiArtifactError({
                  detail: {
                    code: 'artifact_too_large',
                    maxBytes,
                    message: `Artifact exceeds the ${maxBytes}-byte limit.`,
                  },
                });
              }
              chunks.push(value);
            }
          } finally {
            reader.releaseLock();
          }

          const combined = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }

          return {
            content: new TextDecoder('utf-8').decode(combined),
            format,
            byteSize: totalBytes,
          };
        } catch (cause) {
          if (cause instanceof GuiArtifactError) throw cause;
          if (isTimeoutFailure(cause, combinedSignal, parentSignal)) {
            throw new GuiArtifactError({
              detail: {
                code: 'artifact_unreadable',
                reason: 'timeout',
                message: `Fetching artifact URL timed out after ${timeoutMs}ms.`,
              },
            });
          }
          throw new GuiArtifactError({
            detail: {
              code: 'artifact_unreadable',
              reason: 'fetch_failed',
              message: `Fetching artifact URL failed: ${describeOperationalCause(cause)}`,
            },
          });
        }
      },
      catch: (cause) =>
        cause instanceof GuiArtifactError
          ? cause
          : new GuiArtifactError({
              detail: {
                code: 'artifact_unreadable',
                reason: 'fetch_failed',
                message: `Fetching artifact URL failed: ${describeOperationalCause(cause)}`,
              },
            }),
    });
  });
}

/** Reads fresh UTF-8 content for a local artifact file or HTTP(S) URL with a strict byte cap. */
export function readGuiArtifact(input: {
  readonly key: string;
  readonly source: ArtifactSourceWire;
  readonly maxBytes?: number | undefined;
  readonly fetchTimeoutMs?: number | undefined;
}): Effect.Effect<
  { readonly content: string; readonly format: ArtifactFormatWire; readonly byteSize: number },
  GuiArtifactError
> {
  const maxBytes = input.maxBytes ?? guiArtifactMaxBytes;
  const fetchTimeoutMs = input.fetchTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  return input.source === 'file'
    ? readLocalArtifact(input.key, maxBytes)
    : readUrlArtifact(input.key, maxBytes, fetchTimeoutMs);
}
