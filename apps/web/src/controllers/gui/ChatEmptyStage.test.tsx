import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { chatEmptyPrompt, chatEmptyPrompts } from '../../copy/index.js';
import { ChatEmptyStage } from './ChatEmptyStage.js';

describe('chatEmptyPrompt', () => {
  test('picks deterministically per seed and cycles across the prompt pool', () => {
    assert.equal(chatEmptyPrompt(42), chatEmptyPrompt(42));
    assert.equal(chatEmptyPrompt(-7), chatEmptyPrompt(7));
    const titles = new Set(
      Array.from({ length: chatEmptyPrompts.length }, (_, index) => chatEmptyPrompt(index).title),
    );
    assert.equal(titles.size, chatEmptyPrompts.length);
  });

  test('every prompt pairs a non-empty title with a mono whisper', () => {
    for (const prompt of chatEmptyPrompts) {
      assert.ok(prompt.title.trim().length > 0);
      assert.match(prompt.aside('Claude'), /^\/\/ /);
    }
  });
});

describe('ChatEmptyStage', () => {
  test('renders the harness identity, title and whisper while open, and marks exiting hidden', () => {
    const open = renderToStaticMarkup(
      <ChatEmptyStage harnessName="Claude" tool="claude" seed={0} visible />,
    );
    assert.match(open, /data-state="open"/);
    assert.match(open, /aria-hidden="false"/);
    assert.match(open, /data-tool="claude"/);
    assert.match(open, /chat-empty-title/);
    assert.match(open, /chat-empty-aside/);

    const exiting = renderToStaticMarkup(
      <ChatEmptyStage harnessName="Claude" tool="claude" seed={0} visible={false} />,
    );
    assert.match(exiting, /data-state="exiting"/);
    assert.match(exiting, /aria-hidden="true"/);
  });
});
