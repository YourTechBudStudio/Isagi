import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { LiveSdkEntryWire } from '@isagi/shared/contracts';

import { renderMarkdown } from '../../lib/chat/markdown.js';
import { splitMentions } from '../../lib/chat/mentions.js';
import { foldObservation, initialChatState } from '../../lib/chat/reducer.js';
import { snapshot, toolCall, toolResult } from '../../lib/chat/test-support.js';
import { entryItems, formatDuration, formatWholeSeconds } from '../../lib/chat/transcript.js';
import { OverviewPopover } from './OverviewPopover.js';
import { SidebarTranscript } from './sidebar-parts.js';
import {
  listedAgents,
  messagePreview,
  rowAgents,
  swarmCounts,
  type SwarmAgent,
  type SwarmView,
} from './swarm-model.js';
import { SwarmAgentLog } from './SwarmAgentLog.js';
import { SwarmPanel } from './SwarmPanel.js';
import { SwarmRow } from './SwarmRow.js';

const agent = (
  name: string,
  state: SwarmAgent['state'] = 'waiting',
  overrides: Partial<SwarmAgent> = {},
): SwarmAgent => ({
  name,
  conversationId: `conv-${name}`,
  role: 'agent',
  job: null,
  model: null,
  state,
  startedAt: null,
  briefSeq: null,
  workingSince: null,
  ...overrides,
});
const monitor = agent('monitor', 'waiting', { role: 'monitor' });
const swarm = (overrides: Partial<SwarmView> = {}): SwarmView => ({
  title: 'Ledger',
  status: 'live',
  members: [agent('api', 'working'), agent('ui'), monitor],
  messages: [{ seq: 6, author: 'api', text: '@ui **Ready**, see `routes.ts`', at: 0 }],
  ...overrides,
});
const noop = () => undefined;

describe('swarm model', () => {
  test('counts leave out helpers, and removed agents from the total', () => {
    assert.deepEqual(
      swarmCounts([agent('a', 'working'), agent('b'), agent('c', 'removed'), monitor]),
      { agents: 2, working: 1, waiting: 1, removed: 1 },
    );
  });

  test('removed agents are listed last', () => {
    const listed = listedAgents([agent('a', 'removed'), agent('b'), agent('c', 'working')]);
    assert.deepEqual(
      listed.map((member) => member.name),
      ['b', 'c', 'a'],
    );
  });

  test('the chat row folds only above eight agents, and never a working one', () => {
    const members = Array.from({ length: 8 }, (_, at) =>
      agent(`a${at}`, at < 2 ? 'working' : 'waiting'),
    );
    const uncounted = [monitor, agent('gone', 'removed')];
    assert.equal(rowAgents([...members, ...uncounted]).folded.length, 0);
    const { shown, folded } = rowAgents([...members, agent('a8'), ...uncounted]);
    assert.deepEqual(
      shown.map((member) => member.name),
      ['a0', 'a1'],
    );
    assert.equal(folded.length, 9);
  });

  test('a message preview is one plain line', () => {
    assert.equal(
      messagePreview('@ui **Done**:\n\n- `a.ts`\n- b\n\n```ts\nconst x = 1;\n```'),
      '@ui Done: a.ts b const x = 1;',
    );
  });
});

describe('mentions', () => {
  test('marks only whole names of known agents', () => {
    const marked = (text: string) =>
      splitMentions(text, ['api', 'api-tests'])
        .filter((part) => part.mention)
        .map((part) => part.text);
    assert.deepEqual(marked('@api, @api-tests and @api.'), ['@api', '@api-tests', '@api']);
    assert.deepEqual(marked('@apis @nobody me@api @api_v2 @scope/@api'), []);
  });

  test('Markdown marks prose, not code, and still escapes', () => {
    const { html } = renderMarkdown('@api <b>hi</b> `@api`', ['api']);
    assert.match(html, /<span class="md-mention">@api<\/span> &lt;b&gt;hi/);
    assert.match(html, /<code>@api<\/code>/);
    assert.doesNotMatch(renderMarkdown('@api').html, /md-mention/);
  });
});

