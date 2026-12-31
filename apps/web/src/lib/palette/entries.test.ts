import assert from 'node:assert/strict';
import test from 'node:test';

import { workflowLoadFailureReasonSchema } from '@isagi/shared/contracts';

import {
  paletteCopy,
  workflowLoadFailureReasonCopy,
  worktreeActionsCopy,
} from '../../copy/index.js';
import { workflowSummaryFixture } from '../workspace/workflow/test-support.js';
import { assembleEntries, workflowFailureEntry } from './entries.js';
import { GROUP_LABELS, GROUP_ORDER } from './groups.js';
import { paletteTestSession } from './test-support.js';
import type { CommandErrorContent, PaletteContext, PaletteEntry } from './types.js';

test('active worktree action entries freeze the active project and worktree ids', () => {
  const entries = assembleEntries(ctx());
  const entry = entries.find((candidate) => candidate.id === 'delete-active-worktree');

  assert.deepEqual(entry?.values, { projectId: '1', worktreeId: '11' });
});

test('delete-project sits under This project, directly before the worktree actions', () => {
  const entries = assembleEntries(ctx());
  const index = entries.findIndex((candidate) => candidate.id === 'delete-project');
  const entry = entries[index];

  assert.equal(entry?.group, 'project-actions');
  assert.equal(entry?.label, 'Delete current project…');
  assert.equal(entry?.sub, 'isagi');
  assert.deepEqual(entry?.values, { projectId: '1' });
  assert.equal(entries[index + 1]?.group, 'worktree-actions');
  assert.equal(GROUP_LABELS['project-actions'], 'This project');
  assert.equal(GROUP_ORDER.indexOf('project-actions') + 1, GROUP_ORDER.indexOf('worktree-actions'));
});

test('no project actions without an active worktree', () => {
  const entries = assembleEntries(ctx({ activeWorktree: null }));
  assert.equal(
    entries.some((candidate) => candidate.group === 'project-actions'),
    false,
  );
});

test('workflow descriptors assemble into workflow entries', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [
        {
          ok: true,
          workflowKey: 'release',
          manifest: {
            title: 'Release',
            description: 'Runs the release checklist.',
            inputs: [{ kind: 'text', key: 'version', label: 'Version' }],
          },
        },
      ],
    }),
  );

  const entry = entries.find((candidate) => candidate.id === 'workflow:release');
  assert.equal(entry?.group, 'workflows');
  assert.equal(entry?.label, 'Release');
  assert.equal(entry?.sub, 'Runs the release checklist.');
  assert.equal(entry?.workflow?.workflowKey, 'release');
  assert.equal(entry?.disabled, undefined);
});

test('hidden workflow descriptors stay out of the palette', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [
        { ok: true, workflowKey: 'release', manifest: { title: 'Release' } },
        { ok: true, workflowKey: 'internal', manifest: { title: 'Internal', hidden: true } },
        { ok: true, workflowKey: 'shown', manifest: { title: 'Shown', hidden: false } },
      ],
    }),
  );

  const ids = entries.filter((entry) => entry.group === 'workflows').map((entry) => entry.id);
  assert.deepEqual(ids, ['workflow:release', 'workflow:shown']);
});

test('broken workflow descriptors become selectable error-detail entries', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [
        {
          ok: false,
          workflowKey: 'broken',
          reason: 'artifact_load_failed',
          diagnostics: [
            { code: 'invalid_export', message: 'The module exports no workflow.', at: {} },
            {
              code: 'missing_entry',
              message: 'No entry node is declared.',
              at: { graphKey: 'root', nodeId: 'writer' },
            },
          ],
        },
      ],
    }),
  );

  const entry = entries.find((candidate) => candidate.id === 'workflow:broken');
  assert.equal(entry?.group, 'workflows');
  assert.equal(entry?.label, 'broken');
  assert.equal(entry?.tone, 'error');
  assert.equal(entry?.disabled, undefined);
  assert.equal(entry?.workflow, undefined);
  assert.equal(entry?.sub, paletteCopy.workflows.failure.broken.sub);

  const content = errorOutcome(entry);
  assert.equal(content.title, paletteCopy.workflows.failure.broken.title);
  assert.equal(content.body, workflowLoadFailureReasonCopy('artifact_load_failed'));
  assert.deepEqual(content.diagnostic, {
    label: 'Diagnostic',
    detail:
      'invalid_export: The module exports no workflow.\nmissing_entry at root.writer: No entry node is declared.',
  });
});

