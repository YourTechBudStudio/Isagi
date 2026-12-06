import { Schema } from 'effect';

import { positiveInteger, queryTextSchema } from '../scalars.js';

export { queryTextSchema };

/**
 * Every workflow list pages the same way: rows are ordered by id, and the cursor is the last id the
 * client received. The runtime returns rows with a greater id, and `nextCursor` is `null` once there
 * is nothing more.
 */
export const cursorSchema = positiveInteger;

/** Default 100, hard maximum 500. An over-large request is rejected rather than clamped. */
export const workflowListPageLimitMaximum = 500;

/** Query fields shared by every list route. */
export const paginationQueryFields = {
  cursor: Schema.optional(cursorSchema),
  limit: Schema.optional(
    positiveInteger.check(Schema.isLessThanOrEqualTo(workflowListPageLimitMaximum)),
  ),
};

export const paginationQuerySchema = Schema.Struct(paginationQueryFields);

/** The envelope every list route returns. */
export const pagedSchema = <Item extends Schema.Top>(item: Item) =>
  Schema.Struct({ items: Schema.Array(item), nextCursor: Schema.NullOr(cursorSchema) });

export type PaginationQuery = typeof paginationQuerySchema.Type;
