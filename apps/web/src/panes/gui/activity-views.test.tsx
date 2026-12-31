import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { PendingInteractionWire, SpawnRecordWire } from '@isagi/shared/contracts';

import type { QuestionItem } from '../../lib/chat/interaction-shelf.js';
import { foldObservation, initialChatState } from '../../lib/chat/reducer.js';
import { capabilities, snapshot, text } from '../../lib/chat/test-support.js';
import { modKey } from '../../lib/platform.js';
import { AppRegistryContext, makeAppRegistry } from '../../lib/state/registry.js';
import { InteractionShelf } from './InteractionShelf.js';
import { OverviewPopover } from './OverviewPopover.js';
import { PlanShelf } from './PlanShelf.js';
import { PlanStrip } from './PlanStrip.js';
import { RightSidebar, type RightSidebarProps } from './RightSidebar.js';
import { SpawnRow } from './SpawnRow.js';
import { sidebarTargetForSpawn } from './useGuiActivity.js';
import { WorkflowVisualizer } from './WorkflowVisualizer.js';

const never = () => new Promise<never>(() => undefined);

const spawn = (overrides: Partial<SpawnRecordWire> = {}): SpawnRecordWire => ({
  id: 'task-1',
  kind: 'subagent',
  title: 'Audit drivers',
  subtitle: 'Explore',
  status: 'running',
  parentToolUseId: null,
  stretches: [{ state: 'running', startedAt: 0 }],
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
  tabs,
  script: 'const a = 1;\nawait agent("x");',
  scriptLanguage: 'javascript',
  phases: [{ index: 0, title: 'Context', kind: null }],
  agents: [],
  totalTokens: null,
  totalToolCalls: null,
  summary: null,
});

