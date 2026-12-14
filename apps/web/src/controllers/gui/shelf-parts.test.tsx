import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { approvalPreview } from '../../lib/chat/interaction-shelf.js';
import { ApprovalPreviewView } from './shelf-parts.js';

const render = (toolName: string, input: unknown) => {
  const preview = approvalPreview(toolName, JSON.stringify(input, null, 2));
  assert.ok(preview);
  return renderToStaticMarkup(<ApprovalPreviewView preview={preview} />);
};

describe('ApprovalPreviewView', () => {
  test('an Edit draws its path and tinted diff rows, never the raw input', () => {
    const html = render('Edit', {
      file_path: '/repo/a.ts',
      old_string: 'old line',
      new_string: 'new line',
      replace_all: false,
    });
    assert.match(html, /<span class="wait-path">\/repo\/a\.ts<\/span>/);
    assert.match(html, /<span class="diff-del">- old line<\/span>/);
    assert.match(html, /<span class="diff-add">\+ new line<\/span>/);
    assert.doesNotMatch(html, /old_string|replace_all/);
  });

  test('a Write draws its content as lines, not \\n escapes', () => {
    const html = render('Write', { file_path: 'notes.md', content: '# Notes\nsecond line\n' });
    assert.match(
      html,
      /<span class="diff-ctx"># Notes<\/span><span class="diff-ctx">second line<\/span>/,
    );
    assert.doesNotMatch(html, /\\n|"content"/);
  });

  test('an unknown tool keeps its raw detail', () => {
    const html = render('WebFetch', { url: 'https://example.com' });
    assert.match(html, /<pre class="wait-detail">\{/);
    assert.match(html, /&quot;url&quot;/);
  });
});
