import assert from 'node:assert/strict';
import test from 'node:test';

import packageJson from '../../package.json' with { type: 'json' };
import { fakeRuntimeEntry, minimalCommandLines, runIsagi } from '../testing/cli-harness.js';
import { checkCommandLine } from './check.js';
import { commandCatalog, isRawCommand } from './tree.js';

const groups = new Set([
  'isagi',
  'isagi workflows',
  'isagi workflows runs',
  'isagi workflows executions',
  'isagi workflows operations',
  'isagi workflows checkpoints',
  'isagi workspace',
  'isagi projects',
  'isagi worktrees',
  'isagi worktrees setup',
  'isagi commands',
  'isagi surfaces',
  'isagi panes',
  'isagi agents',
  'isagi browsers',
]);

async function refused(line: string) {
  const checked = await checkCommandLine(line.split(' '));
  assert.equal(checked.ok, false, `expected a usage error for: ${line}`);
  return checked.ok ? undefined : checked.error;
}

async function accepted(argv: readonly string[]) {
  const checked = await checkCommandLine(argv);
  assert.ok(checked.ok, `${argv.join(' ')}: ${checked.ok ? '' : checked.error.message}`);
}

test('--help works for every node and shows examples, without loading the runtime', async () => {
  const runtimeEntry = fakeRuntimeEntry({
    load: () => Promise.reject(new Error('help must not load the runtime')),
  }).entry;
  for (const { path } of commandCatalog) {
    const run = await runIsagi([...path.slice(1), '--help'], { runtimeEntry });
    assert.equal(run.code, 0, path.join(' '));
    assert.equal(run.stderr, '', path.join(' '));
    assert.match(run.stdout, /^EXAMPLES$/m, path.join(' '));
    assert.match(run.stdout, new RegExp(`isagi ${path.slice(1).join(' ')}`), path.join(' '));
  }
  const version = await runIsagi(['--version'], { runtimeEntry });
  assert.equal(version.code, 0);
  assert.equal(version.stdout, `isagi v${packageJson.version}\n`);
});

test('the catalog lists every node once, and only checkpoints read is raw', () => {
  const paths = commandCatalog.map((entry) => entry.path.join(' '));
  assert.equal(new Set(paths).size, paths.length);
  const leaves = paths.filter((path) => !groups.has(path) && path !== 'isagi serve');
  assert.deepEqual(
    leaves.map((path) => path.slice('isagi '.length)).sort(),
    Object.keys(minimalCommandLines).sort(),
  );
  assert.deepEqual(
    commandCatalog.filter((entry) => entry.stdout === 'raw').map((entry) => entry.path.join(' ')),
    ['isagi workflows checkpoints read'],
  );
  assert.ok(isRawCommand(['isagi', 'workflows', 'checkpoints', 'read']));
  assert.ok(!isRawCommand(['isagi', 'workflows', 'checkpoints']));
  assert.ok(!isRawCommand(['isagi']));
});

test('every leaf accepts its minimal command line and refuses a missing positional or flag', async () => {
  for (const [command, rest] of Object.entries(minimalCommandLines)) {
    const argv = [...command.split(' '), ...rest];
    await accepted(argv);
    await accepted([...argv, '--json', '--runtime-url', 'http://127.0.0.1:1']);
    for (let index = 0; index < rest.length; index += rest[index]!.startsWith('--') ? 2 : 1) {
      const width = rest[index]!.startsWith('--') ? 2 : 1;
      const without = [...rest.slice(0, index), ...rest.slice(index + width)];
      await refused([...command.split(' '), ...without].join(' '));
    }
  }
});

