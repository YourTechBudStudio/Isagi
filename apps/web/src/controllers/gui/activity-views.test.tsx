import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { SpawnRecordWire } from '@isagi/shared/contracts';

import { foldObservation, initialChatState } from '../../lib/chat/reducer.js';
import { snapshot, text } from '../../lib/chat/test-support.js';
import { PlanShelf } from './PlanShelf.js';
import { PlanStrip } from './PlanStrip.js';
import { RightSidebar, type RightSidebarProps } from './RightSidebar.js';
import { SpawnRow } from './SpawnRow.js';
import { WorkflowVisualizer } from './WorkflowVisualizer.js';

const never = () => new Promise<never>(() => undefined);

const spawn = (overrides: Partial<SpawnRecordWire> = {}): SpawnRecordWire => ({
  id: 'task-1',
  kind: 'subagent',
  title: 'Audit drivers',
  subtitle: 'Explore',
  status: 'running',
  parentToolUseId: null,
  startedAt: 0,
  endedAt: null,
  canReply: false,
  canStop: false,
  ...overrides,
});

const workflow = (
  tabs: NonNullable<SpawnRecordWire['workflow']>['tabs'],
): NonNullable<SpawnRecordWire['workflow']> => ({
  runId: 'run-1',
  taskId: null,
  workflowName: 'Handoff verification',
  status: 'running',
  tabs,
  script: 'const a = 1;\nawait agent("x");',
  scriptLanguage: 'javascript',
  phases: [{ index: 0, title: 'Context', kind: null }],
  agents: [],
  startedAt: 0,
  endedAt: null,
  totalTokens: null,
  totalToolCalls: null,
  summary: null,
});

const renderSidebar = (
  overrides: Partial<RightSidebarProps> & Pick<RightSidebarProps, 'spawn'>,
) => {
  const chat = foldObservation(
    initialChatState,
    snapshot({ history: [text('Reading the driver', 'task-1'), text('main thread')] }),
  );
  const session = chat.session;
  assert.ok(session);
  return renderToStaticMarkup(
    <RightSidebar
      chat={chat}
      session={session}
      harness="claude"
      harnessName="Claude"
      width={440}
      resize={{
        onPointerDown: () => undefined,
        onPointerMove: () => undefined,
        onPointerUp: () => undefined,
        onPointerCancel: () => undefined,
        onLostPointerCapture: () => undefined,
      }}
      onClose={() => undefined}
      messageSpawn={never}
      stopSpawn={never}
      readAgentTranscript={never}
      {...overrides}
    />,
  );
};

describe('RightSidebar', () => {
  test("a sub-agent shows its own thread, and no Reply or Stop the harness can't do", () => {
    const html = renderSidebar({ spawn: spawn() });
    assert.match(html, /Reading the driver/);
    assert.doesNotMatch(html, /main thread/);
    assert.doesNotMatch(html, /side-foot/);
    assert.doesNotMatch(html, />Stop</);
  });

  test('Reply and Stop appear only where the harness offers them, while running', () => {
    const live = renderSidebar({ spawn: spawn({ canReply: true, canStop: true }) });
    assert.match(live, /side-foot/);
    assert.match(live, /Stop/);
    const done = renderSidebar({
      spawn: spawn({ canReply: true, canStop: true, status: 'completed' }),
    });
    assert.doesNotMatch(done, /side-foot/);
    assert.doesNotMatch(done, /Stop/);
  });

  test('a shell without stop says so; an artifact renders its markdown', () => {
    const shell = renderSidebar({
      spawn: spawn({ kind: 'shell', id: 'sh', outputTail: 'watching…', canStop: false }),
    });
    assert.match(shell, /watching…/);
    assert.match(shell, /no stop/);
    const artifact = renderSidebar({
      spawn: spawn({
        kind: 'artifact',
        id: 'artifact:PLAN.md',
        status: 'completed',
        artifactPath: 'docs/PLAN.md',
        outputTail: '# Handoff\n\n- one',
      }),
    });
    assert.match(artifact, /<h1>Handoff<\/h1>/);
    assert.match(artifact, /docs\/PLAN.md/);
  });

  test('closed, the panel is empty and inert', () => {
    const html = renderSidebar({ spawn: null });
    assert.match(html, /aria-hidden="true"/);
    assert.doesNotMatch(html, /side-main/);
  });
});

