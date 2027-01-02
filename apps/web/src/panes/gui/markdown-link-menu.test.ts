import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildArtifactMenuItems,
  buildMarkdownLinkMenuItems,
  findMarkdownLinkTarget,
  linkArtifactTarget,
  linkSurfaceTarget,
  type LinkLookupElement,
} from './markdown-link-menu.js';

function fakeElement(spec: {
  readonly tagName: string;
  readonly textContent?: string;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly closestMap?: Readonly<Record<string, LinkLookupElement | null>>;
}): LinkLookupElement {
  return {
    tagName: spec.tagName,
    textContent: spec.textContent ?? '',
    getAttribute: (name) => spec.attrs?.[name] ?? null,
    closest: (selector) => spec.closestMap?.[selector] ?? null,
  };
}

describe('findMarkdownLinkTarget', () => {
  const mdContainer = fakeElement({ tagName: 'DIV' });

  test('resolves a web anchor inside .md, including clicks on a text node inside it', () => {
    const anchor = fakeElement({
      tagName: 'A',
      textContent: '  Docs  ',
      attrs: { href: 'https://example.com/guide' },
      closestMap: { '.md': mdContainer },
    });
    const codeChild = fakeElement({
      tagName: 'CODE',
      closestMap: { 'a[href], .md-file-link': anchor },
    });
    assert.deepEqual(findMarkdownLinkTarget({ parentElement: codeChild }), {
      kind: 'web',
      href: 'https://example.com/guide',
      text: 'Docs',
    });
  });

  test('resolves a local file reference from data-file-path inside .md', () => {
    const fileSpan = fakeElement({
      tagName: 'SPAN',
      textContent: 'Markdown.tsx',
      attrs: {
        'data-file-path': '/Users/ada/Isagi/Markdown.tsx',
        title: '/Users/ada/Isagi/Markdown.tsx',
      },
      closestMap: { '.md': mdContainer },
    });
    const target = fakeElement({
      tagName: 'SPAN',
      closestMap: { 'a[href], .md-file-link': fileSpan },
    });
    assert.deepEqual(findMarkdownLinkTarget(target), {
      kind: 'file',
      path: '/Users/ada/Isagi/Markdown.tsx',
      text: 'Markdown.tsx',
    });
  });

  test('ignores links outside .md and non-link targets', () => {
    const outsideAnchor = fakeElement({
      tagName: 'A',
      textContent: 'Outside',
      attrs: { href: 'https://example.com' },
      closestMap: { '.md': null },
    });
    const target = fakeElement({
      tagName: 'A',
      closestMap: { 'a[href], .md-file-link': outsideAnchor },
    });
    assert.equal(findMarkdownLinkTarget(target), null);
    assert.equal(findMarkdownLinkTarget(null), null);
  });
});

describe('buildMarkdownLinkMenuItems', () => {
  test('offers open, copy link address, and copy link text for labeled web links', () => {
    const opened: string[] = [];
    const copied: string[] = [];
    const items = buildMarkdownLinkMenuItems(
      { kind: 'web', href: 'https://example.com/docs', text: 'Docs' },
      {
        onOpen: (href) => opened.push(href),
        onOpenInNewSurface: () => opened.push('new surface'),
        onCopy: (text) => copied.push(text),
      },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Open link', 'Open in new surface', 'Copy link address', 'Copy link text'],
    );
    items[0]?.onSelect();
    items[1]?.onSelect();
    items[2]?.onSelect();
    items[3]?.onSelect();
    assert.deepEqual(opened, ['https://example.com/docs', 'new surface']);
    assert.deepEqual(copied, ['https://example.com/docs', 'Docs']);
  });

  test('omits redundant copy link text when a bare URL is its own label', () => {
    const items = buildMarkdownLinkMenuItems(
      { kind: 'web', href: 'https://example.com', text: 'https://example.com' },
      { onOpen: () => undefined, onOpenInNewSurface: null, onCopy: () => undefined },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Open link', 'Copy link address'],
    );
  });

  test('omits open link for fragment-only hrefs', () => {
    const items = buildMarkdownLinkMenuItems(
      { kind: 'web', href: '#overview', text: 'Overview' },
      { onOpen: () => undefined, onOpenInNewSurface: null, onCopy: () => undefined },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Copy link address', 'Copy link text'],
    );
  });

  test('leads a file link with side panel and new surface when both are available', () => {
    const items = buildMarkdownLinkMenuItems(
      { kind: 'file', path: 'out/report.html', text: 'the report' },
      {
        onOpen: () => undefined,
        onOpenInSidePanel: () => undefined,
        onOpenInNewSurface: () => undefined,
        onCopy: () => undefined,
      },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Open in side panel', 'Open in new surface', 'Copy path', 'Copy link text'],
    );
  });

  test('offers copy path and copy link text for local file links', () => {
    const copied: string[] = [];
    const items = buildMarkdownLinkMenuItems(
      { kind: 'file', path: '/tmp/math.js', text: 'math.js' },
      { onOpen: () => undefined, onOpenInNewSurface: null, onCopy: (text) => copied.push(text) },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Copy path', 'Copy link text'],
    );
    items[0]?.onSelect();
    items[1]?.onSelect();
    assert.deepEqual(copied, ['/tmp/math.js', 'math.js']);
  });

  test('omits copy link text when a local file link label matches its path', () => {
    const items = buildMarkdownLinkMenuItems(
      { kind: 'file', path: 'src/a.ts', text: 'src/a.ts' },
      { onOpen: () => undefined, onOpenInNewSurface: null, onCopy: () => undefined },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Copy path'],
    );
  });
});