test('the postmortem and reconstruction command lines parse', async () => {
  for (const line of [
    'workflows runs list --workflow implement-story --json',
    'workflows runs show 42 --json',
    'workflows runs events 42 --cursor 120 --json',
    'workflows executions show 137 --json',
    'workflows operations list --run 42 --session 9 --json',
    'workflows operations show 31 --json',
    'workflows checkpoints list --run 42 --scope plan --json',
    'workflows checkpoints show 5 --json',
    'workflows checkpoints read 5 scratch/plan.md',
    'workflows checkpoints export 5 --output ../rebuilt --json',
    'workflows list --origin {"worktreeId":3,"surfaceId":9}',
    'workflows runs launch implement-story --inputs {"story":47} --json',
    'workflows runs launch k --worktree-placement existing:31 --surface-placement create:Experiment',
    'workflows runs wait 42 --timeout 60 --json',
    'workflows runs advance 42 --execution 137 --json',
    'workflows runs advance 42 --execution 137 --answers {"approve":true} --json',
    'workflows runs dismiss 42 --json',
    'workspace show --json',
    'workspace context --json',
    'workspace reconcile --json',
    'workspace reconcile --project 1 --json',
    'projects add . --json',
    'projects relocate 1 /tmp/repo --json',
    'projects delete 1 --json',
    'worktrees branches --project 1 --json',
    'worktrees open feat/cli --project 1 --base main --mode create_new --json',
    'worktrees open feat/cli --base commit:0123456789abcdef0123456789abcdef01234567 --json',
    'worktrees open feat/cli --base detached-worktree:5 --json',
    'worktrees open feat/cli --base branch:origin/main --json',
    'worktrees setup preflight --project 1 --json',
    'worktrees setup trust --project 1 --hash sha256:abc --always --json',
    'worktrees setup trust --project 1 --disable --json',
    'worktrees delete preflight --project 1 --worktree 3 --json',
    'worktrees delete --project 1 --worktree 3 --force --delete-branch --json',
    'commands list --worktree 3 --json',
    'commands run dev --worktree 3 --json',
    'commands spawn preview-a1b2 --command echo --worktree 3 --json',
    'commands stop dev --worktree 3 --json',
    'commands restart dev --worktree 3 --json',
    'commands logs dev --worktree 3 --tail 100 --json',
    'surfaces show 7 --json',
    'surfaces create --worktree 3 --title Backend --json',
    'surfaces focus 7 --pane 12 --json',
    'surfaces rename 7 Review --json',
    'surfaces delete 7 --json',
    'panes start 7 --terminal --json',
    'panes start 7 --agent opencode --model anthropic/claude-sonnet-4-5 --effort high --json',
    'panes split 12 --direction right --terminal --worktree 3 --json',
    'panes split 12 --direction down --agent codex --model o3 --json',
    'panes delete 12 --surface 7 --json',
    'agents list --worktree 3 --surface 7 --attention waiting --json',
    'agents status 7 --json',
    'agents send 7 hello --json',
    'agents send 7 @prompt.md --skill review --skill plan --wait --timeout 60 --json',
    'agents send 7 - --command check --json',
    'agents wait 7 --since 2026-12-05T20:00:00.000Z --timeout 300 --json',
    'agents reply 7 --since 2026-12-05T20:00:00.000Z --json',
    'agents history 7 --json',
    'agents interrupt 7 --json',
    'agents mode 7 fluidcast --json',
    'browsers list --worktree 3 --json',
    'browsers open https://example.com --worktree 3 --json',
    'browsers open --json',
    'browsers info 7 --json',
    'browsers request-control 7 --timeout 120 --json',
    'browsers wait 7 --timeout 60 --json',
    'browsers release-control 7 --json',
    'browsers close 7 --json',
    'serve',
    'serve --port 11299 --host 0.0.0.0 --data-dir /srv/isagi --json',
  ]) {
    await accepted(line.split(' '));
  }
});

test('IDs and cursors must be positive integers', async () => {
  for (const value of ['0', '-3', '1.5', 'abc', '1e3', '99999999999999999999']) {
    await refused(`workflows runs show ${value}`);
    await refused(`workflows operations list --run ${value}`);
    await refused(`workflows checkpoints show ${value}`);
    await refused(`workflows runs events 4 --cursor ${value}`);
  }
  const error = await refused('workflows runs show abc');
  assert.equal(error?.message, '<runId> must be a positive integer, got "abc".');
});

test('the page limit and run status follow the contract', async () => {
  await accepted(['workflows', 'runs', 'list', '--limit', '500']);
  await refused('workflows runs list --limit 501');
  await refused('workflows runs list --limit 0');
  await accepted(['workflows', 'runs', 'list', '--status', 'failed']);
  const error = await refused('workflows runs list --status broken');
  assert.match(error?.message ?? '', /^--status must be one of .*, got "broken"\.$/);
});

