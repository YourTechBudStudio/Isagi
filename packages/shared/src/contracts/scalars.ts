import { Schema, SchemaTransformation } from 'effect';

/** Shared wire scalars. Every contract module uses these instead of declaring its own copy. */

export const positiveInteger = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0));
export const nonNegativeInteger = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
export const nonEmptyString = Schema.String.check(Schema.isMinLength(1));

const isoTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** ISO-8601 date-time with explicit UTC or offset designator; rejects values whose `Date.parse` is NaN. */
export const isoTimestampSchema = Schema.String.check(
  Schema.isPattern(isoTimestampPattern),
  Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)), {
    title: 'valid ISO-8601 timestamp',
  }),
);

export type ParsedDurationMs =
  | { readonly ok: true; readonly ms: number }
  | { readonly ok: false; readonly message: string };

const positiveDurationPattern = /^(\d+)(ms|s|m|h)$/i;
const durationUnitMultipliers = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
} as const;

/**
 * Parses a positive duration string (`<positive-int>(ms|s|m|h)`, case-insensitive) into milliseconds.
 * Rejects zero, negative, non-safe-integer, and malformed inputs.
 */
export function parsePositiveDurationMs(
  input: string,
  options?: { readonly maxMs?: number | undefined; readonly maxLabel?: string | undefined },
): ParsedDurationMs {
  const bound =
    options?.maxMs !== undefined ? (options.maxLabel ?? `${options.maxMs}ms`) : undefined;
  const formatHint =
    bound !== undefined
      ? `a positive duration up to ${bound} (e.g. 500ms, 10s, 2m)`
      : 'a positive duration like 500ms, 10s, 2m, or 1h';
  const trimmed = input.trim();
  const match = positiveDurationPattern.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      message: `must be ${formatHint}`,
    };
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase() as keyof typeof durationUnitMultipliers;
  const ms = amount * durationUnitMultipliers[unit];
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    return {
      ok: false,
      message: `must be greater than 0 and ${formatHint}`,
    };
  }
  if (options?.maxMs !== undefined && ms > options.maxMs) {
    return {
      ok: false,
      message: `must be at most ${bound}`,
    };
  }
  return { ok: true, ms };
}

/**
 * The runtime's route decoder turns every all-digit query value into a number before decoding, so a
 * free-text query field must accept that number back as text. Without this a file named `2024`, a
 * scope named `1`, or a command named `8080` would be refused as a type error.
 */
export const queryTextSchema = Schema.Union([nonEmptyString, Schema.Number]).pipe(
  Schema.decodeTo(
    nonEmptyString,
    SchemaTransformation.transform({ decode: (value) => String(value), encode: (value) => value }),
  ),
);
