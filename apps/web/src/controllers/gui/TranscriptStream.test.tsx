import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { ChatSession, ChatState, TranscriptExtra } from '../../lib/chat/reducer.js';
import { prompt, toolCall, toolResult } from '../../lib/chat/test-support.js';
import { activeChecklist, composerStatus, transcriptItems } from '../../lib/chat/transcript.js';
import { LiveStatusBar } from './LiveStatusBar.js';
import { TranscriptRow, TranscriptStream } from './TranscriptStream.js';

const sessionStub = {
  sessionId: 's1',
  busy: false,
  backgroundTasks: 0,
  history: [],
  queuedPrompts: [],
  capabilities: {
    harness: 'antigravity',
    protocolLabel: 'agy ACP',
    models: [],
    optionGroups: [],
    plan: { supported: false, applies: 'next-turn' },
    supportsSteer: false,
    supportsInterrupt: true,
    supportsImages: true,
    skills: [],
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  settings: {
    model: null,
    effort: null,
    options: {},
    effectiveOptions: {},
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  },
  context: null,
  sessionCostUsd: null,
  cacheHitRate: null,
  activeInteraction: null,
  approvedPlan: null,
  spawns: [],
  streaming: new Map(),
  thinkingStartedAt: null,
  threadThinkingStartedAt: {},
  backgroundTasksStartedAt: null,
} as unknown as ChatSession;

describe('activeChecklist and main-thread transcript suppression', () => {
  const makeState = (history: ChatSession['history']): ChatState => ({
    session: { ...sessionStub, history },
    streaming: {},
    streamingTools: {},
    extras: [],
    compactionRun: null,
    liveCompactionIds: [],
    toolOutput: {},
    nextLocalId: 1,
    revision: 1,
  });

  test('docks the current turn checklist and omits it from inline transcript items', () => {
    const state = makeState([
      { _tag: 'prompt', parentToolUseId: null, text: 'First turn', isMeta: false },
      {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [{ state: 'done', title: 'Old task' }],
      },
      { _tag: 'prompt', parentToolUseId: null, text: 'Second turn', isMeta: false },
      {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [
          { state: 'in_progress', title: 'Current task' },
          { state: 'pending', title: 'Next' },
        ],
      },
      { _tag: 'status', parentToolUseId: null, text: 'Retrying request.' },
    ]);

    assert.deepEqual(activeChecklist(state)?.steps, [
      { state: 'in_progress', title: 'Current task' },
      { state: 'pending', title: 'Next' },
    ]);

    const items = transcriptItems(state);
    const statuses = items.filter((item) => item.kind === 'status');
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0]?.text, 'Retrying request.');
  });

  test('clears a completed activeChecklist when a newer user prompt has no task updates yet', () => {
    const state = makeState([
      { _tag: 'prompt', parentToolUseId: null, text: 'First turn', isMeta: false },
      {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [{ state: 'done', title: 'Old task' }],
      },
      { _tag: 'prompt', parentToolUseId: null, text: 'Second turn', isMeta: false },
    ]);
    assert.equal(activeChecklist(state), null);
  });

  test('carries an incomplete activeChecklist forward across a newer user prompt', () => {
    const state = makeState([
      { _tag: 'prompt', parentToolUseId: null, text: 'First turn', isMeta: false },
      {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [{ state: 'in_progress', title: 'Unfinished task' }],
      },
      { _tag: 'prompt', parentToolUseId: null, text: 'Second turn', isMeta: false },
    ]);
    assert.deepEqual(activeChecklist(state)?.steps, [
      { state: 'in_progress', title: 'Unfinished task' },
    ]);
  });
});