describe('swarm components', () => {
  test('the row shows counts, the latest message and each agent', () => {
    const html = renderToStaticMarkup(
      <SwarmRow
        swarm={swarm()}
        selected={false}
        activeAgentId={null}
        onOpen={noop}
        onOpenAgent={noop}
      />,
    );
    assert.match(html, /2 agents · 1 working · 1 waiting/);
    assert.match(html, /<span class="md-mention">@ui<\/span> Ready, see routes\.ts/);
    assert.match(html, /@monitor/);
  });

  test('a folded row accounts for everyone it hides', () => {
    const members = [
      agent('a0', 'working'),
      ...Array.from({ length: 8 }, (_, at) => agent(`w${at}`)),
      agent('gone', 'removed'),
      monitor,
    ];
    const html = renderToStaticMarkup(
      <SwarmRow
        swarm={swarm({ members })}
        selected={false}
        activeAgentId={null}
        onOpen={noop}
        onOpenAgent={noop}
      />,
    );
    assert.match(html, /8 more waiting · @monitor · 1 removed/);
  });

  test('Stop shows in every status except stopped', () => {
    const panel = (status: SwarmView['status'], stopping = false) =>
      renderToStaticMarkup(
        <SwarmPanel
          swarm={swarm({ status })}
          stopping={stopping}
          stopError={null}
          onStop={noop}
          onOpenAgent={noop}
          onClose={noop}
        />,
      );
    for (const status of ['live', 'idle', 'finished'] as const) {
      assert.match(panel(status), /Stop<\/button>/);
    }
    assert.doesNotMatch(panel('stopped'), /Stop<\/button>/);
    assert.match(panel('live', true), /disabled="".*Stopping…/);
  });

  test('Overview counts the swarm as one item', () => {
    const html = renderToStaticMarkup(
      <OverviewPopover
        open
        spawns={[]}
        activeId={null}
        artifacts={[]}
        activeArtifactKey={null}
        swarm={swarm()}
        onToggle={noop}
        onOpenSpawn={noop}
        onOpenArtifact={noop}
        onOpenSwarm={noop}
      />,
    );
    assert.match(html, /1 active · 1 total/);
    assert.match(html, /1 working · 1 waiting/);
    assert.doesNotMatch(html, /Sub-agents|No background activity/);
  });
});

describe('whole seconds in the agent log', () => {
  const session = foldObservation(initialChatState, snapshot()).session;
  assert.ok(session);

  /** One turn of a single tool call, `ms` long, whose reply reports the same `ms`. */
  const turn = (ms: number, isError = false) =>
    entryItems(
      [
        toolCall('t-1', 'explore', 1_000),
        toolResult('t-1', isError, 1_000 + ms),
        { _tag: 'text', parentToolUseId: null, text: 'Done', createdAt: 1_000 + ms },
      ] satisfies LiveSdkEntryWire[],
      false,
    ).map((item) => (item.kind === 'reply' ? { ...item, turnDurationMs: ms } : item));

  const log = (ms: number, isError = false) =>
    renderToStaticMarkup(
      <SwarmAgentLog
        agent={agent('api')}
        modelLabel={null}
        thread={{ prompt: null, items: turn(ms, isError), workingSince: null }}
        session={session}
        harness="antigravity"
        harnessName="Antigravity"
        onBack={noop}
        onClose={noop}
      />,
    );
  const elsewhere = (ms: number, isError = false) =>
    renderToStaticMarkup(
      <SidebarTranscript
        items={turn(ms, isError)}
        session={session}
        harness="claude"
        harnessName="Claude"
      />,
    );
  const rowTimes = (html: string) =>
    [...html.matchAll(/class="t-dur">([^<]*)</g)].map((match) => match[1]);
  /** The text at the right of a tool group's header. */
  const groupNote = (html: string) =>
    /margin-left:auto[^>]*>(.*?)<\/span><\/button>/.exec(html)?.[1]?.replace(/<[^>]*>/g, '');

  test('the formatter leaves out anything under a second', () => {
    assert.deepEqual([0, 999, 1_000, 59_999, 60_000, 544_000].map(formatWholeSeconds), [
      null,
      null,
      '1s',
      '59s',
      '1m 00s',
      '9m 04s',
    ]);
    assert.equal(formatDuration(900), '0.9s');
  });

  test('over a second: rows, groups and "Worked for" drop the tenths', () => {
    const html = log(3_800);
    assert.ok(rowTimes(html).length > 0);
    assert.ok(rowTimes(html).every((time) => time === '3s'));
    assert.equal(groupNote(html), '3s');
    assert.match(html, /Worked for 3s<\/span><span class="msg-sep"/);
    assert.equal(groupNote(log(3_800, true)), '1 failed · 3s');
  });

  test('under a second: the duration goes, with its label and separator', () => {
    const html = log(900);
    assert.deepEqual(rowTimes(html), []);
    assert.equal(groupNote(html), '');
    assert.doesNotMatch(html, /Worked for|msg-sep/);
    assert.match(html, /msg-time/);
    assert.equal(groupNote(log(900, true)), '1 failed');
  });

  test('other transcripts still show tenths', () => {
    const html = elsewhere(900);
    assert.ok(rowTimes(html).length > 0);
    assert.ok(rowTimes(html).every((time) => time === '0.9s'));
    assert.equal(groupNote(elsewhere(900, true)), '1 failed · 0.9s');
    assert.match(html, /Worked for 0\.9s<\/span><span class="msg-sep"/);
  });
});
