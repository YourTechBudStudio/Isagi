import { Data, Effect } from 'effect';

import type { AgentHarness, ResumableGuiSessionWire } from '@isagi/shared/contracts';

import type { LaunchablePlan, NativeRef, SdkDriver } from './contract.js';
import {
  ResumableSessionsUnavailableError,
  type ResumableSessionsUnavailable,
} from './drivers/sdk/index.js';
import { nativeRef, nativeValue } from './native-ref.js';

export class ResumableTargetError extends Data.TaggedError('ResumableTargetError')<{
  readonly reason: 'not_found' | 'in_use';
  readonly message: string;
}> {}

const unsupportedResumeError = (harness: AgentHarness) =>
  new ResumableSessionsUnavailableError({
    reason: 'unsupported',
    diagnostic: `Harness ${harness} does not support resuming sessions in GUI mode.`,
  });

function encodeResumeToken(harness: AgentHarness, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, h: harness, id }), 'utf8').toString('base64url');
}

function decodeResumeToken(harness: AgentHarness, token: string): string | null {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as {
      v?: unknown;
      h?: unknown;
      id?: unknown;
    };
    if (
      parsed.v === 1 &&
      parsed.h === harness &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0
    ) {
      return parsed.id;
    }
    return null;
  } catch {
    return null;
  }
}

export function listResumableSessionsWithDriver(
  sdk: SdkDriver | undefined,
  input: {
    readonly harness: AgentHarness;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly inUse: readonly NativeRef[];
  },
): Effect.Effect<readonly ResumableGuiSessionWire[], ResumableSessionsUnavailable> {
  return Effect.gen(function* () {
    if (sdk?.listResumableSessions === undefined) {
      return yield* unsupportedResumeError(input.harness);
    }
    const candidates = yield* sdk.listResumableSessions({
      cwd: input.cwd,
      environment: input.environment,
    });
    const inUseIds = new Set(input.inUse.map(nativeValue));
    return candidates
      .filter((item) => !item.activeExternally && !inUseIds.has(item.id))
      .map(({ id, activeExternally: _, ...rest }): ResumableGuiSessionWire => ({
        ...rest,
        token: encodeResumeToken(input.harness, id),
      }));
  });
}

export function prepareResumeWithDriver(
  sdk: SdkDriver | undefined,
  input: {
    readonly harness: AgentHarness;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly token: string;
    readonly inUse: readonly NativeRef[];
  },
): Effect.Effect<LaunchablePlan, ResumableSessionsUnavailable | ResumableTargetError> {
  return Effect.gen(function* () {
    if (sdk?.listResumableSessions === undefined) {
      return yield* unsupportedResumeError(input.harness);
    }
    const targetId = decodeResumeToken(input.harness, input.token);
    if (targetId === null) {
      return yield* new ResumableTargetError({
        reason: 'not_found',
        message: 'The requested session token is invalid for this harness.',
      });
    }
    const inUseIds = new Set(input.inUse.map(nativeValue));
    if (inUseIds.has(targetId)) {
      return yield* new ResumableTargetError({
        reason: 'in_use',
        message: 'The requested session is already assigned to a pane in this worktree.',
      });
    }
    const matches = yield* sdk.listResumableSessions({
      cwd: input.cwd,
      environment: input.environment,
      targetId,
    });
    const target = matches.find((item) => item.id === targetId);
    if (!target) {
      return yield* new ResumableTargetError({
        reason: 'not_found',
        message: 'The requested session was not found in this worktree.',
      });
    }
    if (target.activeExternally) {
      return yield* new ResumableTargetError({
        reason: 'in_use',
        message: 'The requested session is currently active in an external process.',
      });
    }
    return {
      _tag: 'Resume',
      native: nativeRef(target.id),
      origin: 'user_switch',
    } satisfies LaunchablePlan;
  });
}