describe('TranscriptRow status and checklist rendering', () => {
  test('renders typed checklist items as a structured step list with sr-only states', () => {
    const markup = renderToStaticMarkup(
      <TranscriptRow
        item={{
          kind: 'checklist',
          key: 's-1',
          steps: [
            { state: 'done', title: 'Update copy' },
            { state: 'in_progress', title: 'Wire Escape' },
            { state: 'pending', title: 'Verify' },
          ],
          createdAt: null,
        }}
        session={sessionStub}
        harnessName="Antigravity"
        renderSpawn={undefined}
      />,
    );
    assert.match(markup, /class="gutter step-block"/);
    assert.match(markup, /data-step-state="done"/);
    assert.match(markup, /data-step-state="in_progress"/);
    assert.match(markup, /data-step-state="pending"/);
    assert.match(markup, /In progress: /);
    assert.doesNotMatch(markup, /\[in_progress\]/);
    assert.doesNotMatch(markup, /↻/);
  });

  test('renders ordinary info status notes with the calm dot glyph instead of ↻', () => {
    const markup = renderToStaticMarkup(
      <TranscriptRow
        item={{ kind: 'status', key: 's-2', text: 'Compacting conversation…', createdAt: null }}
        session={sessionStub}
        harnessName="Antigravity"
        renderSpawn={undefined}
      />,
    );
    assert.match(markup, /note-info/);
    assert.match(markup, /◦/);
    assert.doesNotMatch(markup, /↻/);
  });

  test('renders user prompts verbatim without Markdown rewriting while keeping skill pills inline', () => {
    const markup = renderToStaticMarkup(
      <TranscriptRow
        item={{
          kind: 'user',
          key: 'u-1',
          promptId: 'u-1',
          text: 'Fix src/**/*.ts and __init__.py\n\n- Check **edge cases**\n- Escape <script>alert(1)</script>',
          skills: ['/review'],
          attachments: [],
          delivery: 'steer',
          skippedPrompt: false,
          createdAt: null,
        }}
        session={sessionStub}
        harnessName="Antigravity"
        renderSpawn={undefined}
      />,
    );
    assert.match(markup, /class="user-band"/);
    assert.doesNotMatch(markup, /delivery-steered/);
    assert.doesNotMatch(markup, /delivery-queued/);
    assert.match(markup, /class="skill-inline">\/review<\/span>/);
    assert.doesNotMatch(markup, /<div class="md">/);
    assert.match(
      markup,
      /Fix src\/\*\*\/\*\.ts and __init__\.py\n\n- Check \*\*edge cases\*\*\n- Escape &lt;script&gt;alert\(1\)&lt;\/script&gt;/,
    );
    assert.doesNotMatch(markup, /<strong>/);
    assert.doesNotMatch(markup, /<script>/);
    // Steered prompts still expose Copy but never Edit from here.
    assert.match(markup, /aria-label="Copy message"/);
    assert.doesNotMatch(markup, /aria-label="Edit from here"/);
  });

  test('renders Edit from here only on eligible turn-opening user prompts when rewind is enabled', () => {
    const markup = renderToStaticMarkup(
      <TranscriptRow
        item={{
          kind: 'user',
          key: 'u-2',
          promptId: 'p-2',
          text: 'Rewindable turn',
          skills: [],
          attachments: [],
          delivery: 'send',
          skippedPrompt: false,
          createdAt: Date.now(),
        }}
        session={sessionStub}
        harnessName="Claude Code"
        renderSpawn={undefined}
        canRewind
        onRewindSelect={() => undefined}
      />,
    );
    assert.match(markup, /aria-label="Edit from here"/);
    assert.match(markup, /aria-label="Copy message"/);
    assert.match(markup, /class="msg-time"/);
  });
});

