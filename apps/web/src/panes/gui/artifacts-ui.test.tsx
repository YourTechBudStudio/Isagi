import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { ArtifactDescriptorWire, SpawnRecordWire } from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { foldObservation, initialChatState, type ChatSession } from '../../lib/chat/reducer.js';
import { snapshot, text } from '../../lib/chat/test-support.js';
import type { TranscriptItem } from '../../lib/chat/transcript.js';
import { loadArtifact, visibleArtifactChips, type ArtifactLoad } from './artifact-model.js';
import { ArtifactChips } from './artifact-presentation.js';
import { ArtifactPanelView } from './ArtifactPanel.js';
import { OverviewPopover } from './OverviewPopover.js';
import { SidebarTranscript } from './sidebar-parts.js';
import { TranscriptRow, type TranscriptArtifacts } from './TranscriptStream.js';
import { resolveSidebarTarget, selectionForArtifact } from './useGuiActivity.js';

const artifact = (name: string, overrides: Partial<ArtifactDescriptorWire> = {}) =>
  ({
    key: `/w/docs/${name}`,
    source: 'file',
    format: 'markdown',
    name,
    displayPath: `docs/${name}`,
    location: `/w/docs/${name}`,
    ...overrides,
  }) satisfies ArtifactDescriptorWire;

const plan = artifact('plan.md');
const page = artifact('index.html', { format: 'html' });
const site = artifact('a.html', {
  key: 'https://example.com/a.html',
  source: 'url',
  format: 'html',
  displayPath: 'example.com/a.html',
  location: 'https://example.com/a.html',
});

const chatWith = (history = [text('[plan](docs/plan.md)')]) => {
  const chat = foldObservation(initialChatState, snapshot({ history }));
  assert.ok(chat.session);
  return { chat, session: chat.session };
};

const reply = (streaming: boolean): TranscriptItem => ({
  kind: 'reply',
  key: 'reply-0',
  text: 'See [plan](docs/plan.md).',
  streaming,
  createdAt: null,
  turnDurationMs: null,
});

const transcriptArtifacts = (
  artifacts: readonly ArtifactDescriptorWire[],
): TranscriptArtifacts => ({
  byReply: new Map([['reply-0', { artifacts, byCandidate: new Map([['docs/plan.md', plan]]) }]]),
  activeKey: null,
  onOpen: () => undefined,
});

const renderRow = (session: ChatSession, item: TranscriptItem, artifacts?: TranscriptArtifacts) =>
  renderToStaticMarkup(
    <TranscriptRow
      item={item}
      session={session}
      harnessName="Claude"
      renderSpawn={undefined}
      artifacts={artifacts}
    />,
  );

