import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import BetterSqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { Effect, Layer, Schema } from 'effect';

import { workspaceSnapshotSchema } from '@isagi/shared/contracts';

import * as browserTables from '../../browser/tables.js';
import * as commandTables from '../../commands/tables.js';
import * as editorTables from '../../editor/tables.js';
import * as environmentTables from '../../environment/tables.js';
import * as harnessTables from '../../harnesses/tables.js';
import {
  DataDirectory,
  RuntimeDatabase,
  migrationsDirectory,
} from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import * as projectTables from '../../projects/tables.js';
import { projects, worktrees } from '../../projects/tables.js';
import * as ptyProcessTables from '../../pty-processes/tables.js';
import * as workflowsTables from '../../workflows/tables.js';
import { workflowRuns } from '../../workflows/tables.js';
import * as workspaceTables from '../../workspace/tables.js';
import { buildWorkspaceSnapshot } from '../../workspace/testing.js';

/**
 * Proves the rail-ordering migration (`0002`) upgrades a database created before
 * it existed, rather than only that its generated SQL reads as additive.
 *
 * The test builds a real pre-`0002` database by running the committed `0000` and
 * `0001` artifacts through the same Drizzle migrator the runtime uses, seeds it
 * with raw SQL (the current Drizzle models name columns that do not exist yet),
 * then opens the production database layer over the same file and lets the real
 * migration path run. The comparison is whole rows read straight out of SQLite
 * before and after — every historical column, including identifiers and
 * timestamps, minus only the columns `0002` introduces. Counting rows would not
 * catch a table rebuild that dropped, regenerated, or re-sorted a column, and
 * hand-listing fields would silently stop covering any column the list forgets.
 */

/** The migration set as it stood before rail ordering added `sort_order`. */
const HISTORICAL_TAGS = ['0000_lazy_morbius', '0001_durable_workflow_artifact_pin'] as const;
const PRE_WORKFLOW_CONTROL_TAGS = [
  ...HISTORICAL_TAGS,
  '0002_daily_thor_girl',
  '0003_peaceful_squirrel_girl',
] as const;

/** The migration set as it stood before project kind was introduced. */
const PRE_PROJECT_KIND_TAGS = [
  ...PRE_WORKFLOW_CONTROL_TAGS,
  '0004_mixed_synch',
  '0005_tiny_jackal',
  '0006_stale_the_hood',
] as const;

interface JournalEntry {
  readonly idx: number;
  readonly tag: string;
}

interface Journal {
  readonly entries: readonly JournalEntry[];
}

/**
 * Copies the committed historical migrations into a throwaway folder with a
 * journal truncated to them. Only the temporary copy is truncated; the committed
 * artifacts are never read for anything but their exact bytes, so the upgrade
 * being exercised is the one users actually receive.
 */
function historicalMigrationsFolder(root: string, tags: readonly string[] = HISTORICAL_TAGS) {
  const source = migrationsDirectory();
  const folder = join(root, 'migrations');
  mkdirSync(join(folder, 'meta'), { recursive: true });

  for (const tag of tags) {
    copyFileSync(join(source, `${tag}.sql`), join(folder, `${tag}.sql`));
  }

  const journal = JSON.parse(readFileSync(join(source, 'meta/_journal.json'), 'utf8')) as Journal;
  const entries = journal.entries.filter((entry) => tags.includes(entry.tag));
  assert.equal(
    entries.length,
    tags.length,
    'Expected the committed journal to contain every requested historical migration.',
  );
  writeFileSync(
    join(folder, 'meta/_journal.json'),
    JSON.stringify({ ...journal, entries }, null, 2),
  );
  return folder;
}

const SEEDED_PROJECTS = [
  {
    name: 'isagi',
    root_path: '/repo/isagi',
    status: 'present',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    last_seen_at: '2026-01-02T00:00:00.000Z',
    missing_reason: null,
  },
  {
    name: 'atlas',
    root_path: '/repo/atlas',
    status: 'present',
    created_at: '2026-01-03T00:00:00.000Z',
    updated_at: '2026-01-04T00:00:00.000Z',
    last_seen_at: '2026-01-04T00:00:00.000Z',
    missing_reason: null,
  },
  {
    name: 'ghost',
    root_path: '/repo/ghost',
    status: 'missing',
    created_at: '2026-01-05T00:00:00.000Z',
    updated_at: '2026-01-06T00:00:00.000Z',
    last_seen_at: '2026-01-05T00:00:00.000Z',
    missing_reason: 'Directory no longer exists.',
  },
] as const;

