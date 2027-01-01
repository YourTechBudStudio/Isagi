/**
 * The value kinds of `isagi` flags and positionals: how a string is validated and converted before
 * any request. A value that breaks its rule fails as `effect/cli`'s `InvalidValue`, so it surfaces
 * like any other parse error (a `cli_usage_invalid` document, see `usage.ts`), and
 * `checkCommandLine` judges it too.
 *
 * Rules come from `@isagi/shared/contracts` rather than being restated: a page limit is whatever the
 * contract's pagination query accepts, a run status is one of the contract's literals.
 */
import { Effect, Schema } from 'effect';
import { Argument, CliError, Flag } from 'effect/cli';

import {
  agentHarnessSchema,
  agentSessionInteractionModeSchema,
  attentionStateSchema,
  commandGracePeriodMaxLabel,
  commandGracePeriodMaxMs,
  commandLogsTailMaximum,
  isoTimestampSchema,
  paginationQuerySchema,
  parsePositiveDurationMs,
  splitPaneDirectionSchema,
  workflowRunStatusSchema,
  worktreeBaseRefSchema,
  type AgentHarness,
  type AgentSessionInteractionMode,
  type AttentionState,
  type SplitPaneDirection,
  type WorkflowRunStatus,
  type WorkflowSurfaceChoiceDto,
  type WorkflowWorktreeChoiceDto,
  type WorktreeBaseRef,
} from '@isagi/shared/contracts';

/** A conversion: the value, or what it must be (`must be a positive integer`). */
type Converted<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly problem: string };

export interface ValueKind<A> {
  /** The placeholder help shows: `<runId>`, `--limit <n>`. */
  readonly metavar: string;
  readonly convert: (raw: string) => Converted<A>;
}

/** A flag of this kind, named as written (`worktree-placement`). */
export function flag<A>(name: string, kind: ValueKind<A>, description: string): Flag.Flag<A> {
  return Flag.String(name).pipe(
    Flag.withMetavar(kind.metavar),
    Flag.withDescription(description),
    Flag.mapEffect((raw) => converted(kind, raw, `--${name}`, 'flag')),
  );
}

/** A positional of this kind; help and errors name it `<metavar>`. */
export function argument<A>(kind: ValueKind<A>, description: string): Argument.Argument<A> {
  return Argument.String(kind.metavar).pipe(
    Argument.withDescription(description),
    Argument.mapEffect((raw) => converted(kind, raw, `<${kind.metavar}>`, 'argument')),
  );
}

function converted<A>(
  kind: ValueKind<A>,
  raw: string,
  option: string,
  type: 'flag' | 'argument',
): Effect.Effect<A, CliError.CliError> {
  const result = kind.convert(raw);
  return result.ok
    ? Effect.succeed(result.value)
    : Effect.fail(
        new CliError.InvalidValue({ option, value: raw, expected: result.problem, kind: type }),
      );
}

export const positiveInteger = (metavar: string): ValueKind<number> => ({
  metavar,
  convert: (raw) => {
    const value = integerOf(raw);
    return value !== undefined && value > 0
      ? { ok: true, value }
      : { ok: false, problem: 'must be a positive integer' };
  },
});

export const integerInRange = (metavar: string, min: number, max: number): ValueKind<number> => ({
  metavar,
  convert: (raw) => {
    const value = integerOf(raw);
    return value !== undefined && value >= min && value <= max
      ? { ok: true, value }
      : { ok: false, problem: `must be an integer between ${min} and ${max}` };
  },
});

export const nonEmptyText = (metavar: string): ValueKind<string> => ({
  metavar,
  convert: (raw) =>
    raw.length > 0 ? { ok: true, value: raw } : { ok: false, problem: 'must not be empty' },
});

export const isoTimestamp: ValueKind<string> = {
  metavar: 'iso',
  convert: (raw) =>
    Schema.is(isoTimestampSchema)(raw)
      ? { ok: true, value: raw }
      : {
          ok: false,
          problem: 'must be a valid ISO-8601 timestamp with UTC or offset designator',
        },
};

export const pageLimit: ValueKind<number> = {
  metavar: 'n',
  convert: (raw) => {
    const value = integerOf(raw);
    return value !== undefined && Schema.is(paginationQuerySchema)({ limit: value })
      ? { ok: true, value }
      : { ok: false, problem: 'must be a page size the runtime accepts (1–500)' };
  },
};

function literalValue<const Literals extends readonly [string, ...string[]]>(
  schema: Schema.Literals<Literals>,
  metavar: string,
): ValueKind<Literals[number]> {
  return {
    metavar,
    convert: (raw) =>
      Schema.is(schema)(raw)
        ? { ok: true, value: raw }
        : { ok: false, problem: `must be one of ${schema.literals.join(', ')}` },
  };
}

export const runStatus: ValueKind<WorkflowRunStatus> = literalValue(
  workflowRunStatusSchema,
  'status',
);

export const agentHarness: ValueKind<AgentHarness> = literalValue(agentHarnessSchema, 'harness');

export const attentionState: ValueKind<AttentionState> = literalValue(
  attentionStateSchema,
  'attention',
);

export const interactionMode: ValueKind<AgentSessionInteractionMode> = literalValue(
  agentSessionInteractionModeSchema,
  'mode',
);

export const splitDirection: ValueKind<SplitPaneDirection> = literalValue(
  splitPaneDirectionSchema,
  'direction',
);