describe('TranscriptRow notices and plan markers read the option groups', () => {
  const groupedSession = {
    ...sessionStub,
    capabilities: {
      ...sessionStub.capabilities,
      optionGroups: [
        {
          key: 'agent',
          widget: 'picker',
          label: 'Agent',
          applies: 'next-turn',
          rememberLastUsed: false,
          options: [
            {
              id: 'auto',
              label: 'Autopilot agent',
              description: '',
              tone: 'neutral',
              applies: 'next-turn',
              isHarnessDefault: true,
              available: true,
              disabledReason: null,
            },
          ],
        },
        {
          key: 'approvalMode',
          widget: 'picker',
          label: 'Approval Mode',
          applies: 'now',
          rememberLastUsed: true,
          options: [
            {
              id: 'auto',
              label: 'Auto',
              description: '',
              tone: 'caution',
              applies: 'now',
              isHarnessDefault: false,
              available: true,
              disabledReason: null,
            },
          ],
        },
      ],
    },
    settings: {
      ...sessionStub.settings,
      options: { approvalMode: 'auto', agent: 'auto' },
      effectiveOptions: { approvalMode: 'auto' },
    },
  } as unknown as ChatSession;

  const renderExtra = (extra: TranscriptExtra) =>
    renderToStaticMarkup(
      <TranscriptRow
        item={{ kind: 'extra', key: extra.id, extra }}
        session={groupedSession}
        harnessName="Claude Code"
        renderSpawn={undefined}
      />,
    );

  test('a refused approval mode names the mode from the approvalMode group only', () => {
    const markup = renderExtra({
      kind: 'notice',
      id: 'n1',
      tone: 'warn',
      code: 'approval_mode_refused',
      text: 'refused',
      at: 1,
    });
    assert.match(markup, /didn&#x27;t take that approval mode · running in Auto</);
  });

  test('an option fallback gets its own line, the runtime text as the diagnostic', () => {
    const markup = renderExtra({
      kind: 'notice',
      id: 'n2',
      tone: 'warn',
      code: 'option_fallback',
      text: 'agent "ghost" is not offered',
      at: 1,
    });
    assert.match(
      markup,
      /Claude Code didn&#x27;t offer a starting option you chose · using its default\./,
    );
    assert.match(markup, /option_fallback · agent &quot;ghost&quot; is not offered/);
  });

  test('an approved plan names its build mode from the first group that offers it', () => {
    const markup = renderExtra({
      kind: 'planApproved',
      id: 'p1',
      plan: {
        title: 'Plan',
        markdown: '# Plan',
        version: 1,
        nativeSessionId: 'n',
        buildMode: 'auto',
        approvedAt: 1,
      },
    });
    assert.match(markup, /building in Autopilot agent/);
    const unknown = renderExtra({
      kind: 'planApproved',
      id: 'p2',
      plan: {
        title: 'Plan',
        markdown: '# Plan',
        version: 1,
        nativeSessionId: 'n',
        buildMode: 'ship-it',
        approvedAt: 1,
      },
    });
    assert.match(unknown, /building in ship-it/);
  });
});

describe('TranscriptStream thinking indicator', () => {
  const makeState = (
    overrides: Partial<ChatSession>,
    streaming: ChatState['streaming'] = {},
    streamingTools: ChatState['streamingTools'] = {},
  ): ChatState => ({
    session: { ...sessionStub, ...overrides },
    streaming,
    streamingTools,
    extras: [],
    compactionRun: null,
    liveCompactionIds: [],
    toolOutput: {},
    nextLocalId: 1,
    revision: 1,
  });

  const renderStream = (
    overrides: Partial<ChatSession>,
    streaming: ChatState['streaming'] = {},
    streamingTools: ChatState['streamingTools'] = {},
  ) => {
    const state = makeState(overrides, streaming, streamingTools);
    return renderToStaticMarkup(
      <TranscriptStream
        state={state}
        items={transcriptItems(state)}
        harnessName="Antigravity"
        outbox={[]}
        onKeepAsDraft={() => undefined}
      />,
    );
  };

  const renderLiveBar = (
    overrides: Partial<ChatSession>,
    streaming: ChatState['streaming'] = {},
    streamingTools: ChatState['streamingTools'] = {},
    dockTier: 0 | 1 | 2 = 0,
    supportsInterrupt = true,
  ) => {
    const state = makeState(overrides, streaming, streamingTools);
    const items = transcriptItems(state);
    return renderToStaticMarkup(
      <LiveStatusBar
        status={composerStatus(state.session!, items)}
        dockTier={dockTier}
        supportsInterrupt={supportsInterrupt}
      />,
    );
  };

  test('main transcript never renders inline ThinkingLine; LiveStatusBar owns thinking, tools, replies, and idle collapse', () => {
    const explicitThinkingStream = renderStream({
      busy: true,
      thinkingStartedAt: 1,
      history: [{ _tag: 'prompt', parentToolUseId: null, text: 'Check files', isMeta: false }],
    });
    assert.doesNotMatch(explicitThinkingStream, /think-slot/);

    const explicitBar = renderLiveBar({
      busy: true,
      thinkingStartedAt: 1,
      history: [{ _tag: 'prompt', parentToolUseId: null, text: 'Check files', isMeta: false }],
    });
    assert.doesNotMatch(explicitBar, /live-bar-wrap is-idle/);
    assert.match(explicitBar, /prism-bloom/);
    assert.match(explicitBar, /esc to interrupt/);

    // Busy between finished tools keeps the tool group settled-looking (not shimmering) while LiveStatusBar stays active.
    const busyAfterTools = renderStream({
      busy: true,
      history: [
        { _tag: 'prompt', parentToolUseId: null, text: 'Check files', isMeta: false },
        {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId: 't1',
          name: 'Read',
          input: '{}',
          truncated: false,
          category: 'explore',
          summary: 'Read a.ts',
          startedAt: 1,
        },
        {
          _tag: 'toolResult',
          parentToolUseId: null,
          toolUseId: 't1',
          content: 'ok',
          truncated: false,
          isError: false,
          finishedAt: 2,
        },
      ],
    });
    assert.doesNotMatch(busyAfterTools, /think-slot/);
    assert.doesNotMatch(busyAfterTools, /class="shimmer"[^>]*>Exploring/);
    assert.doesNotMatch(busyAfterTools, /odo active/);

    // While a tool is streaming arguments, it renders with a hollow purple outline and LiveStatusBar shows it.
    const streamingToolsMap = {
      '': [
        {
          toolUseId: 't-stream',
          name: 'Bash',
          category: 'cmd' as const,
          summary: 'pnpm test',
          input: '{"command":"pnpm test"}',
          startedAt: 1,
        },
      ],
    };
    const busyStreamingTool = renderStream(
      {
        busy: true,
        history: [{ _tag: 'prompt', parentToolUseId: null, text: 'Run tests', isMeta: false }],
      },
      {},
      streamingToolsMap,
    );
    assert.doesNotMatch(busyStreamingTool, /think-slot/);
    assert.match(busyStreamingTool, /g-dot streaming/);
    assert.match(busyStreamingTool, />○</);
    assert.doesNotMatch(busyStreamingTool, /odo active/);

    const streamingToolBar = renderLiveBar(
      {
        busy: true,
        history: [{ _tag: 'prompt', parentToolUseId: null, text: 'Run tests', isMeta: false }],
      },
      {},
      streamingToolsMap,
    );
    assert.match(streamingToolBar, /Running · pnpm test/);

    // While streaming a reply, LiveStatusBar shows Writing reply…; when idle, it collapses.
    const replyBar = renderLiveBar({ busy: true }, { '': 'Here is the answer' });
    assert.doesNotMatch(replyBar, /live-bar-wrap is-idle/);
    assert.match(replyBar, /Writing reply…/);

    const idleBar = renderLiveBar({ busy: false });
    assert.match(idleBar, /live-bar-wrap is-idle/);
  });

  test('LiveStatusBar shows unified background job status (Waiting on …) instead of an inline transcript row', () => {
    const withShell = renderLiveBar({
      busy: true,
      spawns: [
        {
          id: 'shell-1',
          kind: 'shell',
          title: 'pnpm dev',
          subtitle: 'pnpm dev',
          status: 'running',
          parentToolUseId: null,
          stretches: [{ state: 'running', startedAt: 1 }],
          canReply: false,
          canStop: true,
        },
      ],
    });
    assert.doesNotMatch(withShell, /live-bar-wrap is-idle/);
    assert.match(withShell, /Waiting on 1 command · pnpm dev…/);

    const withCount = renderLiveBar({ busy: true, backgroundTasks: 2 });
    assert.match(withCount, /Waiting on 2 background jobs…/);

    const withMixed = renderLiveBar({
      busy: true,
      backgroundTasks: 4,
      backgroundTasksByKind: { shell: 1, subagent: 3 },
    });
    assert.match(withMixed, /Waiting on 1 command and 3 agents…/);
  });

  test('keeps a command group purple/live and reports the running command in LiveStatusBar when a reply follows', () => {
    const overrides: Partial<ChatSession> = {
      busy: true,
      history: [
        { _tag: 'prompt', parentToolUseId: null, text: 'Run check', isMeta: false },
        {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId: 'cmd-1',
          name: 'run_command',
          input: '{"CommandLine":"pnpm check"}',
          truncated: false,
          category: 'cmd',
          summary: 'pnpm check',
          startedAt: 1,
        },
        {
          _tag: 'text',
          parentToolUseId: null,
          text: 'Running pnpm check across the workspace.',
        },
      ],
    };
    const markup = renderStream(overrides);
    assert.match(markup, /class="g-dot run" style="line-height:30px"/);
    assert.doesNotMatch(markup, /class="g-dot ok" style="line-height:30px"/);
    assert.match(markup, />live<\/span>/);

    const bar = renderLiveBar(overrides);
    assert.doesNotMatch(bar, /live-bar-wrap is-idle/);
    assert.match(bar, /Running · pnpm check/);
  });

  test('does not keep a dropped call from an earlier turn live during a later busy turn', () => {
    const overrides: Partial<ChatSession> = {
      busy: true,
      history: [
        { _tag: 'prompt', parentToolUseId: null, text: 'First turn', isMeta: false },
        {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId: 'stale-cmd',
          name: 'run_command',
          input: '{"CommandLine":"old cmd"}',
          truncated: false,
          category: 'cmd',
          summary: 'old cmd',
          startedAt: 1,
        },
        { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
        { _tag: 'prompt', parentToolUseId: null, text: 'Second turn', isMeta: false },
      ],
    };
    const markup = renderStream(overrides);
    assert.doesNotMatch(markup, />live<\/span>/);
    assert.doesNotMatch(markup, /class="g-dot ok"/);
    assert.doesNotMatch(markup, />✓<\/span>/);
    assert.match(markup, />–<\/span>/);

    const bar = renderLiveBar(overrides);
    assert.doesNotMatch(bar, /Running · old cmd/);
    assert.doesNotMatch(bar, /live-bar-wrap is-idle/);
  });

  test('renders skill tool category with Skills label and violet odo.skill badge', () => {
    const settled = renderStream({
      busy: false,
      history: [
        { _tag: 'prompt', parentToolUseId: null, text: 'Use a skill', isMeta: false },
        {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId: 'sk-1',
          name: 'Skill',
          input: '{"skill":"design-system"}',
          truncated: false,
          category: 'skill',
          summary: 'design-system',
          startedAt: 1,
        },
        {
          _tag: 'toolResult',
          parentToolUseId: null,
          toolUseId: 'sk-1',
          content: 'ok',
          truncated: false,
          isError: false,
          finishedAt: 2,
        },
      ],
    });
    assert.match(settled, />Skills</);
    assert.match(settled, /class="odo skill"/);

    const active = renderStream({
      busy: true,
      history: [
        { _tag: 'prompt', parentToolUseId: null, text: 'Use a skill', isMeta: false },
        {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId: 'sk-2',
          name: 'Skill',
          input: '{"skill":"design-system"}',
          truncated: false,
          category: 'skill',
          summary: 'design-system',
          startedAt: 1,
        },
      ],
    });
    assert.match(active, />Loading skill</);
    assert.match(active, /class="odo skill active"/);
  });

  test('renders one unified tool list with hidden rows above the 3-row live conveyor and no duplicate rows', () => {
    const history: ChatSession['history'] = [
      { _tag: 'prompt', parentToolUseId: null, text: 'Run 5 commands', isMeta: false },
      ...(['c1', 'c2', 'c3', 'c4', 'c5'] as const).flatMap((id) => [
        {
          _tag: 'toolCall' as const,
          parentToolUseId: null,
          toolUseId: id,
          name: 'Bash',
          input: `{"command":"echo ${id}"}`,
          truncated: false,
          category: 'cmd' as const,
          summary: `echo ${id}`,
          startedAt: 1,
        },
        ...(id === 'c5'
          ? []
          : [
              {
                _tag: 'toolResult' as const,
                parentToolUseId: null,
                toolUseId: id,
                content: id,
                truncated: false,
                isError: false,
                finishedAt: 2,
              },
            ]),
      ]),
    ];
    const html = renderStream({ busy: true, history });
    // Extract the `.medium-only` section to assert its unified list structure.
    const mediumStart = html.indexOf('class="medium-only"');
    const highStart = html.indexOf('class="high-only"');
    assert.ok(mediumStart >= 0 && highStart > mediumStart);
    const mediumHtml = html.slice(mediumStart, highStart);

    // Earlier 2 rows live inside `.tool-hidden-wrap` above the 3 tail rows; each command appears once.
    assert.match(mediumHtml, /class="tool-hidden-wrap"/);
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) {
      const matches = mediumHtml.match(new RegExp(`echo ${id}`, 'g')) ?? [];
      assert.equal(matches.length, 1, `expected echo ${id} once in unified medium list`);
    }
    const tailStart = mediumHtml.indexOf('t-item conveyor-in');
    assert.ok(tailStart > mediumHtml.indexOf('class="tool-hidden-wrap"'));
    assert.ok(mediumHtml.indexOf('echo c1') < tailStart);
    assert.ok(mediumHtml.indexOf('echo c2') < tailStart);
    assert.ok(mediumHtml.indexOf('echo c3') > tailStart);
    assert.match(mediumHtml, /t-item conveyor-in age-2/);
    assert.match(mediumHtml, /t-item conveyor-in age-1/);
    assert.doesNotMatch(mediumHtml, /acc-caret|t-caret/);
  });

  test('LiveStatusBar anchors total turn elapsed time to runtime timestamps across separate mounts and sets dockTier', () => {
    const now = Date.now();
    const sessionInput: Partial<ChatSession> = {
      busy: true,
      history: [
        {
          _tag: 'prompt',
          parentToolUseId: null,
          text: 'Build',
          isMeta: false,
          createdAt: now - 41_000,
        },
        {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId: 't-build',
          name: 'Bash',
          input: '{"command":"pnpm build"}',
          truncated: false,
          category: 'cmd',
          summary: 'pnpm build',
          startedAt: now - 40_000,
        },
        {
          _tag: 'text',
          parentToolUseId: null,
          text: 'Building…',
          createdAt: now - 39_000,
        },
      ],
    };
    const firstMount = renderLiveBar(sessionInput, {}, {}, 2, true);
    const secondMount = renderLiveBar(sessionInput, {}, {}, 2, false);
    assert.match(firstMount, /data-dock-tier="2"/);
    assert.match(firstMount, /esc to interrupt/);
    assert.doesNotMatch(secondMount, /esc to interrupt/);
    const firstMatch = firstMount.match(/<span class="live-elapsed">([^<]*)<\/span>/);
    const secondMatch = secondMount.match(/<span class="live-elapsed">([^<]*)<\/span>/);
    assert.ok(firstMatch && Number.parseFloat(firstMatch[1]!) >= 40);
    assert.ok(secondMatch && Number.parseFloat(secondMatch[1]!) >= 40);

    const noTimestamp = renderLiveBar({
      busy: true,
      history: [{ _tag: 'prompt', parentToolUseId: null, text: 'Wait', isMeta: false }],
    });
    assert.doesNotMatch(noTimestamp, /live-bar-wrap is-idle/);
    assert.doesNotMatch(noTimestamp, /live-elapsed/);
  });

  test('renders settled turn duration inside hover .msg-meta on the final reply', () => {
    const markup = renderStream({
      busy: false,
      history: [
        {
          _tag: 'prompt',
          parentToolUseId: null,
          text: 'Fix bounce',
          isMeta: false,
          createdAt: 100_000,
        },
        {
          _tag: 'text',
          parentToolUseId: null,
          text: 'Done.',
          createdAt: 112_400,
        },
        {
          _tag: 'turnEnd',
          parentToolUseId: null,
          outcome: 'success',
          createdAt: 112_600,
        },
      ],
    });
    assert.match(markup, /class="msg-dur">Worked for 13s<\/span>/);
  });

  test('tool group dot reflects the latest tool call status once no tools are active', () => {
    const failedThenOk = renderStream({
      busy: false,
      history: [
        prompt('Run checks'),
        toolCall('t1', 'cmd', 1),
        toolResult('t1', true, 2),
        toolCall('t2', 'explore', 3),
        toolResult('t2', false, 4),
      ],
    });
    assert.match(failedThenOk, /class="g-dot ok" style="line-height:30px"/);
    assert.doesNotMatch(failedThenOk, /class="g-dot err" style="line-height:30px"/);
    assert.match(failedThenOk, /1 failed/);

    const okThenFailed = renderStream({
      busy: false,
      history: [
        prompt('Run checks'),
        toolCall('t1', 'cmd', 1),
        toolResult('t1', false, 2),
        toolCall('t2', 'cmd', 3),
        toolResult('t2', true, 4),
      ],
    });
    assert.match(okThenFailed, /class="g-dot err" style="line-height:30px"/);

    const failedThenUnfinished = renderStream({
      busy: false,
      history: [
        prompt('Run checks'),
        toolCall('t1', 'cmd', 1),
        toolResult('t1', true, 2),
        toolCall('t2', 'cmd', 3),
      ],
    });
    assert.match(failedThenUnfinished, /class="g-dot " style="line-height:30px"/);
    assert.doesNotMatch(failedThenUnfinished, /class="g-dot (err|ok)" style="line-height:30px"/);

    const earlierStillRunning = renderStream({
      busy: true,
      history: [
        prompt('Run in parallel'),
        toolCall('t1', 'cmd', 1),
        toolCall('t2', 'explore', 2),
        toolResult('t2', false, 3),
      ],
    });
    assert.match(earlierStillRunning, /class="g-dot run" style="line-height:30px"/);
  });

  test('renders compaction notice codes using dedicated noticeCopy lines', () => {
    const state: ChatState = {
      ...makeState({ busy: false, history: [] }),
      extras: [
        {
          anchor: 0,
          extra: {
            kind: 'notice',
            id: 'n1',
            tone: 'info',
            code: 'compaction_nothing_to_compact',
            text: '',
            at: 100,
          },
        },
        {
          anchor: 0,
          extra: {
            kind: 'notice',
            id: 'n2',
            tone: 'warn',
            code: 'compaction_failed',
            text: '',
            at: 200,
          },
        },
        {
          anchor: 0,
          extra: {
            kind: 'notice',
            id: 'n3',
            tone: 'info',
            code: 'compaction_interrupted',
            text: '',
            at: 300,
          },
        },
      ],
    };
    const html = renderToStaticMarkup(
      <TranscriptStream
        state={state}
        items={transcriptItems(state)}
        harnessName="OpenCode"
        outbox={[]}
        onKeepAsDraft={() => undefined}
      />,
    );
    assert.match(html, /Nothing to compact yet\./);
    assert.match(html, /couldn&#x27;t compact this conversation\. Nothing changed\./);
    assert.match(html, /Compaction stopped\. Nothing changed\./);
    assert.doesNotMatch(html, /reported a problem\./);
  });
});

describe('rewind dimming', () => {
  const state: ChatState = {
    session: {
      ...sessionStub,
      history: [
        { _tag: 'prompt', parentToolUseId: null, text: 'No id', isMeta: false },
        {
          _tag: 'prompt',
          parentToolUseId: null,
          text: 'Steered',
          isMeta: false,
          id: 'steered',
          delivery: 'steer',
        },
        { _tag: 'prompt', parentToolUseId: null, text: 'Target', isMeta: false, id: 'target' },
        { _tag: 'prompt', parentToolUseId: null, text: 'Later', isMeta: false, id: 'later' },
      ],
    },
    streaming: {},
    streamingTools: {},
    extras: [],
    compactionRun: null,
    liveCompactionIds: [],
    toolOutput: {},
    nextLocalId: 1,
    revision: 1,
  };
  const dimmed = (firstRemoved: string | null) =>
    renderToStaticMarkup(
      <TranscriptStream
        state={state}
        items={transcriptItems(state)}
        harnessName="Antigravity"
        outbox={[]}
        onKeepAsDraft={() => undefined}
        renderSpawn={() => null}
        renderSwarm={() => null}
        rewindTargetPromptId="target"
        rewindFirstRemovedPromptId={firstRemoved}
      />,
    )
      .split('transcript-row-slot')
      .slice(1)
      .map((row) => row.startsWith(' transcript-discard-preview'));

  test('dims from the first prompt to go, steers included, and keeps the target bright', () => {
    assert.deepEqual(dimmed('steered'), [false, true, false, true]);
    assert.deepEqual(dimmed('target'), [false, false, false, true]);
  });

  test('dims only what follows the target until the first prompt to go is known', () => {
    assert.deepEqual(dimmed(null), [false, false, false, true]);
  });
});