const renderSidebar = ({
  spawn: spawnRecord,
  ...overrides
}: Partial<Omit<RightSidebarProps, 'target'>> & {
  readonly spawn: SpawnRecordWire | null;
}) => {
  const chat = foldObservation(
    initialChatState,
    snapshot({ history: [text('Reading the driver', 'task-1'), text('main thread')] }),
  );
  const session = chat.session;
  assert.ok(session);
  return renderToStaticMarkup(
    <RightSidebar
      worktreeId={1}
      target={spawnRecord !== null ? sidebarTargetForSpawn(spawnRecord) : null}
      chat={chat}
      session={session}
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
      onOpenSwarmAgent={() => undefined}
      stopSwarm={never}
      readAgentTranscript={never}
      readArtifact={never}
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

  test('a shell without stop says so', () => {
    const shell = renderSidebar({
      spawn: spawn({
        kind: 'shell',
        id: 'sh',
        command: 'pnpm dev',
        outputTail: 'watching…',
        canStop: false,
      }),
    });
    assert.match(shell, /class="shell-cmd"/);
    assert.match(shell, /pnpm dev/);
    assert.match(shell, /watching…/);
    assert.match(shell, /no stop/);
  });

  test('a shell with no output still shows its command and an empty-output notice', () => {
    const running = renderSidebar({
      spawn: spawn({
        kind: 'shell',
        id: 'sh-empty',
        title: 'Start dev server',
        command: 'pnpm --filter @isagi/web dev --port 5173',
        outputTail: '',
        status: 'running',
      }),
    });
    assert.match(running, /class="shell-cmd"/);
    assert.match(running, /pnpm --filter @isagi\/web dev --port 5173/);
    assert.match(running, /class="shell-empty">No output yet\.</);
    assert.doesNotMatch(running, /class="shell-log"/);

    const done = renderSidebar({
      spawn: spawn({
        kind: 'shell',
        id: 'sh-done',
        title: 'Run quiet script',
        command: './scripts/check.sh',
        outputTail: '',
        status: 'completed',
      }),
    });
    assert.match(done, /class="shell-cmd"/);
    assert.match(done, /\.\/scripts\/check\.sh/);
    assert.match(done, /class="shell-empty">No output\.</);
    assert.doesNotMatch(done, /class="shell-log"/);

    const labelOnly = renderSidebar({
      spawn: spawn({
        kind: 'shell',
        id: 'sh-label-only',
        title: 'Run command',
        subtitle: 'Run command',
        outputTail: '',
        status: 'running',
      }),
    });
    assert.doesNotMatch(labelOnly, /class="shell-cmd"/);
    assert.match(labelOnly, /class="shell-empty">No output yet\.</);
  });

  test('closed, the panel is empty and inert', () => {
    const html = renderSidebar({ spawn: null });
    assert.match(html, /aria-hidden="true"/);
    assert.doesNotMatch(html, /side-main/);
  });

  test('sub-agent header shows color status dot, live accent, metadata strip, and collapsible prompt', () => {
    const longPrompt =
      'Inspect every driver in the runtime and compare how subagent tool calls, model capabilities, reasoning efforts, and thinking state transitions are folded across snapshots and live events so nothing diverges between main chat and the sidebar.';
    const html = renderSidebar({
      spawn: spawn({
        model: 'opus',
        effort: 'high',
        subtitle: 'Explore',
        prompt: longPrompt,
      }),
    });
    assert.match(html, /class="g-dot run"[^>]*aria-label="running"/);
    assert.match(html, /class="side-head-live">live</);
    assert.match(html, /class="side-meta-text"[^>]*>Opus · high · Explore</);
    assert.match(html, /class="user-band side-prompt"/);
    assert.match(html, /class="side-prompt-text clamped"/);
    assert.match(html, /show full prompt/);
  });

  test('sub-agent sidebar shows how long it worked, with or without a model', () => {
    const ran = [{ state: 'ended', startedAt: 0, endedAt: 95_000 }] as const;
    for (const model of ['opus', null]) {
      const html = renderSidebar({
        spawn: spawn({ status: 'completed', model, stretches: ran }),
      });
      assert.match(html, /class="side-meta-bar timed">.*class="job-time"[^>]*>1m 35s</);
    }
    const untimed = renderSidebar({
      spawn: spawn({ status: 'completed', model: null, subtitle: null, stretches: [] }),
    });
    assert.doesNotMatch(untimed, /side-meta-bar/);
  });

  test('sub-agent sidebar does not duplicate initial prompt when thread already starts with a user entry', () => {
    const chat = foldObservation(
      initialChatState,
      snapshot({
        history: [
          {
            _tag: 'prompt',
            parentToolUseId: 'task-1',
            text: 'Already in thread',
            isMeta: false,
          },
        ],
      }),
    );
    assert.ok(chat.session);
    const html = renderSidebar({
      chat,
      session: chat.session,
      spawn: spawn({ prompt: 'Already in thread' }),
    });
    assert.doesNotMatch(html, /side-prompt/);
    assert.match(html, /Already in thread/);
  });

  test('sub-agent sidebar uses ThinkingLine driven by threadThinkingStartedAt', () => {
    let chat = foldObservation(initialChatState, snapshot({ busy: true }));
    chat = foldObservation(chat, {
      _tag: 'Entry',
      entry: {
        _tag: 'thinking',
        parentToolUseId: 'task-1',
        summary: 'checking',
        startedAt: 1_500,
      },
    });
    assert.ok(chat.session);
    const live = renderSidebar({
      chat,
      session: chat.session,
      spawn: spawn({ status: 'running' }),
    });
    assert.match(live, /class="think-slot "/);
    assert.match(live, /Thinking…/);

    const done = renderSidebar({
      chat,
      session: chat.session,
      spawn: spawn({ status: 'completed' }),
    });
    assert.match(done, /class="think-slot collapsed"/);
    assert.match(done, /class="g-dot ok"[^>]*aria-label="done"/);
  });
});

describe('RightSidebar workflow Stop', () => {
  const head = (html: string) => /<div class="side-head">(.*?)<\/div>/s.exec(html)?.[1] ?? '';
  const run = (overrides: Partial<SpawnRecordWire>) =>
    renderSidebar({
      spawn: spawn({
        kind: 'workflow',
        id: 'wf-1',
        workflow: workflow(['ledger', 'timeline']),
        ...overrides,
      }),
    });

  test('a running workflow the harness can stop has Stop in its header', () => {
    assert.match(head(run({ canStop: true })), /class="shell-btn danger">.*Stop<\/button>/);
  });

  test('no Stop when the harness cannot stop it, or once it has ended', () => {
    assert.doesNotMatch(head(run({ canStop: false })), /Stop/);
    assert.doesNotMatch(head(run({ canStop: true, status: 'completed' })), /Stop/);
  });
});

