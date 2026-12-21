import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { diffLines, highlightCode, renderMarkdown, splitMarkdownBlocks } from './markdown.js';

describe('renderMarkdown', () => {
  test('escapes raw HTML instead of parsing it', () => {
    const { html } = renderMarkdown('<img src=x onerror=alert(1)> and <script>alert(1)</script>');
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<script'));
    assert.ok(html.includes('&lt;script&gt;'));
  });

  test('drops javascript: links and opens real ones safely', () => {
    assert.ok(!renderMarkdown('[x](javascript:alert(1))').html.includes('href="javascript'));
    const { html } = renderMarkdown('see https://example.com');
    assert.match(
      html,
      /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">/,
    );
  });

  test('keeps quotes straight (no typographer)', () => {
    assert.ok(renderMarkdown('"quoted" -- text').html.includes('&quot;quoted&quot; -- text'));
  });

  test('highlights known languages and escapes unknown ones', () => {
    const { html } = renderMarkdown('```ts\nconst a = "<b>";\n```');
    assert.ok(html.includes('class="code-block"'));
    assert.ok(html.includes('hljs-keyword'));
    assert.ok(!html.includes('<b>'));
    assert.equal(highlightCode('<x>', 'brainfuck'), '&lt;x&gt;');
  });

  test('extracts closed mermaid fences into placeholder slots while keeping other fences as code', () => {
    const { html, diagrams } = renderMarkdown(
      'Before.\n\n```mermaid\ngraph LR\n  A --> B\n```\n\n```ts\nconst x = 1;\n```',
    );
    assert.equal(diagrams.length, 1);
    assert.deepEqual(diagrams[0], {
      source: 'graph LR\n  A --> B\n',
      complete: true,
    });
    assert.match(html, /<div class="md-mermaid-slot" data-mermaid-index="0"><\/div>/);
    assert.match(html, /class="code-block"/);
  });

  test('marks an unclosed streaming mermaid fence as incomplete', () => {
    const { diagrams } = renderMarkdown('```mermaid\nsequenceDiagram\n  A->>B: hi');
    assert.equal(diagrams.length, 1);
    assert.equal(diagrams[0]?.complete, false);
  });

  test('handles case-insensitive language tags and blockquote-nested fences', () => {
    const { diagrams } = renderMarkdown('> ```MERMAID\n> graph TD\n>   A --> B\n> ```');
    assert.equal(diagrams.length, 1);
    assert.equal(diagrams[0]?.complete, true);
    assert.equal(diagrams[0]?.source, 'graph TD\n  A --> B\n');
  });
});

test('splitMarkdownBlocks keeps a fenced block whole across blank lines', () => {
  assert.deepEqual(splitMarkdownBlocks('One.\n\n```\na\n\nb\n```\n\nTwo.'), [
    'One.',
    '```\na\n\nb\n```',
    'Two.',
  ]);
});

describe('diffLines', () => {
  test('parses a unified diff', () => {
    assert.deepEqual(
      diffLines({
        kind: 'diff',
        label: 'Edit',
        path: 'a.ts',
        unified: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n same',
      }),
      [
        { kind: 'hunk', text: '@@ -1 +1 @@' },
        { kind: 'del', text: 'old' },
        { kind: 'add', text: 'new' },
        { kind: 'ctx', text: 'same' },
      ],
    );
  });

  test('diffs before against after by line', () => {
    assert.deepEqual(
      diffLines({ kind: 'diff', label: 'Edit', path: 'a.ts', before: 'a\nb\nc', after: 'a\nx\nc' }),
      [
        { kind: 'ctx', text: 'a' },
        { kind: 'del', text: 'b' },
        { kind: 'add', text: 'x' },
        { kind: 'ctx', text: 'c' },
      ],
    );
  });

  test('a new file is all additions', () => {
    assert.deepEqual(diffLines({ kind: 'diff', label: 'Write', path: 'n.ts', after: 'one' }), [
      { kind: 'add', text: 'one' },
    ]);
  });
});

test('agent markdown never renders a remote image', () => {
  const { html } = renderMarkdown('look ![chart](https://example.com/x.png)');
  assert.doesNotMatch(html, /<img/);
});