test('a broken descriptor without a diagnostic omits the detail block', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [
        { ok: false, workflowKey: 'broken', reason: 'missing_build', diagnostics: [] },
      ],
    }),
  );
  const content = errorOutcome(entries.find((candidate) => candidate.id === 'workflow:broken'));
  assert.equal(content.diagnostic, undefined);
});

test('healthy and broken descriptors coexist as distinct row kinds', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [
        { ok: true, workflowKey: 'release', manifest: { title: 'Release' } },
        { ok: false, workflowKey: 'broken', reason: 'stale_source', diagnostics: [] },
      ],
    }),
  );

  const healthy = entries.find((candidate) => candidate.id === 'workflow:release');
  const broken = entries.find((candidate) => candidate.id === 'workflow:broken');
  assert.equal(healthy?.tone, undefined);
  assert.equal(healthy?.workflow?.workflowKey, 'release');
  assert.equal(broken?.tone, 'error');
  assert.equal(broken?.workflow, undefined);
});

test('every load-failure reason maps to non-empty reason-specific body copy', () => {
  for (const reason of workflowLoadFailureReasonSchema.literals) {
    const entries = assembleEntries(
      ctx({ workflowDescriptors: [{ ok: false, workflowKey: 'x', reason, diagnostics: [] }] }),
    );
    const content = errorOutcome(entries.find((candidate) => candidate.id === 'workflow:x'));
    assert.ok(content.body && content.body.length > 0, `missing body copy for ${reason}`);
    assert.equal(content.body, workflowLoadFailureReasonCopy(reason));
  }
});

test('a workflow discovery failure replaces descriptor rows but not other groups', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [{ ok: true, workflowKey: 'release', manifest: { title: 'Release' } }],
      workflowFailure: {
        label: "Workflows couldn't be scanned.",
        sub: 'Select for details.',
        content: {
          title: "Workflows couldn't be scanned.",
          body: "Isagi couldn't read one of the workflow source paths.",
          diagnostic: {
            label: 'Diagnostic',
            detail: '/roots/missing · request req_123 · workflow_discovery_failed',
          },
        },
      },
    }),
  );

  const workflowEntries = entries.filter((entry) => entry.group === 'workflows');
  assert.equal(workflowEntries.length, 1);
  assert.equal(workflowEntries[0]?.id, 'workflow-failure');
  assert.equal(workflowEntries[0]?.tone, 'error');
  assert.equal(
    entries.find((entry) => entry.id === 'workflow:release'),
    undefined,
  );
  // Unrelated groups still assemble alongside the failure row.
  assert.ok(entries.some((entry) => entry.id === 'delete-active-worktree'));
});

test('workflowFailureEntry builds a selectable, non-launchable error row', () => {
  const entry = workflowFailureEntry({
    id: 'workflow-failure',
    label: "Couldn't load workflows.",
    sub: 'Select for details.',
    content: { title: "Couldn't load workflows.", body: 'transport failed' },
  });

  assert.equal(entry.tone, 'error');
  assert.equal(entry.group, 'workflows');
  assert.equal(entry.disabled, undefined);
  assert.equal(entry.workflow, undefined);
  assert.equal(entry.command, undefined);
  assert.equal(errorOutcome(entry).body, 'transport failed');
});

