import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { QueuedPromptWire } from '@isagi/shared/contracts';

import { QueueStrip } from './QueueStrip.js';

const item = (id: string, prompt: string): QueuedPromptWire => ({
  id,
  prompt,
  modifiers: [],
  attachments: [],
  queuedAt: 1000,
});

describe('QueueStrip', () => {
  test('renders nothing when no prompts are queued', () => {
    const html = renderToStaticMarkup(
      <QueueStrip
        items={[]}
        paused={false}
        onUpdate={async () => {}}
        onDelete={async () => {}}
        onSendNext={async () => {}}
      />,
    );
    assert.equal(html, '');
  });

  test('renders expanded by default with count, previews, and edit/delete controls', () => {
    const html = renderToStaticMarkup(
      <QueueStrip
        items={[item('q1', 'Check edge cases'), item('q2', 'Run pnpm check')]}
        paused={false}
        onUpdate={async () => {}}
        onDelete={async () => {}}
        onSendNext={async () => {}}
      />,
    );
    assert.match(html, /class="deck-strip queue-strip"/);
    assert.match(html, /aria-expanded="true"/);
    assert.match(html, /data-open="true"/);
    assert.match(html, /2 queued/);
    assert.doesNotMatch(html, /paused/);
    assert.doesNotMatch(html, /Send next/);
    assert.match(html, /Check edge cases/);
    assert.match(html, /Run pnpm check/);
    assert.match(html, /aria-label="Edit queued message"/);
    assert.match(html, /aria-label="Remove from queue"/);
  });

  test('shows paused status and Send next action when queue is paused', () => {
    const html = renderToStaticMarkup(
      <QueueStrip
        items={[item('q1', 'Follow-up after interrupt')]}
        paused
        onUpdate={async () => {}}
        onDelete={async () => {}}
        onSendNext={async () => {}}
      />,
    );
    assert.match(html, /data-paused="true"/);
    assert.match(html, /1 queued · paused/);
    assert.match(html, />Send next</);
  });
});