// Deliberately not in path order, so an accidental re-sort during migration
// would be visible as something other than the identifier tie-break.
const SEEDED_WORKTREES = [
  { project_id: 1, path: '/repo/isagi/wt-feature', branch: 'feature', head: 'aaaaaa1' },
  { project_id: 1, path: '/repo/isagi', branch: 'main', head: 'aaaaaa2' },
  { project_id: 1, path: '/repo/isagi/wt-fix', branch: 'fix', head: 'aaaaaa3' },
  { project_id: 2, path: '/repo/atlas', branch: 'main', head: 'bbbbbb1' },
] as const;

const SEEDED_SURFACES = [
  { worktree_id: 1, title: 'Agent', sort_order: 0 },
  { worktree_id: 1, title: 'Terminal', sort_order: 1 },
  { worktree_id: 2, title: 'Agent', sort_order: 0 },
] as const;

/**
 * Tables whose historical contents must survive the upgrade, mapped to the
 * columns added between the pre-`0002` baseline and the current migration head.
 * Everything not listed here has to come back unchanged — note that
 * `worktree_surfaces.sort_order` predates `0002` and so is *not* excused from
 * the comparison. `projects.kind` arrives later, in `0007`, but this case
 * migrates all the way to head, so it is excused here too; the dedicated
 * pre-kind case below is what actually asserts its backfilled value.
 */
const ADDED_COLUMNS = {
  projects: ['sort_order', 'kind'],
  worktrees: ['sort_order'],
  worktree_surfaces: [],
} as const satisfies Record<string, readonly string[]>;

type RawRow = Record<string, unknown>;

/**
 * Reads every column of every row, dropping the columns the migration adds so
 * the same shape is comparable on both sides of the upgrade.
 */
function readHistoricalRows<Table extends string>(
  client: BetterSqlite.Database,
  addedColumns: Record<Table, readonly string[]>,
) {
  const snapshot = {} as Record<Table, RawRow[]>;
  for (const table of Object.keys(addedColumns) as Table[]) {
    const added: readonly string[] = addedColumns[table];
    const rows = client.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as RawRow[];
    snapshot[table] = rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([column]) => !added.includes(column))),
    );
  }
  return snapshot;
}

