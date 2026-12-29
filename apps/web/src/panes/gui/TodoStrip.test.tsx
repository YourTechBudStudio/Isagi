import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { TodoStrip } from './TodoStrip.js';

describe('TodoStrip', () => {
  test('starts expanded while a turn is busy with incomplete steps and shows progress count and active title', () => {
    const markup = renderToStaticMarkup(
      <TodoStrip
        busy
        steps={[
          { state: 'done', title: 'Audit harnesses' },
          { state: 'in_progress', title: 'Wire Claude tasks' },
          { state: 'pending', title: 'Verify checks' },
        ]}
      />,
    );
    assert.match(markup, /data-state="active"/);
    assert.match(markup, /aria-expanded="true"/);
    assert.doesNotMatch(markup, /aria-label=/);
    assert.match(markup, /data-open="true"/);
    assert.match(
      markup,
      /<span aria-hidden="true">●<\/span> <span class="sr-only">Tasks <\/span>1\/3/,
    );
    assert.match(markup, /In progress: /);
    assert.match(markup, /Wire Claude tasks/);
  });

  test('starts collapsed when the session is idle with incomplete steps', () => {
    const markup = renderToStaticMarkup(
      <TodoStrip
        busy={false}
        steps={[
          { state: 'done', title: 'Audit harnesses' },
          { state: 'in_progress', title: 'Wire Claude tasks' },
          { state: 'pending', title: 'Verify checks' },
        ]}
        onDismiss={() => {}}
      />,
    );
    assert.match(markup, /data-state="active"/);
    assert.match(markup, /aria-expanded="false"/);
    assert.match(markup, /data-open="false"/);
    assert.match(markup, /inert=""/);
    assert.match(markup, /aria-label="Dismiss tasks"/);
  });

  test('starts collapsed when every step is already complete', () => {
    const markup = renderToStaticMarkup(
      <TodoStrip
        busy
        steps={[
          { state: 'done', title: 'Audit harnesses' },
          { state: 'done', title: 'Verify checks' },
        ]}
      />,
    );
    assert.match(markup, /data-state="done"/);
    assert.match(markup, /aria-expanded="false"/);
    assert.match(markup, /data-open="false"/);
    assert.match(markup, /inert=""/);
    assert.match(
      markup,
      /<span aria-hidden="true">✓<\/span> <span class="sr-only">Tasks <\/span>2\/2/,
    );
    assert.match(markup, /All tasks complete/);
  });
});
