import { isAbsolute, resolve } from 'node:path';

import { Effect, Result, Schema } from 'effect';

import {
  apiEndpoints,
  workflowLaunchOriginSchema,
  type WorkflowLaunchOrigin,
  type WorkspaceContext,
} from '@isagi/shared/contracts';
import type { RuntimeClient } from '@isagi/shared/runtime-client';

import { CliContext } from '../context.js';
import { CliFailure } from '../errors.js';
import { canonicalizeProspectivePath, canonicalOrAsStored, isSameOrInside } from '../paths.js';
import { call } from '../runtime-api.js';
import { resolveRuntimeToken } from '../target.js';
import { readJsonObject } from './json-input.js';

interface MatchedWorktree {
  readonly projectId: number;
  readonly worktreeId: number;
  readonly activeSurfaceId: number | null;
}

const matchWorktreeByCwd = Effect.fn('cli.matchWorktreeByCwd')(function* (): Effect.fn.Return<
  MatchedWorktree,
  CliFailure,
  RuntimeClient | CliContext
> {
  const io = yield* CliContext;
  const cwd = yield* Effect.try({
    try: () => canonicalizeProspectivePath(io.cwd),
    catch: () =>
      CliFailure.of(
        'origin_unresolved',
        `The current directory ${io.cwd} cannot be resolved; pass an explicit target flag.`,
        { context: { cwd: io.cwd } },
      ),
  });
  const snapshot = yield* call(apiEndpoints.workspace.get);

  let match: MatchedWorktree | undefined;
  let matchLength = -1;
  for (const project of snapshot.projects) {
    for (const worktree of project.worktrees) {
      const path = canonicalOrAsStored(worktree.path);
      if (isSameOrInside(cwd, path) && path.length > matchLength) {
        match = {
          projectId: project.id,
          worktreeId: worktree.id,
          activeSurfaceId: worktree.activeSurfaceId,
        };
        matchLength = path.length;
      }
    }
  }
  if (match === undefined) {
    return yield* Effect.fail(
      CliFailure.of(
        'origin_unresolved',
        `${cwd} is not inside any worktree Isagi knows; pass an explicit target flag.`,
        { context: { cwd } },
      ),
    );
  }
  return match;
});

/**
 * Resolves the caller's live Isagi context from `ISAGI_RUNTIME_TOKEN` when present.
 * Returns `undefined` when no process token is set or when the runtime reports `not_in_isagi_context`;
 * all other runtime or transport failures propagate directly.
 */
const resolveContextFromToken = Effect.fn('cli.resolveContextFromToken')(
  function* (): Effect.fn.Return<
    WorkspaceContext | undefined,
    CliFailure,
    RuntimeClient | CliContext
  > {
    const io = yield* CliContext;
    if (resolveRuntimeToken(io.env) === undefined) return undefined;
    return yield* call(apiEndpoints.workspace.context).pipe(
      Effect.catchIf(
        (error) => error.document.code === 'not_in_isagi_context',
        () => Effect.succeed(undefined),
      ),
    );
  },
);

/**
 * Resolves `--worktree`, else the caller's Isagi process-token context, else matches `io.cwd`
 * against the workspace snapshot.
 */
export const resolveWorktreeTarget = Effect.fn('cli.resolveWorktreeTarget')(function* (
  explicitWorktreeId: number | undefined,
): Effect.fn.Return<number, CliFailure, RuntimeClient | CliContext> {
  if (explicitWorktreeId !== undefined) return explicitWorktreeId;
  const context = yield* resolveContextFromToken();
  if (context !== undefined) return context.worktree.id;
  return (yield* matchWorktreeByCwd()).worktreeId;
});

/**
 * Resolves `--project`, else the caller's Isagi process-token context, else matches `io.cwd`
 * against the workspace snapshot.
 */
export const resolveProjectTarget = Effect.fn('cli.resolveProjectTarget')(function* (
  explicitProjectId: number | undefined,
): Effect.fn.Return<number, CliFailure, RuntimeClient | CliContext> {
  if (explicitProjectId !== undefined) return explicitProjectId;
  const context = yield* resolveContextFromToken();
  if (context !== undefined) return context.project.id;
  return (yield* matchWorktreeByCwd()).projectId;
});

/**
 * Resolves `--origin` (inline JSON or `@<path>`, defaulting omitted `surfaceId` to `null` and
 * decoding against `workflowLaunchOriginSchema` before calling the runtime), else the caller's
 * Isagi process-token context (carrying its exact surface, pane, and agent session IDs), else the
 * worktree containing `io.cwd` and its currently focused surface.
 */
export const resolveOrigin = Effect.fn('cli.resolveOrigin')(function* (
  rawOrigin: string | undefined,
): Effect.fn.Return<WorkflowLaunchOrigin, CliFailure, RuntimeClient | CliContext> {
  if (rawOrigin === undefined) {
    const context = yield* resolveContextFromToken();
    if (context !== undefined) {
      return {
        worktreeId: context.worktree.id,
        surfaceId: context.surface?.id ?? null,
        ...(context.pane ? { paneId: context.pane.id } : {}),
        ...(context.pane?.kind === 'agent_session'
          ? { agentSessionId: context.pane.content.agentSessionId }
          : {}),
      };
    }
    const match = yield* matchWorktreeByCwd();
    return { worktreeId: match.worktreeId, surfaceId: match.activeSurfaceId };
  }
  const parsed = yield* readJsonObject('--origin', rawOrigin);
  const normalized = 'surfaceId' in parsed ? parsed : { ...parsed, surfaceId: null };
  const decoded = Schema.decodeUnknownResult(workflowLaunchOriginSchema)(normalized);
  if (Result.isFailure(decoded)) {
    return yield* CliFailure.of(
      'cli_usage_invalid',
      `--origin is not a valid launch origin: ${decoded.failure.message}`,
      {
        context: { flag: '--origin' },
        recovery:
          'Pass {"worktreeId": <id>, "surfaceId": <id|null>, "paneId": <id|null>, "agentSessionId": <id|null>} or @<path>.',
      },
    );
  }
  return decoded.success;
});

/**
 * Resolves a project path passed to `projects add` or `projects relocate`.
 * Absolute paths and `~`/`~/...` pass verbatim so remote runtimes expand `~` on the runtime host;
 * bare relative paths (`.`, `./repo`, `../other`) resolve against `cwd`.
 */
export function resolveProjectPath(cwd: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || isAbsolute(trimmed)) {
    return trimmed;
  }
  return resolve(cwd, trimmed);
}
