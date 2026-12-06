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