describe('WorkflowVisualizer', () => {
  const render = (tabs: NonNullable<SpawnRecordWire['workflow']>['tabs'], harnessName: string) =>
    renderToStaticMarkup(
      <WorkflowVisualizer
        spawn={spawn({ kind: 'workflow', id: 'wf-1' })}
        workflow={workflow(tabs)}
        harnessName={harnessName}
        readAgentTranscript={never}
        renderTranscript={() => null}
      />,
    );

  test('draws only the reported tabs', () => {
    const claude = render(['ledger', 'timeline', 'script'], 'Claude');
    assert.match(claude, />Ledger</);
    assert.match(claude, />Timeline</);
    assert.match(claude, />Script</);
    const agy = render(['script'], 'Antigravity');
    assert.doesNotMatch(agy, /Ledger|Timeline/);
    assert.match(agy, /Antigravity reports the script/);
    assert.match(agy, /hljs/);
  });

  test('the script never marks an executing line', () => {
    const html = render(['script'], 'Antigravity');
    assert.doesNotMatch(html, /wf-code-line|class="[^"]*\bactive\b/);
  });
});

describe('SpawnRow and PlanShelf', () => {
  test('a spawn not reported yet draws nothing', () => {
    assert.equal(
      renderToStaticMarkup(
        <SpawnRow spawn={undefined} selected={false} onOpen={() => undefined} />,
      ),
      '',
    );
  });

  test('the plan shelf shows the derived meta line, outline and build choices', () => {
    const html = renderToStaticMarkup(
      <PlanShelf
        interaction={{
          kind: 'plan',
          requestId: 'p1',
          plan: {
            title: 'Swap controllers',
            markdown:
              'Swap in place.\n\n## Worker\n\n1. Attach `src/a.ts`\n2. Detach\n\n## Tests\n\n1. Pid',
            version: 1,
          },
          buildModes: ['ask', 'auto-edit'],
          requestedAt: 1,
        }}
        modes={[
          { id: 'ask', label: 'Ask', tone: 'safe' },
          { id: 'auto-edit', label: 'Auto-edit', tone: 'caution' },
        ]}
        collapsed={false}
        pending={false}
        onToggle={() => undefined}
        onBuild={() => undefined}
        onRequestChanges={() => undefined}
        onOpen={() => undefined}
      />,
    );
    assert.match(html, /2 sections · 3 steps · 1 file · ~1 min read/);
    assert.match(html, /Build in Ask/);
    assert.match(html, /Build in Auto-edit/);
    assert.match(html, /<kbd[^>]*>3<\/kbd> Request changes/);
  });
});

describe('spawn status agrees across row, Overview and sidebar', () => {
  // Antigravity's run_workflow: the spawn finished, its workflow state still says running.
  const finished = spawn({
    kind: 'workflow',
    id: 'wf-1',
    title: 'Handoff verification',
    subtitle: null,
    status: 'completed',
    startedAt: 0,
    endedAt: 12_000,
    workflow: workflow(['script']),
  });

  test("the sidebar header reads the spawn's status and end, not the workflow's", () => {
    const html = renderToStaticMarkup(
      <WorkflowVisualizer
        spawn={finished}
        workflow={finished.workflow!}
        harnessName="Antigravity"
        readAgentTranscript={never}
        renderTranscript={() => null}
      />,
    );
    assert.match(html, /<strong>done<\/strong><span>· 12s<\/span>/);
    assert.doesNotMatch(html, /ov-state-dot run|running/);
  });

  test('a script-only workflow row shows no agent count', () => {
    const row = renderToStaticMarkup(
      <SpawnRow spawn={finished} selected={false} onOpen={() => undefined} />,
    );
    assert.match(row, /class="spawn-status" title="done">done</);
    assert.doesNotMatch(row, /agents?/);
    const tracked = renderToStaticMarkup(
      <SpawnRow
        spawn={{ ...finished, workflow: workflow(['ledger', 'timeline', 'script']) }}
        selected={false}
        onOpen={() => undefined}
      />,
    );
    assert.match(tracked, /done · 0 agents/);
  });
});

describe('PlanStrip', () => {
  const approvedPlan = {
    title: 'Swap controllers',
    markdown: '',
    version: 1,
    nativeSessionId: 'native-1',
    buildMode: 'auto-edit' as const,
    approvedAt: 5_000,
  };
  const render = (createdAt: number) =>
    renderToStaticMarkup(
      <PlanStrip
        harnessName="Claude"
        title="Swap controllers"
        modeLabel="Auto-edit"
        version={1}
        session={{
          busy: true,
          approvedPlan,
          history: [
            { _tag: 'prompt', parentToolUseId: null, text: 'go', isMeta: false, createdAt },
          ],
        }}
        onOpen={() => undefined}
      />,
    );

  test('building only during the build turn; a later busy turn stays approved', () => {
    assert.match(render(1_000), /data-working="true">building in Auto-edit</);
    const later = render(9_000);
    assert.match(later, />approved · Auto-edit</);
    assert.doesNotMatch(later, /building|data-working/);
  });
});
