import { Schema } from 'effect';

export const pathSuggestInputSchema = Schema.Struct({
  input: Schema.String,
  limit: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
  ),
  /** Suggest files beside directories. Omitted, only directories are suggested. */
  includeFiles: Schema.optional(Schema.Boolean),
});

export const pathSuggestionSchema = Schema.Struct({
  path: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(['directory', 'file']),
  hidden: Schema.Boolean,
});

export const pathSuggestOutputSchema = Schema.Struct({
  basePath: Schema.String,
  input: Schema.String,
  suggestions: Schema.Array(pathSuggestionSchema),
});

export type PathSuggestInput = typeof pathSuggestInputSchema.Type;
export type PathSuggestOutput = typeof pathSuggestOutputSchema.Type;
export type PathSuggestion = typeof pathSuggestionSchema.Type;