describe('InteractionShelf question layouts', () => {
  const question = (overrides: Partial<QuestionItem> = {}): QuestionItem => ({
    id: 'q',
    tabLabel: 'Pick',
    question: 'Which one?',
    multiSelect: false,
    allowCustomAnswer: false,
    isSecret: false,
    options: [
      { id: 'a', label: 'Alpha', description: null, recommended: true },
      { id: 'b', label: 'Beta', description: null, recommended: false },
    ],
    ...overrides,
  });
  const render = (questions: readonly QuestionItem[], title = 'Choose') => {
    const interaction: PendingInteractionWire = {
      kind: 'question',
      requestId: 'r1',
      title,
      questions,
      requestedAt: 1,
    };
    return renderToStaticMarkup(
      <AppRegistryContext.Provider value={makeAppRegistry()}>
        <InteractionShelf
          interaction={interaction}
          capabilities={capabilities()}
          paneRef={{ current: null }}
          focused
          answer={{ requestId: 'r1', pending: false, error: null, respond: () => undefined }}
          onOpenPlan={() => undefined}
          onRequestChanges={() => undefined}
        />
      </AppRegistryContext.Provider>,
    );
  };

  test('a lone single-select question has no tabs or Submit review, only Cancel', () => {
    const html = render([question()]);
    assert.doesNotMatch(html, /wait-tabs/);
    assert.doesNotMatch(html, /Submit answers/);
    assert.match(html, /wait-head-title">Choose</);
    assert.match(html, /1–2 answer/);
    assert.match(html, />Cancel</);
    assert.doesNotMatch(html, />Submit</);
  });

  test('a lone question with no title is headed by its tab label', () => {
    assert.match(render([question()], ''), /wait-head-title">Pick</);
  });

  test('a lone multi-select question submits inline, disabled until something is picked', () => {
    const html = render([question({ multiSelect: true })]);
    assert.doesNotMatch(html, /wait-tabs/);
    assert.match(html, /<button type="button" class="wait-btn primary" disabled="">.*?Submit</);
  });

  test('a lone editor question is a prefilled textarea with ⌘↵ Submit', () => {
    const html = render([
      question({
        options: [],
        multiline: true,
        allowEmpty: true,
        defaultValue: 'line one\nline two',
        placeholder: 'Write the commit message',
      }),
    ]);
    assert.match(html, /<textarea[^>]*placeholder="Write the commit message"/);
    assert.match(html, /line one\nline two<\/textarea>/);
    assert.ok(html.includes(`${modKey}↵</kbd> Submit`));
    // Optional: Submit is enabled even though the field could be emptied.
    assert.doesNotMatch(html, /class="wait-btn primary" disabled=""/);
  });

  test('a lone required input is a one-line field whose Submit waits for text', () => {
    const html = render([question({ options: [] })]);
    assert.match(html, /<input[^>]*class="wait-free-input"/);
    assert.doesNotMatch(html, /<textarea/);
    assert.match(html, /class="wait-btn primary" disabled=""/);
    assert.match(html, /placeholder="Type your answer…"/);
  });

  test('a two-question form keeps its tabs even while only one question is visible', () => {
    const gated = question({
      id: 'detail',
      tabLabel: 'Detail',
      options: [],
      visibleWhen: [{ questionId: 'q', op: 'eq', value: 'b' }],
    });
    const html = render([question(), gated]);
    assert.match(html, /wait-tabs/);
    assert.match(html, />Pick</);
    assert.doesNotMatch(html, />Detail</);
    assert.match(html, />Submit</);
  });

  test('an older-shaped question without the new fields still renders tabs', () => {
    const html = render([question(), question({ id: 'q2', tabLabel: 'Second' })]);
    assert.match(html, />Second</);
    assert.match(html, /wait-tabs/);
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

describe('a background job shows its time in its transcript row', () => {
  const time = (overrides: Partial<SpawnRecordWire>) =>
    /<span class="job-time"[^>]*>(.*?)<\/span>/.exec(
      renderToStaticMarkup(
        <SpawnRow spawn={spawn(overrides)} selected={false} onOpen={() => undefined} />,
      ),
    )?.[1];
  const ran = [{ state: 'ended', startedAt: 0, endedAt: 95_000 }] as const;

  test('finished, for every kind', () => {
    for (const kind of ['shell', 'subagent', 'workflow'] as const) {
      assert.equal(time({ kind, status: 'completed', stretches: ran }), '1m 35s');
    }
  });

  test('running, as time so far', () => {
    const startedAt = Date.now() - 65_500;
    assert.equal(time({ stretches: [{ state: 'running', startedAt }] }), '1m 05s');
  });

  test('cut off: a minimum when its last step is known, no number when nothing is', () => {
    const cutOff = (lastSeenAt: number | null) =>
      time({
        status: 'stopped',
        stretches: [{ state: 'endUnknown', startedAt: 0, lastSeenAt }],
      });
    assert.equal(cutOff(60_000), 'at least 1m 00s');
    assert.equal(cutOff(null), undefined);
  });
});

describe('spawn status agrees across row, Overview and sidebar', () => {
  const finished = spawn({
    kind: 'workflow',
    id: 'wf-1',
    title: 'Handoff verification',
    subtitle: null,
    status: 'completed',
    stretches: [{ state: 'ended', startedAt: 0, endedAt: 12_000 }],
    workflow: workflow(['script']),
  });

  test("the sidebar header reads the spawn's status and time", () => {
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

  test('sub-agent SpawnRow shows model and effort without redundant running or done text', () => {
    const models = [
      {
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsImages: true,
      },
    ];
    const running = renderToStaticMarkup(
      <SpawnRow
        spawn={spawn({
          status: 'running',
          model: 'gemini-4-neon',
          effort: 'medium',
          subtitle: 'self',
        })}
        models={models}
        selected={false}
        onOpen={() => undefined}
      />,
    );
    assert.match(running, /class="g-dot run"[^>]*aria-label="running"/);
    assert.match(
      running,
      /class="spawn-status" title="Gemini 4 Neon · medium">Gemini 4 Neon · medium</,
    );

    const completed = renderToStaticMarkup(
      <SpawnRow
        spawn={spawn({
          status: 'completed',
          model: 'gemini-4-neon',
          effort: 'medium',
          subtitle: 'self',
        })}
        models={models}
        selected={false}
        onOpen={() => undefined}
      />,
    );
    assert.match(completed, /class="g-dot ok"[^>]*aria-label="done"/);
    assert.match(
      completed,
      /class="spawn-status" title="Gemini 4 Neon · medium">Gemini 4 Neon · medium</,
    );

    const failed = renderToStaticMarkup(
      <SpawnRow
        spawn={spawn({
          status: 'failed',
          model: 'gemini-4-neon',
          effort: 'medium',
        })}
        models={models}
        selected={false}
        onOpen={() => undefined}
      />,
    );
    assert.match(failed, /class="g-dot err"[^>]*aria-label="failed"/);
    assert.match(
      failed,
      /class="spawn-status" title="failed · Gemini 4 Neon · medium">failed · Gemini 4 Neon · medium</,
    );

    const noMeta = renderToStaticMarkup(
      <SpawnRow
        spawn={spawn({
          status: 'running',
          subtitle: null,
          model: null,
          effort: null,
        })}
        selected={false}
        onOpen={() => undefined}
      />,
    );
    assert.match(noMeta, /class="spawn-status" title="running">running</);

    const stoppedSpawn = spawn({
      status: 'stopped',
      model: 'gemini-4-neon',
      effort: 'medium',
      stretches: [{ state: 'ended', startedAt: 0, endedAt: 2_000 }],
    });
    const stoppedRow = renderToStaticMarkup(
      <SpawnRow spawn={stoppedSpawn} models={models} selected={false} onOpen={() => undefined} />,
    );
    assert.match(stoppedRow, /class="g-dot"[^>]*aria-label="stopped"/);
    assert.match(stoppedRow, /stopped · Gemini 4 Neon · medium/);

    const overviewStopped = renderToStaticMarkup(
      <OverviewPopover
        artifacts={[]}
        activeArtifactKey={null}
        onOpenArtifact={() => undefined}
        open
        spawns={[stoppedSpawn]}
        models={models}
        activeId={null}
        onToggle={() => undefined}
        onOpenSpawn={() => undefined}
      />,
    );
    assert.match(
      overviewStopped,
      /class="ov-state-dot " data-state="stopped" role="img" aria-label="stopped"/,
    );

    const allGroupsOpen = renderToStaticMarkup(
      <OverviewPopover
        artifacts={[]}
        activeArtifactKey={null}
        onOpenArtifact={() => undefined}
        open
        spawns={[
          spawn({ id: 'sub-1', kind: 'subagent', title: 'Agent' }),
          spawn({
            id: 'wf-1',
            kind: 'workflow',
            title: 'Workflow',
            workflow: workflow(['script']),
          }),
          spawn({ id: 'sh-1', kind: 'shell', title: 'Dev server' }),
        ]}
        models={models}
        activeId={null}
        onToggle={() => undefined}
        onOpenSpawn={() => undefined}
      />,
    );
    assert.equal(allGroupsOpen.match(/class="ov-group" data-open="true"/g)?.length, 3);
    assert.equal(allGroupsOpen.match(/class="ov-sec" aria-expanded="true"/g)?.length, 3);
    assert.doesNotMatch(allGroupsOpen, /data-open="false"|aria-expanded="false"|tabindex="-1"/);

    const recentOverview = renderToStaticMarkup(
      <OverviewPopover
        artifacts={[]}
        activeArtifactKey={null}
        onOpenArtifact={() => undefined}
        open
        spawns={[
          spawn({
            id: 'recent-sub',
            title: 'Researcher',
            status: 'completed',
            stretches: [
              {
                state: 'ended',
                startedAt: Date.now() - 5 * 60_000,
                endedAt: Date.now() - 3 * 60_000,
              },
            ],
          }),
          spawn({
            id: 'running-sub',
            title: 'Active worker',
            status: 'running',
            stretches: [{ state: 'running', startedAt: Date.now() - 4 * 60_000 }],
          }),
        ]}
        models={models}
        activeId={null}
        onToggle={() => undefined}
        onOpenSpawn={() => undefined}
      />,
    );
    assert.match(recentOverview, /class="ov-row-age">3m ago<\/span>/);
    assert.doesNotMatch(recentOverview, /class="ov-row-age">4m ago<\/span>/);
    const jobTimes = [...recentOverview.matchAll(/class="job-time"[^>]*>(.*?)<\/span>/g)];
    assert.equal(jobTimes.length, 1, 'only the running spawn shows how long it has worked');
    assert.match(jobTimes[0]![1]!, /^4m 0\ds$/);
    assert.match(recentOverview, /class="ov-sec-live">1 live<\/span>/);
    assert.ok(
      recentOverview.indexOf('Active worker') < recentOverview.indexOf('Researcher'),
      'running spawns render above completed spawns',
    );
    assert.doesNotMatch(recentOverview, /ov-subgroup/);

    const busyShells = renderToStaticMarkup(
      <OverviewPopover
        artifacts={[]}
        activeArtifactKey={null}
        onOpenArtifact={() => undefined}
        open
        spawns={[
          spawn({
            id: 'sh-live-old',
            kind: 'shell',
            title: 'pnpm dev',
            status: 'running',
            stretches: [{ state: 'running', startedAt: 1_000 }],
          }),
          spawn({
            id: 'sh-live-new',
            kind: 'shell',
            title: 'vitest --watch',
            status: 'running',
            stretches: [{ state: 'running', startedAt: 2_000 }],
          }),
          ...Array.from({ length: 5 }, (_, index) =>
            spawn({
              id: `sh-done-${index}`,
              kind: 'shell',
              title: `Finished shell ${index}`,
              status: index === 0 ? 'failed' : 'completed',
              stretches: [{ state: 'ended', startedAt: 100 * index, endedAt: 100 * index + 50 }],
            }),
          ),
        ]}
        models={models}
        activeId={null}
        onToggle={() => undefined}
        onOpenSpawn={() => undefined}
      />,
    );
    assert.match(busyShells, /class="ov-sec-live">2 live<\/span>/);
    assert.ok(busyShells.indexOf('vitest --watch') < busyShells.indexOf('pnpm dev'));
    assert.match(busyShells, /class="ov-subgroup" data-open="false"/);
    assert.match(
      busyShells,
      />Finished<\/span><span class="ov-subsec-failed">1 failed<\/span><span class="ov-subsec-count">5<\/span>/,
    );
    assert.doesNotMatch(busyShells, /Finished shell 0/);

    const emptyChat = foldObservation(initialChatState, snapshot({ history: [] }));
    const runningEmptySidebar = renderSidebar({
      spawn: spawn({ id: 'empty-sub', status: 'running', prompt: null, entries: [] }),
      chat: emptyChat,
      session: emptyChat.session!,
    });
    assert.match(runningEmptySidebar, /class="think-slot\s*"/);
    assert.doesNotMatch(runningEmptySidebar, /think-slot collapsed/);
    assert.match(runningEmptySidebar, /Thinking…/);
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