describe('reply artifact chips', () => {
  test('a settled main reply shows a chip per verified artifact', () => {
    const { session } = chatWith();
    const html = renderRow(session, reply(false), transcriptArtifacts([plan, page]));
    assert.match(html, /class="art-strip"/);
    assert.equal(html.match(/class="art-chip /g)?.length, 2);
    assert.match(html, /plan\.md/);
    assert.match(html, /data-tone="html"/);
    assert.doesNotMatch(html, /art-more-chip/);
  });

  test('a streaming reply, or a row without artifacts (a sub-agent thread), shows none', () => {
    const { session } = chatWith();
    assert.doesNotMatch(renderRow(session, reply(true), transcriptArtifacts([plan])), /art-strip/);
    assert.doesNotMatch(renderRow(session, reply(false)), /art-strip/);
    const thread = renderToStaticMarkup(
      <SidebarTranscript items={[reply(false)]} session={session} harnessName="C" />,
    );
    assert.doesNotMatch(thread, /art-strip/);
  });

  test('more than three fold behind +N more, and expanding shows them all', () => {
    const many = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'].map((name) => artifact(name));
    const html = renderToStaticMarkup(
      <ArtifactChips artifacts={many} activeKey="/w/docs/b.md" onOpen={() => undefined} />,
    );
    assert.equal(html.match(/class="art-chip /g)?.length, 3);
    assert.match(html, /\+2 more/);
    assert.match(html, /class="art-chip active"[^>]*aria-pressed="true"/);
    assert.equal(visibleArtifactChips(many, true).shown.length, 5);
    assert.equal(visibleArtifactChips(many, true).hidden, 2);
    assert.equal(visibleArtifactChips(many.slice(0, 3), false).hidden, 0);
  });
});

describe('Overview → Artifacts', () => {
  const renderOverview = (
    artifacts: readonly ArtifactDescriptorWire[],
    spawns: SpawnRecordWire[] = [],
  ) =>
    renderToStaticMarkup(
      <OverviewPopover
        open
        spawns={spawns}
        activeId={null}
        artifacts={artifacts}
        activeArtifactKey={plan.key}
        onToggle={() => undefined}
        onOpenSpawn={() => undefined}
        onOpenArtifact={() => undefined}
      />,
    );

  test('is hidden until something is opened', () => {
    const html = renderOverview([]);
    assert.doesNotMatch(html, /data-overview-artifacts/);
    assert.match(html, /No background activity yet/);
  });

  test("lists the runtime's opened artifacts, highlights the open one, and counts them", () => {
    const html = renderOverview([plan, site]);
    assert.match(html, /data-overview-artifacts="true"/);
    assert.match(html, />Artifacts</);
    assert.equal(html.match(/class="ov-row /g)?.length, 2);
    assert.match(html, /class="ov-row active"/);
    assert.doesNotMatch(html, /No background activity yet/);
    const closed = renderToStaticMarkup(
      <OverviewPopover
        activeArtifactKey={null}
        open={false}
        spawns={[]}
        activeId={null}
        artifacts={[plan, site]}
        onToggle={() => undefined}
        onOpenSpawn={() => undefined}
        onOpenArtifact={() => undefined}
      />,
    );
    assert.match(closed, /aria-label="Open Overview \(2 items\)"/);
  });

  test('follows the session: one entry per artifact, and a new native session empties it', () => {
    let chat = foldObservation(
      initialChatState,
      snapshot({ sessionId: 'native-1', openedArtifacts: [plan] }),
    );
    // The runtime dedupes a re-open, so the same list comes back.
    chat = foldObservation(chat, { _tag: 'OpenedArtifactsChanged', artifacts: [plan] });
    assert.deepEqual(chat.session?.openedArtifacts, [plan]);
    chat = foldObservation(chat, { _tag: 'SessionStarted', sessionId: 'native-2' });
    chat = foldObservation(chat, { _tag: 'OpenedArtifactsChanged', artifacts: [] });
    assert.deepEqual(chat.session?.openedArtifacts, []);
    assert.doesNotMatch(
      renderOverview(chat.session?.openedArtifacts ?? []),
      /data-overview-artifacts/,
    );
  });

  test('an open artifact stays in the sidebar when spawns reset', () => {
    const selection = { kind: 'artifact', artifact: plan, fragment: null } as const;
    assert.deepEqual(resolveSidebarTarget([], selection), selection);
  });

  test('a link to another place opens it; a chip leaves the open page where it is', () => {
    const open = selectionForArtifact(null, page, 'results');
    assert.deepEqual(open, { kind: 'artifact', artifact: page, fragment: 'results' });
    // The same place, or a chip, keeps the same selection and so the same page.
    assert.equal(selectionForArtifact(open, page, 'results'), open);
    assert.equal(selectionForArtifact(open, page, undefined), open);
    assert.deepEqual(selectionForArtifact(open, page, 'setup'), { ...open, fragment: 'setup' });
    assert.deepEqual(selectionForArtifact(open, page, null), { ...open, fragment: null });
    assert.deepEqual(selectionForArtifact(open, site, undefined), {
      kind: 'artifact',
      artifact: site,
      fragment: null,
    });
  });
});

describe('ArtifactPanel', () => {
  const renderPanel = (
    load: ArtifactLoad,
    mode: 'rendered' | 'raw' = 'rendered',
    shown: ArtifactDescriptorWire = plan,
  ) =>
    renderToStaticMarkup(
      <ArtifactPanelView
        artifact={shown}
        mode={mode}
        load={load}
        refreshing={false}
        onMode={() => undefined}
        onRefresh={() => undefined}
        onClose={() => undefined}
      />,
    );

  test('defaults to Rendered markdown through the chat renderer, with Raw as numbered source', () => {
    const loaded: ArtifactLoad = {
      status: 'loaded',
      content: '# Title\n\nbody',
      format: 'markdown',
    };
    const rendered = renderPanel(loaded);
    assert.match(rendered, /<h1>Title<\/h1>/);
    assert.match(
      rendered,
      /data-artifact-mode="rendered" aria-pressed="true"|aria-pressed="true" data-artifact-mode="rendered"/,
    );
    assert.match(rendered, /\/w\/docs\/plan\.md/);
    assert.match(rendered, />Copy</);
    const raw = renderPanel(loaded, 'raw');
    assert.match(raw, /data-artifact-raw="true"/);
    assert.match(raw, /class="art-raw-ln" aria-hidden="true">3</);
    assert.doesNotMatch(raw, /<h1>/);
  });

  test('a missing file says so and offers to check again', () => {
    const html = renderPanel({ status: 'failed', failure: { kind: 'not_found' } });
    assert.match(html, /File no longer exists/);
    assert.match(html, /Check again/);
    assert.doesNotMatch(html, /data-artifact-mode/);
  });

  test('too large and unreadable are explained with a retry', () => {
    const large = renderPanel({
      status: 'failed',
      failure: { kind: 'too_large', maxBytes: 5_242_880 },
    });
    assert.match(large, /over 5\.0 MB/);
    assert.match(large, /Retry/);
    const slow = renderPanel({
      status: 'failed',
      failure: { kind: 'unreadable', reason: 'timeout' },
    });
    assert.match(slow, /took too long/);
  });

  test('each load (open, then Refresh) reads fresh, and a failure becomes a recovery state', async () => {
    const contents = ['first', 'second'];
    let reads = 0;
    const read = () =>
      Promise.resolve({
        content: contents[reads++] ?? '',
        format: 'markdown' as const,
        byteSize: 5,
      });
    assert.deepEqual(await loadArtifact(read, plan), {
      status: 'loaded',
      content: 'first',
      format: 'markdown',
    });
    assert.deepEqual(await loadArtifact(read, plan), {
      status: 'loaded',
      content: 'second',
      format: 'markdown',
    });
    const missing = () =>
      Promise.reject(
        new RuntimeApiError({
          endpointId: 'gui.artifacts.read',
          apiError: { code: 'artifact_not_found', message: 'gone' } as never,
        }),
      );
    assert.deepEqual(await loadArtifact(missing, plan), {
      status: 'failed',
      failure: { kind: 'not_found' },
    });
  });
});