const openWorktreeModeSchema = Schema.Literals(['open', 'create_new']);
export type OpenWorktreeMode = typeof openWorktreeModeSchema.Type;

export const openWorktreeMode: ValueKind<OpenWorktreeMode> = literalValue(
  openWorktreeModeSchema,
  'mode',
);

export const logTailLimit: ValueKind<number> = {
  metavar: 'n',
  convert: (raw) => {
    const value = integerOf(raw);
    return value !== undefined && value > 0 && value <= commandLogsTailMaximum
      ? { ok: true, value }
      : {
          ok: false,
          problem: `must be a whole number from 1 to ${commandLogsTailMaximum}`,
        };
  },
};

export const positiveDurationMs: ValueKind<number> = {
  metavar: 'duration',
  convert: (raw) => {
    const parsed = parsePositiveDurationMs(raw, {
      maxMs: commandGracePeriodMaxMs,
      maxLabel: commandGracePeriodMaxLabel,
    });
    return parsed.ok ? { ok: true, value: parsed.ms } : { ok: false, problem: parsed.message };
  },
};

export const positiveDurationString: ValueKind<string> = {
  metavar: 'duration',
  convert: (raw) => {
    const trimmed = raw.trim();
    const parsed = parsePositiveDurationMs(trimmed, {
      maxMs: commandGracePeriodMaxMs,
      maxLabel: commandGracePeriodMaxLabel,
    });
    return parsed.ok ? { ok: true, value: trimmed } : { ok: false, problem: parsed.message };
  },
};

export const envAssignment: ValueKind<readonly [string, string]> = {
  metavar: 'KEY=VALUE',
  convert: (raw) => {
    const equals = raw.indexOf('=');
    if (equals <= 0) {
      return { ok: false, problem: 'must be KEY=VALUE with a non-empty key' };
    }
    return { ok: true, value: [raw.slice(0, equals), raw.slice(equals + 1)] as const };
  },
};

/**
 * `commit:<40-lower-hex> | detached-worktree:<worktreeId> | branch:<ref> | <branch>`.
 * Git forbids `:` in branch names, so explicit prefixes cannot collide with branch refs.
 */
export const worktreeBaseRef: ValueKind<WorktreeBaseRef> = {
  metavar: 'ref',
  convert: (raw) => {
    const problem = {
      ok: false,
      problem:
        'must be <branch>, branch:<ref>, commit:<40-hex-sha> or detached-worktree:<worktreeId>',
    } as const;
    let candidate: unknown;
    if (raw.startsWith('commit:')) {
      candidate = { kind: 'commit', commit: raw.slice('commit:'.length) };
    } else if (raw.startsWith('detached-worktree:')) {
      const worktreeId = integerOf(raw.slice('detached-worktree:'.length));
      if (worktreeId === undefined) return problem;
      candidate = { kind: 'detached_worktree', worktreeId };
    } else if (raw.startsWith('branch:')) {
      candidate = { kind: 'branch', ref: raw.slice('branch:'.length) };
    } else {
      candidate = { kind: 'branch', ref: raw };
    }
    return Schema.is(worktreeBaseRefSchema)(candidate) ? { ok: true, value: candidate } : problem;
  },
};

/**
 * `current | existing:<id> | create:<branch>:<fromRef>`. Git ref names cannot contain `:`, so the
 * value splits at its first two colons; anything after the second belongs to `fromRef`.
 */
export const worktreePlacement: ValueKind<WorkflowWorktreeChoiceDto> = {
  metavar: 'placement',
  convert: (raw) => {
    const problem = {
      ok: false,
      problem: 'must be current, existing:<worktreeId> or create:<branch>:<fromRef>',
    } as const;
    if (raw === 'current') return { ok: true, value: { kind: 'current' } };
    if (raw.startsWith('existing:')) {
      const worktreeId = integerOf(raw.slice('existing:'.length));
      return worktreeId !== undefined && worktreeId > 0
        ? { ok: true, value: { kind: 'existing', worktreeId } }
        : problem;
    }
    if (raw.startsWith('create:')) {
      const rest = raw.slice('create:'.length);
      const colon = rest.indexOf(':');
      const branch = colon < 0 ? '' : rest.slice(0, colon);
      const fromRef = colon < 0 ? '' : rest.slice(colon + 1);
      return branch.length > 0 && fromRef.length > 0
        ? { ok: true, value: { kind: 'create', branch, fromRef } }
        : problem;
    }
    return problem;
  },
};

/** `current | existing:<id> | create:<title>`. A title is everything after `create:`, colons included. */
export const surfacePlacement: ValueKind<WorkflowSurfaceChoiceDto> = {
  metavar: 'placement',
  convert: (raw) => {
    const problem = {
      ok: false,
      problem: 'must be current, existing:<surfaceId> or create:<title>',
    } as const;
    if (raw === 'current') return { ok: true, value: { kind: 'current' } };
    if (raw.startsWith('existing:')) {
      const surfaceId = integerOf(raw.slice('existing:'.length));
      return surfaceId !== undefined && surfaceId > 0
        ? { ok: true, value: { kind: 'existing', surfaceId } }
        : problem;
    }
    if (raw.startsWith('create:')) {
      const title = raw.slice('create:'.length);
      return title.length > 0 ? { ok: true, value: { kind: 'create', title } } : problem;
    }
    return problem;
  },
};

function integerOf(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}