function seedPreOrderDatabase(databasePath: string, migrationsFolder: string) {
  const client = new BetterSqlite(databasePath);
  try {
    client.pragma('foreign_keys = ON');
    migrate(drizzle(client), { migrationsFolder });

    assert.equal(
      hasColumn(client, 'projects', 'sort_order'),
      false,
      'Expected the historical schema to predate projects.sort_order.',
    );
    assert.equal(
      hasColumn(client, 'worktrees', 'sort_order'),
      false,
      'Expected the historical schema to predate worktrees.sort_order.',
    );

    const insertProject = client.prepare(
      `INSERT INTO projects (name, root_path, status, created_at, updated_at, last_seen_at, missing_reason)
       VALUES (@name, @root_path, @status, @created_at, @updated_at, @last_seen_at, @missing_reason)`,
    );
    for (const project of SEEDED_PROJECTS) insertProject.run(project);

    const insertWorktree = client.prepare(
      `INSERT INTO worktrees (project_id, path, branch, head, created_at, updated_at, first_seen_at, last_seen_at)
       VALUES (@project_id, @path, @branch, @head, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)`,
    );
    for (const worktree of SEEDED_WORKTREES) insertWorktree.run(worktree);

    const insertSurface = client.prepare(
      `INSERT INTO worktree_surfaces (worktree_id, title, layout_json, sort_order, created_at, updated_at)
       VALUES (@worktree_id, @title, '{}', @sort_order, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    for (const surface of SEEDED_SURFACES) insertSurface.run(surface);

    return readHistoricalRows(client, ADDED_COLUMNS);
  } finally {
    client.close();
  }
}

function hasColumn(client: BetterSqlite.Database, table: string, column: string) {
  const columns = client.pragma(`table_info(${table})`) as { readonly name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

test('the rail-order migration upgrades a pre-0002 database without losing data', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-migration-'));
  const dataDirectory = makeTestDataDirectory(dataRoot);

  try {
    const seeded = seedPreOrderDatabase(
      dataDirectory.paths.databasePath,
      historicalMigrationsFolder(dataRoot),
    );

    // Opening the production layer applies the committed migration set, which is
    // the upgrade an existing installation performs on its next launch.
    const database = RuntimeDatabase.layer.pipe(
      Layer.provide(Layer.succeed(DataDirectory, dataDirectory)),
    );
    const upgraded = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const repository = yield* ProjectRepository;
        const rows = yield* db.use('test_read_upgraded_rows', (connection) => ({
          projects: connection.select().from(projects).orderBy(projects.id).all(),
          worktrees: connection.select().from(worktrees).orderBy(worktrees.id).all(),
        }));
        return {
          ...rows,
          snapshot: buildWorkspaceSnapshot(
            yield* repository.listProjects,
            yield* repository.listWorktrees,
          ),
        };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(database, ProjectRepository.layer.pipe(Layer.provide(database))),
        ),
      ),
    );

    // Every historical row, every historical column — identifiers, foreign keys,
    // timestamps, and payloads alike — read back out of the upgraded file and
    // compared against what was seeded. Only the two columns `0002` adds are
    // excluded, so a rebuild that regenerated an id or restamped a timestamp
    // fails here rather than passing as "the right number of rows".
    const reopened = new BetterSqlite(dataDirectory.paths.databasePath, { readonly: true });
    try {
      assert.deepEqual(readHistoricalRows(reopened, ADDED_COLUMNS), seeded);
    } finally {
      reopened.close();
    }
    // Guards the comparison above against passing vacuously on empty tables.
    assert.equal(seeded.projects.length, SEEDED_PROJECTS.length);
    assert.equal(seeded.worktrees.length, SEEDED_WORKTREES.length);
    assert.equal(seeded.worktree_surfaces.length, SEEDED_SURFACES.length);

    // The new columns arrive tied at the default, which is what makes the
    // identifier tie-break reproduce the pre-migration order.
    assert.deepEqual(
      upgraded.projects.map((project) => project.sortOrder),
      [0, 0, 0],
    );
    assert.deepEqual(
      upgraded.worktrees.map((worktree) => worktree.sortOrder),
      [0, 0, 0, 0],
    );

    // The visible consequence of those ties: display order falls back to the
    // identifier, present projects precede the missing one, and the derived root
    // is pinned ahead of siblings that were discovered before it.
    assert.deepEqual(
      upgraded.snapshot.projects.map((project) => project.name),
      ['isagi', 'atlas', 'ghost'],
    );
    assert.deepEqual(
      upgraded.snapshot.projects[0]?.worktrees.map((worktree) => worktree.path),
      ['/repo/isagi', '/repo/isagi/wt-feature', '/repo/isagi/wt-fix'],
    );
    assert.deepEqual(
      upgraded.snapshot.projects[0]?.worktrees.map((worktree) => worktree.isRoot),
      [true, false, false],
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

/** The migration set as it stood before the graph-workflow tables replaced the old store. */
const PRE_GRAPH_WORKFLOW_TAGS = [
  ...PRE_WORKFLOW_CONTROL_TAGS,
  '0004_mixed_synch',
  '0005_tiny_jackal',
  '0006_stale_the_hood',
  '0007_light_supreme_intelligence',
] as const;

const GRAPH_WORKFLOW_TABLES = [
  'workflow_artifacts',
  'workflow_checkpoints',
  'workflow_events',
  'workflow_executions',
  'workflow_graph_invocations',
  'workflow_operations',
  'workflow_runs',
] as const;

function workflowTables(client: BetterSqlite.Database) {
  return (
    client
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workflow%' ORDER BY name`,
      )
      .all() as { readonly name: string }[]
  ).map((row) => row.name);
}