test('workflow entries are disabled while the active surface is occupied', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [
        {
          ok: true,
          workflowKey: 'release',
          manifest: { title: 'Release' },
        },
      ],
      activeSurfaceWorkflowSummary: workflowSummaryFixture({
        runId: 99,
        workflowKey: 'current',
        title: 'Current workflow',
        status: 'completed',
        surfaceId: 42,
      }),
    }),
  );

  const entry = entries.find((candidate) => candidate.id === 'workflow:release');
  assert.deepEqual(entry?.disabled, { reason: 'Dismiss the current workflow first.' });
  assert.equal(entry?.sub, 'Dismiss the current workflow first.');
});

test('configured command rows assemble contiguously between workflows and worktree actions', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [{ ok: true, workflowKey: 'release', manifest: { title: 'Release' } }],
      configuredCommands: [
        { name: 'dev', status: 'idle', ports: [] },
        { name: 'api', status: 'running', ports: [{ port: 8080, envVar: null, urls: [] }] },
      ],
    }),
  );

  const groups = entries.map((entry) => entry.group);
  const first = groups.indexOf('worktree-commands');
  const last = groups.lastIndexOf('worktree-commands');

  assert.equal(last - first, 1, 'the two command rows must be adjacent');
  assert.ok(first > groups.lastIndexOf('workflows'), 'commands follow the workflow rows');
  assert.ok(last < groups.indexOf('worktree-actions'), 'commands precede the worktree actions');
  assert.deepEqual(
    entries.filter((entry) => entry.group === 'worktree-commands').map((entry) => entry.id),
    ['command:11:dev', 'command:11:api'],
  );
});

test('a commands catalog failure row suppresses no other group', () => {
  const entries = assembleEntries(
    ctx({
      workflowDescriptors: [{ ok: true, workflowKey: 'release', manifest: { title: 'Release' } }],
      configuredCommandsFailure: 'config_error',
    }),
  );

  const commandEntries = entries.filter((entry) => entry.group === 'worktree-commands');
  assert.equal(commandEntries.length, 1);
  assert.equal(commandEntries[0]?.id, 'configured-commands-failure');
  assert.ok(entries.some((entry) => entry.id === 'workflow:release'));
  assert.ok(entries.some((entry) => entry.id === 'delete-active-worktree'));
});

test('no worktree-commands rows without an active worktree', () => {
  const entries = assembleEntries(
    ctx({
      activeWorktree: null,
      activeSurface: null,
      configuredCommands: [{ name: 'dev', status: 'idle', ports: [] }],
    }),
  );

  assert.equal(
    entries.some((entry) => entry.group === 'worktree-commands'),
    false,
  );
});

test('open-editor appears only when the worktree, the project, and the runtime all say yes', () => {
  const openEditor = (options: Partial<PaletteContext>) =>
    assembleEntries(ctx({ editorAvailable: true, ...options })).find(
      (candidate) => candidate.id === 'open-editor',
    );

  const available = openEditor({});
  assert.ok(available, 'available when every condition holds');
  assert.deepEqual(available.values, { projectId: '1', worktreeId: '11' });
  assert.equal(available.group, 'worktree-actions');
  assert.equal(available.sub, worktreeActionsCopy.openEditorHint);

  // Each condition removed on its own; none of the three is redundant.
  assert.equal(openEditor({ editorAvailable: false }), undefined, 'runtime says unavailable');
  assert.equal(openEditor({ activeWorktree: null }), undefined, 'no active worktree');
  assert.equal(
    openEditor({
      activeProject: {
        id: 1,
        name: 'isagi',
        rootPath: '/repo/isagi',
        kind: 'git',
        glyph: 'IS',
        accent: 'blue',
        status: 'missing',
        missingReason: 'path_not_found',
        worktrees: [],
      },
    }),
    undefined,
    'project is disconnected',
  );
});

test('the editor row sits with the worktree actions, not inside the session rows', () => {
  const entries = assembleEntries(ctx({ editorAvailable: true }));
  const editor = entries.findIndex((candidate) => candidate.id === 'open-editor');
  const terminal = entries.findIndex((candidate) => candidate.id === 'start-terminal-session');

  assert.ok(editor > terminal, 'assembled after the session rows');
  assert.equal(entries[editor]?.group, entries[terminal]?.group);
  // Its own subtitle, not the session loop's "open shell".
  assert.notEqual(entries[editor]?.sub, entries[terminal]?.sub);
});