describe('linkSurfaceTarget', () => {
  const artifact = (location: string, format: 'html' | 'markdown', source: 'file' | 'url') =>
    ({ key: location, source, format, name: location, displayPath: location, location }) as const;
  const report = artifact('/w/out/report.html', 'html', 'file');
  const plan = artifact('/w/plan.md', 'markdown', 'file');
  const site = artifact('https://example.com/a', 'html', 'url');
  const byReply = new Map([
    ['r1', { artifacts: [plan], byCandidate: new Map([['plan.md', plan]]) }],
    [
      'r2',
      {
        artifacts: [report, site],
        byCandidate: new Map([
          ['out/report.html', report],
          ['https://example.com/a#top', site],
        ]),
      },
    ],
  ]);
  const web = (href: string) => linkSurfaceTarget({ kind: 'web', href, text: 'x' }, byReply);
  const file = (path: string) => linkSurfaceTarget({ kind: 'file', path, text: 'x' }, byReply);

  test('a verified link opens its artifact at the place it names', () => {
    assert.deepEqual(file('out/report.html#results'), {
      kind: 'artifact',
      artifact: report,
      fragment: 'results',
    });
    assert.deepEqual(web('https://example.com/a#top'), {
      kind: 'artifact',
      artifact: site,
      fragment: 'top',
    });
  });

  test('any other web address opens as it is, verified markdown files also target a surface, and other files open nowhere', () => {
    assert.deepEqual(web('https://example.com/b#x'), {
      kind: 'url',
      url: 'https://example.com/b#x',
    });
    assert.equal(web('mailto:a@example.com'), null);
    assert.equal(web('#overview'), null);
    assert.deepEqual(file('plan.md'), {
      kind: 'artifact',
      artifact: plan,
      fragment: null,
    });
    assert.deepEqual(linkArtifactTarget({ kind: 'file', path: 'plan.md', text: 'x' }, byReply), {
      artifact: plan,
      fragment: null,
    });
    assert.equal(file('src/a.ts'), null);
    assert.equal(file('missing.html'), null);
  });
});

describe('buildArtifactMenuItems', () => {
  test('offers open in side panel, open in new surface, and copy address/path for all artifacts', () => {
    const actions: string[] = [];
    const urlItems = buildArtifactMenuItems(
      {
        key: 'http://localhost:5173/',
        source: 'url',
        format: 'html',
        name: 'localhost:5173',
        displayPath: 'localhost:5173',
        location: 'http://localhost:5173/',
      },
      {
        onOpenInSidePanel: () => actions.push('side'),
        onOpenInNewSurface: () => actions.push('surface'),
        onCopy: (text) => actions.push(`copy:${text}`),
      },
    );
    assert.deepEqual(
      urlItems.map((item) => item.label),
      ['Open in side panel', 'Open in new surface', 'Copy link address'],
    );
    urlItems.forEach((item) => item.onSelect());
    assert.deepEqual(actions, ['side', 'surface', 'copy:http://localhost:5173/']);

    const mdItems = buildArtifactMenuItems(
      {
        key: '/w/docs/plan.md',
        source: 'file',
        format: 'markdown',
        name: 'plan.md',
        displayPath: 'docs/plan.md',
        location: '/w/docs/plan.md',
      },
      {
        onOpenInSidePanel: () => undefined,
        onOpenInNewSurface: () => undefined,
        onCopy: () => undefined,
      },
    );
    assert.deepEqual(
      mdItems.map((item) => item.label),
      ['Open in side panel', 'Open in new surface', 'Copy path'],
    );
  });
});