test('placement values follow their grammar; a surface title keeps every colon', async () => {
  const line = (worktree: string, surface: string) => [
    'workflows',
    'runs',
    'launch',
    'k',
    '--worktree-placement',
    worktree,
    '--surface-placement',
    surface,
  ];
  for (const [worktree, surface] of [
    ['current', 'current'],
    ['existing:31', 'existing:7'],
    ['create:exp/retry:origin/main', 'create:Retry: phase 2: again'],
  ] as const) {
    await accepted(line(worktree, surface));
  }
  for (const [worktree, surface] of [
    ['existing:0', 'current'],
    ['existing:x', 'current'],
    ['create:branch', 'current'],
    ['create::main', 'current'],
    ['create:b:', 'current'],
    ['elsewhere', 'current'],
    ['current', 'create:'],
    ['current', 'existing:-1'],
    ['current', 'new'],
  ] as const) {
    const checked = await checkCommandLine(line(worktree, surface));
    assert.equal(checked.ok, false, `${worktree} ${surface}`);
  }
});

test('paired flags, oneOf/requires constraints, and delete subcommand grammar are enforced', async () => {
  for (const [line, message] of [
    [
      'workflows runs launch k --worktree-placement current',
      '--worktree-placement requires --surface-placement.',
    ],
    [
      'workflows runs launch k --surface-placement current',
      '--surface-placement requires --worktree-placement.',
    ],
    ['worktrees setup trust', 'Pass one of --hash, --disable.'],
    ['worktrees setup trust --hash sha256:abc --disable', 'Pass only one of --hash, --disable.'],
    ['worktrees setup trust --always', '--always requires --hash.'],
    ['worktrees setup trust --always --disable', '--always requires --hash.'],
    ['panes start 7', 'Pass one of --agent, --terminal.'],
    ['panes start 7 --agent pi --terminal', 'Pass only one of --agent, --terminal.'],
    ['panes start 7 --model o3 --terminal', '--model requires --agent.'],
    ['panes start 7 --effort high --terminal', '--effort requires --agent.'],
    ['panes split 12 --direction right', 'Pass one of --agent, --terminal.'],
    [
      'panes split 12 --direction right --agent pi --terminal',
      'Pass only one of --agent, --terminal.',
    ],
    ['panes split 12 --direction right --model o3 --terminal', '--model requires --agent.'],
    ['workflows operations list --run', '--run needs a value.'],
    ['serve --host', '--host needs a value.'],
    ['agents send 7 --timeout 30', '--timeout requires --wait.'],
    ['agents send 7 --skill a --command b', 'Pass at most one of --skill, --command.'],
    ['agents send 7 --command a --command b', '--command at most 1 value, got "2 occurrences".'],
  ] as const) {
    const error = await refused(line);
    assert.equal(error?.message, message, line);
  }
  // Parent flags before `preflight` are rejected by effect/cli; `preflight` must come first.
  await refused('worktrees delete --project 1 --worktree 3 preflight');
  // Destructive deletes require explicit --project and --worktree.
  await refused('worktrees delete --project 1');
  await refused('worktrees delete --worktree 3');
  await refused('worktrees delete preflight --project 1');
  await refused('worktrees delete preflight --worktree 3');
  // Tail bounds and base ref validation.
  await refused('commands logs dev --tail 0');
  await refused('commands logs dev --tail 2001');
  await refused('worktrees open feat/cli --base commit:not-a-sha');
  await refused('worktrees open feat/cli --base detached-worktree:0');
  await refused('worktrees open feat/cli --mode invalid');
  await refused('panes start 7 --agent unknown');
  await refused('panes split 12 --direction diagonal --terminal');
  await refused('agents wait 7 --since not-a-date');
  await refused('agents reply 7 --since 2026-12-05');
});

test('unknown commands, flags and extra arguments are usage errors', async () => {
  for (const line of [
    'workflows',
    'workflows runs',
    'workspace',
    'projects',
    'worktrees',
    'worktrees setup',
    'commands',
    'surfaces',
    'panes',
    'agents',
    'nope list',
    'workflows runs nope',
    'workflows runs list --bogus',
    'workflows runs show 1 2',
    'serve --runtime-url http://127.0.0.1:1',
    'workflows runs list --json=true',
    // Replaced by --origin.
    'workflows list --worktree 3',
    'workflows list --surface 9',
    'workflows runs launch k --worktree 3',
    // Out of scope on purpose.
    'workflows runs delete 1',
    // Removed: ids are global, and evidence, attempts, payloads and versions are gone.
    'workflows checkpoints show 5 --run 42',
    'workflows runs inspect 1',
    'workflows runs versions 1',
    'workflows executions list 1',
    'workflows attempts list 1',
    'workflows checkpoints inspect 1',
    // The old root spellings.
    'runs list',
    'checkpoints show 5',
  ]) {
    await refused(line);
  }
  assert.equal((await checkCommandLine([])).ok, false);
});