/**
 * The switcher is the palette's kind-blind route between environments, and the
 * reason filtering `open-worktree` to Git costs no navigation.
 */
test('switch-worktree lists every kind and names the path, never a ref', () => {
  const entries = assembleEntries(
    ctx({
      activeWorktree: null,
      activeSurface: null,
      projects: [
        {
          id: 1,
          name: 'isagi',
          rootPath: '/repo/isagi',
          kind: 'git',
          glyph: 'IS',
          accent: 'blue',
          status: 'present',
          worktrees: [
            switchable({
              id: 11,
              projectId: 1,
              title: 'feat/folders',
              path: '/repo/isagi-feat',
              branch: 'feat/folders',
            }),
          ],
        },
        {
          id: 40,
          name: 'notes',
          rootPath: '/notes',
          kind: 'folder',
          glyph: 'NO',
          accent: 'green',
          status: 'present',
          worktrees: [switchable({ id: 401, projectId: 40, title: 'folder', path: '/notes' })],
        },
      ],
    }),
  );

  const rows = entries.filter((entry) => entry.group === 'switch-worktree');
  assert.deepEqual(
    rows.map((row) => row.id),
    ['worktree:11', 'worktree:401'],
    'both kinds are reachable from the switcher',
  );

  // A folder environment has no ref, and used to be described as `detached`.
  assert.equal(rows[1]?.label, 'folder');
  assert.equal(rows[1]?.sub, 'notes · /notes');

  // A Git row names the path too, rather than reprinting the branch it is
  // already labelled with.
  assert.equal(rows[0]?.label, 'feat/folders');
  assert.equal(rows[0]?.sub, 'isagi · /repo/isagi-feat');
  assert.equal(
    rows.some((row) => row.sub?.includes('detached')),
    false,
  );
});

function switchable(input: {
  readonly id: number;
  readonly projectId: number;
  readonly title: string;
  readonly path: string;
  readonly branch?: string;
}) {
  return {
    id: input.id,
    projectId: input.projectId,
    title: input.title,
    path: input.path,
    branch: input.branch ?? null,
    head: null,
    isRoot: true,
    attention: 'idle' as const,
    parked: false,
    surfaces: [],
    activeSurfaceId: null,
  };
}

// Error-detail rows define their behavior through `run()`, which returns a
// synchronous error `CommandOutcome`. This unwraps it and fails loudly if a row
// is ever wired to launch (void), resolve async, or return a non-error outcome.
function errorOutcome(entry: PaletteEntry | undefined): CommandErrorContent {
  const outcome = entry?.run();
  if (!outcome || outcome instanceof Promise || outcome.kind !== 'error') {
    throw new Error('expected a synchronous error outcome');
  }
  return outcome.content;
}

function ctx(options: Partial<PaletteContext> = {}): PaletteContext {
  return {
    projects: [],
    activeProject: {
      id: 1,
      name: 'isagi',
      rootPath: '/repo/isagi',
      kind: 'git',
      glyph: 'IS',
      accent: 'blue',
      status: 'present',
      worktrees: [],
    },
    activeWorktree: {
      id: 11,
      projectId: 1,
      title: 'feature/delete-me',
      path: '/repo/isagi-feature',
      branch: 'feature/delete-me',
      head: 'abcdef0',
      isRoot: false,
      attention: 'idle',
      parked: false,
      surfaces: [{ id: 42, title: 'Main', activePaneId: null, panes: [], attention: 'idle' }],
      activeSurfaceId: 42,
    },
    activeSurface: { id: 42, title: 'Main', activePaneId: null, panes: [], attention: 'idle' },
    activePaneId: null,
    ...paletteTestSession(),
    launchableHarnesses: [],
    editorAvailable: false,
    focusedBrowserPane: null,
    ...options,
  };
}
