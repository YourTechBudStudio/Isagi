import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { ChatSession, ChatState } from '../../lib/chat/reducer.js';
import { activeChecklist, transcriptItems } from '../../lib/chat/transcript.js';
import { TranscriptRow, TranscriptStream } from './TranscriptStream.js';

const sessionStub = {
  sessionId: 's1',
  busy: false,
  backgroundTasks: 0,
  history: [],
  capabilities: {
    harness: 'antigravity',
    protocolLabel: 'agy ACP',
    models: [],
    approvalModes: [],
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
    approvalMode: null,
    effectiveApprovalMode: null,
    pendingApprovalMode: null,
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
} as unknown as ChatSession;

describe('activeChecklist and main-thread transcript suppression', () => {
  const makeState = (history: ChatSession['history']): ChatState => ({
    session: { ...sessionStub, history },
    streaming: {},
    extras: [],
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
      { _tag: 'status', parentToolUseId: null, text: 'Context compacted.' },
    ]);

    assert.deepEqual(activeChecklist(state)?.steps, [
      { state: 'in_progress', title: 'Current task' },
      { state: 'pending', title: 'Next' },
    ]);

    const items = transcriptItems(state);
    const statuses = items.filter((item) => item.kind === 'status');
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0]?.text, 'Context compacted.');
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
        }}
        session={sessionStub}
        harness="antigravity"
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
        item={{ kind: 'status', key: 's-2', text: 'Compacting conversation…' }}
        session={sessionStub}
        harness="antigravity"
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
        harness="antigravity"
        harnessName="Antigravity"
        renderSpawn={undefined}
      />,
    );
    assert.match(markup, /class="user-band"/);
    assert.match(markup, /delivery-steered/);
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
        harness="claude"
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

describe('TranscriptStream thinking indicator', () => {
  const renderStream = (
    overrides: Partial<ChatSession>,
    streaming: ChatState['streaming'] = {},
  ) => {
    const state: ChatState = {
      session: { ...sessionStub, ...overrides },
      streaming,
      extras: [],
      toolOutput: {},
      nextLocalId: 1,
      revision: 1,
    };
    return renderToStaticMarkup(
      <TranscriptStream
        state={state}
        items={transcriptItems(state)}
        harness="antigravity"
        harnessName="Antigravity"
        outbox={[]}
        onKeepAsDraft={() => undefined}
      />,
    );
  };

  test('shows Thinking… only when an explicit thinking event is active', () => {
    const explicitThinking = renderStream({
      busy: true,
      thinkingStartedAt: 1,
      history: [{ _tag: 'prompt', parentToolUseId: null, text: 'Check files', isMeta: false }],
    });
    assert.doesNotMatch(explicitThinking, /think-slot collapsed/);
    assert.match(explicitThinking, /Thinking…/);

    // Busy without an active thinking event stays collapsed (including after tools finish).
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
    assert.match(busyAfterTools, /think-slot collapsed/);

    // While a tool is still running, Thinking… stays collapsed.
    const busyRunningTool = renderStream({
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
      ],
    });
    assert.match(busyRunningTool, /think-slot collapsed/);

    // While streaming a reply or idle, Thinking… stays collapsed.
    const streamingReply = renderStream({ busy: true }, { '': 'Here is the answer' });
    assert.match(streamingReply, /think-slot collapsed/);
    assert.match(renderStream({ busy: false }), /think-slot collapsed/);
  });

  test('shows background job status instead of Thinking… when a background job is running', () => {
    const withShell = renderStream({
      busy: true,
      spawns: [
        {
          id: 'shell-1',
          kind: 'shell',
          title: 'pnpm dev',
          subtitle: 'pnpm dev',
          status: 'running',
          parentToolUseId: null,
          startedAt: 1,
          endedAt: null,
          canReply: false,
          canStop: true,
        },
      ],
    });
    assert.doesNotMatch(withShell, /think-slot collapsed/);
    assert.match(withShell, /Running in background · pnpm dev…/);
    assert.doesNotMatch(withShell, /Thinking…/);

    const withCount = renderStream({ busy: true, backgroundTasks: 2 });
    assert.doesNotMatch(withCount, /think-slot collapsed/);
    assert.match(withCount, /2 background jobs running…/);
    assert.doesNotMatch(withCount, /Thinking…/);
  });

  test('keeps a command group purple/live and shows a bottom running line when a reply follows a still-running command', () => {
    const markup = renderStream({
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
    });
    // The Commands group dot stays purple (`run`) and shows `live`, not green (`ok`).
    assert.match(markup, /class="g-dot run" style="line-height:34px"/);
    assert.doesNotMatch(markup, /class="g-dot ok" style="line-height:34px"/);
    assert.match(markup, />live<\/span>/);
    // And the bottom status line shows the still-running command beneath the reply.
    assert.doesNotMatch(markup, /think-slot collapsed/);
    assert.match(markup, /Running · pnpm check/);
  });

  test('does not keep a dropped call from an earlier turn live during a later busy turn', () => {
    const markup = renderStream({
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
    });
    assert.doesNotMatch(markup, />live<\/span>/);
    assert.doesNotMatch(markup, /class="g-dot ok"/);
    assert.doesNotMatch(markup, />✓<\/span>/);
    assert.match(markup, />–<\/span>/);
    assert.doesNotMatch(markup, /Running · old cmd/);
    assert.match(markup, /think-slot collapsed/);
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
});