/** What `0008` through `0011` must leave behind, whether the database is new or upgraded. */
function assertGraphWorkflowSchema(client: BetterSqlite.Database) {
  assert.deepEqual(workflowTables(client), [...GRAPH_WORKFLOW_TABLES]);
  const runtimeIdentity = client
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_identity'`)
    .get();
  assert.equal(runtimeIdentity, undefined);
  for (const table of ['agent_sessions', 'surface_panes', 'worktree_surfaces']) {
    assert.equal(hasColumn(client, table, 'creation_key'), false, `${table}.creation_key`);
  }
  assert.equal(hasColumn(client, 'workflow_runs', 'project_id'), true);
  assert.equal(hasColumn(client, 'workflow_runs', 'parameters_json'), true);
  assert.equal(hasColumn(client, 'workflow_checkpoints', 'label'), true);
  assert.deepEqual(client.pragma('foreign_key_check'), []);
}

test('every module table is a migrated table with the same columns, and every migrated table has an owner', async () => {
  // Tables live in their owning module's `tables.ts`, and `drizzle.config.ts` globs them. This
  // pins the split against the migrations: a table that loses its owner file, or an owner file
  // that drifts from what the migrations create, fails here rather than in a later
  // `drizzle-kit generate`.
  const declared = new Map<string, readonly string[]>();
  for (const owner of [
    browserTables,
    commandTables,
    editorTables,
    environmentTables,
    harnessTables,
    projectTables,
    ptyProcessTables,
    workflowsTables,
    workspaceTables,
  ]) {
    for (const value of Object.values(owner)) {
      if (!(value instanceof SQLiteTable)) continue;
      const config = getTableConfig(value);
      assert.equal(declared.has(config.name), false, `${config.name} is declared twice`);
      declared.set(config.name, config.columns.map((column) => column.name).sort());
    }
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-table-owners-'));
  const client = new BetterSqlite(join(dataRoot, 'isagi.db'));
  try {
    migrate(drizzle(client), { migrationsFolder: migrationsDirectory() });
    const migrated = (
      client
        .prepare(
          `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' ORDER BY name`,
        )
        .all() as { readonly name: string }[]
    ).map((row) => row.name);

    assert.deepEqual([...declared.keys()].sort(), migrated);
    for (const table of migrated) {
      const columns = (client.pragma(`table_info(${table})`) as { readonly name: string }[])
        .map((column) => column.name)
        .sort();
      assert.deepEqual(declared.get(table), columns, `${table} columns`);
    }
  } finally {
    client.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('a fresh database gets exactly the seven graph-workflow tables', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-fresh-schema-'));
  const dataDirectory = makeTestDataDirectory(dataRoot);

  try {
    const database = RuntimeDatabase.layer.pipe(
      Layer.provide(Layer.succeed(DataDirectory, dataDirectory)),
    );
    const runs = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        return yield* db.use('test_open_fresh_database', (connection) =>
          connection.select().from(workflowRuns).all(),
        );
      }).pipe(Effect.provide(database)),
    );
    assert.deepEqual(runs, []);

    const inspect = new BetterSqlite(dataDirectory.paths.databasePath, { readonly: true });
    try {
      assertGraphWorkflowSchema(inspect);
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('the graph-workflow migrations drop the old workflow store and keep everything else', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-graph-workflow-migration-'));
  const dataDirectory = makeTestDataDirectory(dataRoot);

  try {
    const client = new BetterSqlite(dataDirectory.paths.databasePath);
    let seeded: ReturnType<typeof readHistoricalRows<keyof typeof UNRELATED_COLUMNS>>;
    try {
      client.pragma('foreign_keys = ON');
      migrate(drizzle(client), {
        migrationsFolder: historicalMigrationsFolder(dataRoot, PRE_GRAPH_WORKFLOW_TAGS),
      });
      const project = client
        .prepare(
          `INSERT INTO projects (name, root_path, status, created_at, updated_at, last_seen_at, missing_reason)
           VALUES ('isagi', '/repo/isagi', 'present', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, NULL)`,
        )
        .run();
      const worktree = client
        .prepare(
          `INSERT INTO worktrees (project_id, path, branch, head, created_at, updated_at, first_seen_at, last_seen_at)
           VALUES (?, '/repo/isagi', 'main', 'abc', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)`,
        )
        .run(project.lastInsertRowid);
      const surface = client
        .prepare(
          `INSERT INTO worktree_surfaces (worktree_id, title, layout_json, sort_order, created_at, updated_at)
           VALUES (?, 'Main', '{}', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(worktree.lastInsertRowid);
      // An old-store run attached to that surface, with one event, so the drop has rows to remove
      // and a foreign key into kept data to release.
      const run = client
        .prepare(
          `INSERT INTO workflow_runs (
             workflow_key, workflow_title, worktree_id, surface_id, status, state_json, state_version,
             created_at, updated_at
           ) VALUES ('old', 'Old', ?, ?, 'waiting', '{}', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(worktree.lastInsertRowid, surface.lastInsertRowid);
      client
        .prepare(
          `INSERT INTO workflow_run_events (workflow_run_id, recorded_at, state, trigger)
           VALUES (?, '2026-01-01T00:00:00.000Z', '{}', 'start')`,
        )
        .run(run.lastInsertRowid);
      seeded = readHistoricalRows(client, UNRELATED_COLUMNS);
    } finally {
      client.close();
    }

    const database = RuntimeDatabase.layer.pipe(
      Layer.provide(Layer.succeed(DataDirectory, dataDirectory)),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        return yield* db.use('test_open_upgraded_database', (connection) =>
          connection.select().from(workflowRuns).all(),
        );
      }).pipe(Effect.provide(database)),
    );

    const inspect = new BetterSqlite(dataDirectory.paths.databasePath, { readonly: true });
    try {
      assertGraphWorkflowSchema(inspect);
      assert.equal(
        (inspect.prepare('SELECT count(*) AS count FROM workflow_runs').get() as { count: number })
          .count,
        0,
      );
      assert.deepEqual(readHistoricalRows(inspect, UNRELATED_COLUMNS), seeded);
      assert.equal(seeded.worktree_surfaces.length, 1);
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

const UNRELATED_COLUMNS = {
  projects: [],
  worktrees: [],
  worktree_surfaces: [],
} as const satisfies Record<string, readonly string[]>;

/** The migration set as it stood before launch `parse` stored parameters on the run. */
const PRE_PARSE_TAGS = [
  ...PRE_GRAPH_WORKFLOW_TAGS,
  '0008_drop_old_workflow_tables',
  '0009_graph_workflow_tables',
] as const;

const RUN_SCOPED_WORKFLOW_TABLES = [
  'workflow_checkpoints',
  'workflow_events',
  'workflow_executions',
  'workflow_graph_invocations',
  'workflow_operations',
  'workflow_runs',
] as const;

function rowCount(client: BetterSqlite.Database, table: string): number {
  return (client.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number })
    .count;
}

/**
 * Proves `0010` clears every run-scoped workflow row before `0011` adds `workflow_runs`'s NOT NULL
 * `parameters_json`, which SQLite can only add to an empty table. Builds are kept: they are
 * content-addressed and reachable only through a run, so with no runs they are simply unused.
 */
test('the launch-parse migrations clear workflow runs, keep builds and add the new columns', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-launch-parse-migration-'));
  const dataDirectory = makeTestDataDirectory(dataRoot);

  try {
    const client = new BetterSqlite(dataDirectory.paths.databasePath);
    let seeded: ReturnType<typeof readHistoricalRows<keyof typeof UNRELATED_COLUMNS>>;
    try {
      client.pragma('foreign_keys = ON');
      migrate(drizzle(client), {
        migrationsFolder: historicalMigrationsFolder(dataRoot, PRE_PARSE_TAGS),
      });
      const at = '2026-01-01T00:00:00.000Z';
      const project = client
        .prepare(
          `INSERT INTO projects (name, root_path, status, created_at, updated_at, last_seen_at, missing_reason)
           VALUES ('isagi', '/repo/isagi', 'present', ?, ?, NULL, NULL)`,
        )
        .run(at, at);
      const worktree = client
        .prepare(
          `INSERT INTO worktrees (project_id, path, branch, head, created_at, updated_at, first_seen_at, last_seen_at)
           VALUES (?, '/repo/isagi', 'main', 'abc', ?, ?, ?, NULL)`,
        )
        .run(project.lastInsertRowid, at, at, at);
      const surface = client
        .prepare(
          `INSERT INTO worktree_surfaces (worktree_id, title, layout_json, sort_order, created_at, updated_at)
           VALUES (?, 'Main', '{}', 0, ?, ?)`,
        )
        .run(worktree.lastInsertRowid, at, at);
      client
        .prepare(
          `INSERT INTO workflow_artifacts (hash, workflow_key, sdk_version, verifier_version, contract_version, structure_json, first_seen_at)
           VALUES (?, 'old', '0.1.0', '0.1.0', 4, '{"descriptorVersion":1}', ?)`,
        )
        .run('a'.repeat(64), at);
      // One row in every run-scoped table, attached to a kept surface, so the clearing has
      // something to remove on each and a foreign key into kept data to release.
      const run = client
        .prepare(
          `INSERT INTO workflow_runs (
             project_id, workflow_key, title, artifact_hash, status, inputs_json, placement_json,
             origin_worktree_id, origin_worktree_path, surface_id, created_at, updated_at
           ) VALUES (?, 'old', 'Old', ?, 'running', '{}', '{}', ?, '/repo/isagi', ?, ?, ?)`,
        )
        .run(
          project.lastInsertRowid,
          'a'.repeat(64),
          worktree.lastInsertRowid,
          surface.lastInsertRowid,
          at,
          at,
        );
      const invocation = client
        .prepare(
          `INSERT INTO workflow_graph_invocations (run_id, graph_key, depth, parameters_json, state_json, status, started_at)
           VALUES (?, 'root', 0, '{}', '{}', 'running', ?)`,
        )
        .run(run.lastInsertRowid, at);
      const execution = client
        .prepare(
          `INSERT INTO workflow_executions (run_id, invocation_id, node_id, node_kind, visit_index, artifact_hash, status, started_at)
           VALUES (?, ?, 'save', 'checkpoint', 0, ?, 'completed', ?)`,
        )
        .run(run.lastInsertRowid, invocation.lastInsertRowid, 'a'.repeat(64), at);
      client
        .prepare(
          `INSERT INTO workflow_operations (run_id, execution_id, seq, kind, request_json, status, started_at)
           VALUES (?, ?, 0, 'close_pane', '{}', 'completed', ?)`,
        )
        .run(run.lastInsertRowid, execution.lastInsertRowid, at);
      client
        .prepare(
          `INSERT INTO workflow_events (run_id, execution_id, at, category, kind, message)
           VALUES (?, ?, ?, 'run', 'run_launched', 'Launched')`,
        )
        .run(run.lastInsertRowid, execution.lastInsertRowid, at);
      client
        .prepare(
          `INSERT INTO workflow_checkpoints (run_id, execution_id, title, scopes_json, created_at)
           VALUES (?, ?, 'Old title', '[]', ?)`,
        )
        .run(run.lastInsertRowid, execution.lastInsertRowid, at);
      for (const table of RUN_SCOPED_WORKFLOW_TABLES) {
        assert.equal(rowCount(client, table), 1, `seeded ${table}`);
      }
      seeded = readHistoricalRows(client, UNRELATED_COLUMNS);
    } finally {
      client.close();
    }

    const database = RuntimeDatabase.layer.pipe(
      Layer.provide(Layer.succeed(DataDirectory, dataDirectory)),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        return yield* db.use('test_open_upgraded_database', (connection) =>
          connection.select().from(workflowRuns).all(),
        );
      }).pipe(Effect.provide(database)),
    );

    const inspect = new BetterSqlite(dataDirectory.paths.databasePath, { readonly: true });
    try {
      assertGraphWorkflowSchema(inspect);
      for (const table of RUN_SCOPED_WORKFLOW_TABLES) {
        assert.equal(rowCount(inspect, table), 0, `cleared ${table}`);
      }
      assert.equal(rowCount(inspect, 'workflow_artifacts'), 1, 'builds are kept');
      assert.deepEqual(readHistoricalRows(inspect, UNRELATED_COLUMNS), seeded);
      assert.equal(seeded.worktree_surfaces.length, 1);
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

/**
 * Proves the project-kind migration (`0007`) upgrades a database created before
 * it existed. Same shape as the rail-order case above: build a genuine pre-kind
 * database from the committed artifacts, seed it with raw SQL, then open the
 * production database layer over the same file and let the real migration run.
 *
 * The seed keeps the worktree → surface → pane chain because every
 * worktree-dependent table cascades from `worktrees`. An additive
 * `ALTER TABLE projects ADD COLUMN` cannot touch those tables, so the failure
 * actually worth excluding is a `projects` rebuild that dropped and recreated
 * rows and took the cascade with it. That failure is visible here. Seeding the
 * session, command and workflow tables would re-prove the same cascade at much
 * greater cost, so this case deliberately stops at panes.
 */
const PRE_KIND_ADDED_COLUMNS = {
  projects: ['kind'],
  worktrees: [],
  worktree_surfaces: [],
  surface_panes: [],
} as const satisfies Record<string, readonly string[]>;

function seedPreKindDatabase(databasePath: string, migrationsFolder: string) {
  const client = new BetterSqlite(databasePath);
  try {
    client.pragma('foreign_keys = ON');
    migrate(drizzle(client), { migrationsFolder });

    assert.equal(
      hasColumn(client, 'projects', 'kind'),
      false,
      'Expected the historical schema to predate projects.kind.',
    );

    // Deliberately non-default sort orders and distinct timestamps, so a rebuild
    // that restamped or re-ranked anything is visible rather than coincidental.
    const insertProject = client.prepare(
      `INSERT INTO projects (name, root_path, status, sort_order, created_at, updated_at, last_seen_at, missing_reason)
       VALUES (@name, @root_path, @status, @sort_order, @created_at, @updated_at, @last_seen_at, @missing_reason)`,
    );
    for (const [index, project] of SEEDED_PROJECTS.entries()) {
      insertProject.run({ ...project, sort_order: (SEEDED_PROJECTS.length - index) * 10 });
    }

    const insertWorktree = client.prepare(
      `INSERT INTO worktrees (project_id, path, branch, head, sort_order, created_at, updated_at, first_seen_at, last_seen_at)
       VALUES (@project_id, @path, @branch, @head, @sort_order, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL)`,
    );
    for (const [index, worktree] of SEEDED_WORKTREES.entries()) {
      insertWorktree.run({ ...worktree, sort_order: index * 5 });
    }

    const insertSurface = client.prepare(
      `INSERT INTO worktree_surfaces (worktree_id, title, layout_json, sort_order, created_at, updated_at)
       VALUES (@worktree_id, @title, '{}', @sort_order, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    for (const surface of SEEDED_SURFACES) insertSurface.run(surface);

    // The cascade tail: if a `projects` rebuild took its worktrees with it,
    // these vanish too.
    const insertPane = client.prepare(
      `INSERT INTO surface_panes (surface_id, title, sort_order, session_kind, session_id, created_at, updated_at)
       VALUES (@surface_id, @title, @sort_order, NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    for (let index = 0; index < SEEDED_SURFACES.length; index += 1) {
      insertPane.run({ surface_id: index + 1, title: `pane-${index + 1}`, sort_order: index });
    }

    return readHistoricalRows(client, PRE_KIND_ADDED_COLUMNS);
  } finally {
    client.close();
  }
}

test('the project-kind migration upgrades a pre-kind database and backfills git', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-project-kind-migration-'));
  const dataDirectory = makeTestDataDirectory(dataRoot);

  try {
    const seeded = seedPreKindDatabase(
      dataDirectory.paths.databasePath,
      historicalMigrationsFolder(dataRoot, PRE_PROJECT_KIND_TAGS),
    );

    const database = RuntimeDatabase.layer.pipe(
      Layer.provide(Layer.succeed(DataDirectory, dataDirectory)),
    );
    const upgraded = await Effect.runPromise(
      Effect.gen(function* () {
        const repository = yield* ProjectRepository;
        return {
          projects: yield* repository.listProjects,
          snapshot: buildWorkspaceSnapshot(
            yield* repository.listProjects,
            yield* repository.listWorktrees,
          ),
        };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(database, ProjectRepository.layer.pipe(Layer.provide(database))),
        ),
      ),
    );

    // Every historical row and column, minus only `kind`, read back out of the
    // upgraded file. A rebuild that regenerated an id, restamped a timestamp, or
    // cascaded the worktree/surface/pane chain away fails here.
    const reopened = new BetterSqlite(dataDirectory.paths.databasePath, { readonly: true });
    try {
      assert.deepEqual(readHistoricalRows(reopened, PRE_KIND_ADDED_COLUMNS), seeded);
    } finally {
      reopened.close();
    }
    // Guards the comparison above against passing vacuously on empty tables.
    assert.equal(seeded.projects.length, SEEDED_PROJECTS.length);
    assert.equal(seeded.worktrees.length, SEEDED_WORKTREES.length);
    assert.equal(seeded.worktree_surfaces.length, SEEDED_SURFACES.length);
    assert.equal(seeded.surface_panes.length, SEEDED_SURFACES.length);

    // Historical rows have Git-validated provenance, so every one of them —
    // including the missing project, which is not reinterpreted as a folder —
    // comes back as `git`.
    assert.deepEqual(
      upgraded.projects.map((project) => [project.status, project.kind]),
      [
        ['present', 'git'],
        ['present', 'git'],
        ['missing', 'git'],
      ],
    );

    // The upgraded rows still compose a snapshot the shared contract accepts,
    // which is what the web will decode after this migration runs.
    assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(upgraded.snapshot));
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('migration 0016 replaces approval_mode columns with options_json while preserving model and effort', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-migration-0016-'));
  const pre0016Tags = [
    '0000_lazy_morbius',
    '0001_durable_workflow_artifact_pin',
    '0002_daily_thor_girl',
    '0003_peaceful_squirrel_girl',
    '0004_mixed_synch',
    '0005_tiny_jackal',
    '0006_stale_the_hood',
    '0007_light_supreme_intelligence',
    '0008_drop_old_workflow_tables',
    '0009_graph_workflow_tables',
    '0010_clear_workflow_runs',
    '0011_remarkable_black_queen',
    '0012_editor_listen_socket',
    '0013_clear_port_allocation_attempts',
    '0014_agent_session_gui_interface',
    '0015_clear_slyde',
  ] as const;

  try {
    const dataDirectory = makeTestDataDirectory(dataRoot);
    mkdirSync(dataDirectory.paths.root, { recursive: true });
    const historyDir = historicalMigrationsFolder(dataRoot, pre0016Tags);

    const legacy = new BetterSqlite(dataDirectory.paths.databasePath);
    try {
      migrate(drizzle(legacy), { migrationsFolder: historyDir });
      legacy
        .prepare(
          `INSERT INTO harness_last_used_settings
             (harness, model, model_updated_at_ms, effort, effort_updated_at_ms, approval_mode, approval_mode_updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('claude', 'claude-sonnet', 1_700_000_000_000, 'high', 1_700_000_000_500, null, null);
    } finally {
      legacy.close();
    }

    const database = RuntimeDatabase.layer.pipe(
      Layer.provide(Layer.succeed(DataDirectory, dataDirectory)),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* RuntimeDatabase;
      }).pipe(Effect.provide(database)),
    );

    const upgraded = new BetterSqlite(dataDirectory.paths.databasePath, { readonly: true });
    try {
      const columns = (
        upgraded.prepare('PRAGMA table_info(harness_last_used_settings)').all() as Array<{
          readonly name: string;
        }>
      ).map((col) => col.name);
      assert.ok(columns.includes('options_json'));
      assert.equal(columns.includes('approval_mode'), false);
      assert.equal(columns.includes('approval_mode_updated_at_ms'), false);

      const row = upgraded
        .prepare(
          'SELECT harness, model, model_updated_at_ms, effort, effort_updated_at_ms, options_json FROM harness_last_used_settings WHERE harness = ?',
        )
        .get('claude') as Record<string, unknown>;
      assert.deepEqual(row, {
        harness: 'claude',
        model: 'claude-sonnet',
        model_updated_at_ms: 1_700_000_000_000,
        effort: 'high',
        effort_updated_at_ms: 1_700_000_000_500,
        options_json: null,
      });
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
