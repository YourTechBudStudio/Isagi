import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import { worktrees } from '../projects/tables.js';

export const browserSessions = sqliteTable(
  'browser_sessions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    worktreeId: integer('worktree_id')
      .notNull()
      .references(() => worktrees.id, { onDelete: 'cascade' }),
    lastUrl: text('last_url'),
    title: text('title'),
    profileId: text('profile_id').notNull().default('default'),
    originArtifactKey: text('origin_artifact_key'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('browser_sessions_worktree_id_idx').on(table.worktreeId),
    index('browser_sessions_worktree_artifact_idx').on(table.worktreeId, table.originArtifactKey),
  ],
);
