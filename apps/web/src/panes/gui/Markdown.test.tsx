import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { InlineMarkdown, Markdown } from './Markdown.js';
import { PlanShelf } from './PlanShelf.js';
import { PlanStrip } from './PlanStrip.js';
import { TranscriptPlan } from './TranscriptPlan.js';

const css = readFileSync(new URL('./gui.css', import.meta.url), 'utf8');
const render = (source: string) => renderToStaticMarkup(<Markdown source={source} />);

/** Every rule in `gui.css` as [selector list, body]. */
const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  (match) => [match[1]!.trim(), match[2]!] as const,
);
const ruleFor = (selector: string) => rules.find(([selectors]) => selectors === selector)?.[1];

describe('Markdown', () => {
  test('a fenced block is one code run, and the inline chip never styles code inside pre', () => {
    const html = render('```js\nconst a = 1;\nconst b = 2;\n```');
    assert.equal(html.match(/<code/g)?.length, 1);
    assert.match(html, /<pre><code class="hljs">[\s\S]*const[\s\S]*\n[\s\S]*const/);
    // Any `.md … code` rule that paints a chip must exclude block code.
    for (const [selectors, body] of rules) {
      if (!/background|padding/.test(body)) continue;
      for (const selector of selectors.split(',').map((part) => part.trim())) {
        if (!/\.(?:md|plan-md|plan-preview-summary)\b.*\bcode$/.test(selector)) continue;
        assert.match(selector, /:not\(pre\) > code$|pre code$/, selector);
      }
    }
    assert.match(ruleFor('.gui-pane .md pre code') ?? '', /background: none/);
  });

  test('a GFM table renders with a header row inside a scroll frame', () => {
    const html = render('| File | Change |\n| --- | ---: |\n| `math.js` | add |');
    assert.match(html, /^<div class="md"><div class="md-table"><table>\s*<thead>/);
    assert.match(html, /<th>File<\/th>/);
    assert.match(html, /<td><code>math.js<\/code><\/td>/);
    assert.match(ruleFor('.gui-pane .md .md-table') ?? '', /overflow-x: auto/);
    assert.match(ruleFor('.gui-pane .md th,\n.gui-pane .md td') ?? '', /padding/);
  });

  test('headings render as h1–h4 and each step has its own size', () => {
    const html = render('# Overview\n\n## Files\n\n### Running the tests\n\n#### Notes');
    for (const level of [1, 2, 3, 4]) assert.match(html, new RegExp(`<h${level}>`));
    const sizes = ['h1', 'h2', 'h3'].map(
      (tag) => /font-size: ([\d.]+)px/.exec(ruleFor(`.gui-pane .md ${tag}`) ?? '')?.[1],
    );
    assert.deepEqual(sizes.map(Number), [16, 14.5, 13.5]);
    assert.match(
      ruleFor('.gui-pane .md h4,\n.gui-pane .md h5,\n.gui-pane .md h6') ?? '',
      /uppercase/,
    );
  });

  test('a link to a local file shows its label, inert, with the path in data-file-path and title', () => {
    const html = render(
      'See [math.js](file:///private/tmp/demo/math.js) and [a.ts](src/a%20b.ts) or [docs](https://example.com).',
    );
    assert.match(
      html,
      /<span class="md-file-link" data-file-path="\/private\/tmp\/demo\/math.js" title="\/private\/tmp\/demo\/math.js">math.js<\/span>/,
    );
    assert.match(
      html,
      /<span class="md-file-link" data-file-path="src\/a b.ts" title="src\/a b.ts">a.ts<\/span>/,
    );
    assert.ok(!html.includes('href="file:'));
    assert.ok(!html.includes('[math.js]'));
    assert.doesNotMatch(ruleFor('.gui-pane .md .md-file-link') ?? '', /cursor:\s*help/);
    assert.match(
      html,
      /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">docs<\/a>/,
    );
  });

  test('the sanitizer still drops script and data links', () => {
    for (const href of ['javascript:alert(1)', 'vbscript:x', 'data:text/html,<b>x</b>']) {
      const html = render(`[x](${href})`);
      assert.ok(!html.includes('<a'), href);
      assert.ok(!html.includes('md-file-link'), href);
    }
  });

  test('inline markdown renders code spans and emphasis, never links or raw HTML', () => {
    assert.equal(
      renderToStaticMarkup(
        <InlineMarkdown source="add `subtract` to *math.js* [x](https://e.x) <b>" />,
      ),
      '<span class="md-inline">add <code>subtract</code> to <em>math.js</em> [x](https://e.x) &lt;b&gt;</span>',
    );
  });

  test('fenced mermaid blocks emit a diagram mount slot', () => {
    const html = render('```mermaid\ngraph LR\n  A --> B\n```');
    assert.match(html, /<div class="md-mermaid-slot" data-mermaid-index="0"><\/div>/);
  });
});

describe('plan titles', () => {
  const title = 'Plan: add `subtract` to math.js and tests for it';
  const shelf = (collapsed: boolean) =>
    renderToStaticMarkup(
      <PlanShelf
        interaction={{
          kind: 'plan',
          requestId: 'p1',
          plan: { title, markdown: 'Add it.\n\n## Changes\n\n1. Edit `math.js`', version: 1 },
          buildModes: ['ask'],
          requestedAt: 1,
        }}
        modes={[{ id: 'ask', label: 'Ask', tone: 'safe' }]}
        collapsed={collapsed}
        pending={false}
        onToggle={() => undefined}
        onBuild={() => undefined}
        onRequestChanges={() => undefined}
        onOpen={() => undefined}
      />,
    );

  test('the shelf and strip render code spans; the collapsed bar drops the backticks', () => {
    assert.match(shelf(false), /<strong><span class="md-inline">Plan: add <code>subtract<\/code>/);
    assert.match(shelf(true), /· Plan: add subtract to math.js and tests for it</);
    const strip = renderToStaticMarkup(
      <PlanStrip
        harnessName="Claude"
        title={title}
        modeLabel="Ask"
        version={1}
        session={{ busy: false, approvedPlan: null, history: [] }}
        onOpen={() => undefined}
      />,
    );
    assert.match(
      strip,
      /<span class="md-inline plan-strip-title">Plan: add <code>subtract<\/code>/,
    );
    for (const html of [shelf(false), shelf(true), strip]) assert.ok(!html.includes('`'));
  });
});

describe('TranscriptPlan', () => {
  test("Codex's plan folds to its title and shape, not a line of raw markdown", () => {
    const html = renderToStaticMarkup(
      <TranscriptPlan
        title="Tiny Bash Greeting Script"
        markdown={
          '## Summary\nCreate a small `greet.sh`.\n\n## Implementation Changes\n- Add `greet.sh`.\n- Run `./greet.sh`.'
        }
      />,
    );
    assert.match(html, /aria-expanded="false"/);
    assert.match(html, /Tiny Bash Greeting Script/);
    assert.match(html, /2 sections · 0 steps · 1 file/);
    assert.ok(!html.includes('## '));
  });
});
