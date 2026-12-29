import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { emptyDraft, readyAttachment } from '../../lib/chat/draft-store.js';
import { enqueue } from '../../lib/chat/outbox.js';
import { keptPreview } from './composer-logic.js';
import { GuiPaneScreen, type GuiPaneScreenProps } from './GuiPaneScreen.js';

const render = (props: Partial<GuiPaneScreenProps> & Pick<GuiPaneScreenProps, 'screen'>) =>
  renderToStaticMarkup(
    <GuiPaneScreen harnessName="Claude" draft={emptyDraft} outbox={[]} {...props} />,
  );

const outbox = enqueue([], {
  id: 'gui-1',
  text: 'Audit the controller handoff',
  modifiers: [{ name: 'review' }],
  attachments: [],
  delivery: 'send',
  skipActivePrompt: false,
  createdAt: 1,
});

describe('GuiPaneScreen', () => {
  test('starting and relaunching wait without the error icon or buttons', () => {
    const starting = render({ screen: 'starting' });
    assert.match(starting, /Starting Claude/);
    assert.match(starting, /Resuming this conversation\./);
    assert.match(starting, /pane-breathe/);
    assert.doesNotMatch(starting, /text-error/);
    assert.doesNotMatch(starting, /<button/);
    assert.match(render({ screen: 'relaunching' }), /Relaunching Claude/);
  });

  test('reconnecting shows the attempt, the countdown and Retry now', () => {
    const markup = render({ screen: 'reconnecting', attempt: 2, retryAt: Date.now() + 4_000 });
    assert.match(markup, /Reconnecting to Claude/);
    assert.match(markup, /attempt 2/);
    assert.match(markup, /retrying in [34]s/);
    assert.match(markup, /Retry now/);
    assert.doesNotMatch(markup, /text-error/);
    // A try in flight: nothing to skip ahead to.
    assert.match(render({ screen: 'reconnecting', attempt: 3, retryAt: null }), /retrying…/);
  });

  test('faulted offers Reconnect and the terminal, with the runtime diagnostic', () => {
    const markup = render({
      screen: 'faulted',
      diagnostic: { code: 'sdk_worker_exited', detail: 'exit code 137' },
      error: 'Refused',
    });
    assert.match(markup, /Claude stopped unexpectedly/);
    assert.match(markup, /sdk_worker_exited/);
    assert.match(markup, /exit code 137/);
    assert.match(markup, /Reconnect/);
    assert.match(markup, /Switch to terminal/);
    assert.match(markup, /Refused/);
    assert.match(markup, /text-error/);
  });

  test('a fault without a code names the generic one', () => {
    assert.match(render({ screen: 'faulted' }), /sdk_session_faulted/);
  });

  test('gui_stream_malformed explains the decode failure and offers Retry stream', () => {
    const markup = render({
      screen: 'faulted',
      diagnostic: { code: 'gui_stream_malformed', detail: 'unexpected kind' },
    });
    assert.match(markup, /Couldn&#x27;t read Claude&#x27;s stream/);
    assert.match(markup, /Retry stream/);
    assert.match(markup, /Switch to terminal/);
    assert.match(markup, /gui_stream_malformed/);
    assert.doesNotMatch(markup, /stopped unexpectedly/);
  });

  test('voice offers Retry voice and Back to chat', () => {
    const markup = render({
      screen: 'voice',
      diagnostic: { code: 'fluidcast_start_failed', detail: 'microphone permission denied' },
    });
    assert.match(markup, /Fluidcast couldn&#x27;t start/);
    assert.match(markup, /Claude is still running in this pane/);
    assert.match(markup, /Retry voice/);
    assert.match(markup, /Back to chat/);
    assert.match(markup, /fluidcast_start_failed/);
  });

  test('the kept card shows unsent messages and the draft, worded for the screen', () => {
    const draft = { text: 'and check the tests', skills: [], attachments: [] };
    const reconnecting = render({
      screen: 'reconnecting',
      draft,
      outbox,
      onKeepAsDraft: () => undefined,
    });
    assert.match(reconnecting, /Kept for you · as soon as this reconnects/);
    assert.match(reconnecting, /Unsent/);
    assert.match(reconnecting, /“\/review Audit the controller handoff”/);
    assert.match(reconnecting, /Keep as draft/);
    assert.match(reconnecting, /Draft/);
    assert.match(reconnecting, /back in the composer/);
    assert.match(render({ screen: 'faulted', draft }), /Kept for you · once Claude is back/);
    assert.match(render({ screen: 'voice', draft }), /Kept for you · when you go back to chat/);
  });

  test('a refused message says so and offers Keep as draft, never "sends automatically"', () => {
    const failed = outbox.map((item) => ({
      ...item,
      status: 'failed' as const,
      error: 'Too large',
    }));
    const markup = render({ screen: 'faulted', outbox: failed, onKeepAsDraft: () => undefined });
    assert.match(markup, /Not sent/);
    assert.match(markup, /Too large/);
    assert.match(markup, /Keep as draft/);
    assert.doesNotMatch(markup, /sends automatically/);
  });

  test('no kept card without kept work', () => {
    assert.doesNotMatch(render({ screen: 'faulted' }), /kept-card/);
  });
});

test('keptPreview clips the first line and counts images', () => {
  const ref = {
    id: 'a',
    filename: 'a.png',
    mimeType: 'image/png' as const,
    byteSize: 1,
    previewUrl: '/a',
  };
  assert.equal(keptPreview([], 'one\ntwo', 0), '“one”');
  assert.equal(keptPreview([], '', [readyAttachment(ref)].length), '1 image');
  assert.match(keptPreview([], 'x'.repeat(100), 2), /^“x{72}…” · 2 images$/);
});
