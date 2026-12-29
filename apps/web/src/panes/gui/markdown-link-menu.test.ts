import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildMarkdownLinkMenuItems,
  findMarkdownLinkTarget,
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
      { onOpen: (href) => opened.push(href), onCopy: (text) => copied.push(text) },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Open link', 'Copy link address', 'Copy link text'],
    );
    items[0]?.onSelect();
    items[1]?.onSelect();
    items[2]?.onSelect();
    assert.deepEqual(opened, ['https://example.com/docs']);
    assert.deepEqual(copied, ['https://example.com/docs', 'Docs']);
  });

  test('omits redundant copy link text when a bare URL is its own label', () => {
    const items = buildMarkdownLinkMenuItems(
      { kind: 'web', href: 'https://example.com', text: 'https://example.com' },
      { onOpen: () => undefined, onCopy: () => undefined },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Open link', 'Copy link address'],
    );
  });

  test('omits open link for fragment-only hrefs', () => {
    const items = buildMarkdownLinkMenuItems(
      { kind: 'web', href: '#overview', text: 'Overview' },
      { onOpen: () => undefined, onCopy: () => undefined },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Copy link address', 'Copy link text'],
    );
  });

  test('offers copy path and copy link text for local file links', () => {
    const copied: string[] = [];
    const items = buildMarkdownLinkMenuItems(
      { kind: 'file', path: '/tmp/math.js', text: 'math.js' },
      { onOpen: () => undefined, onCopy: (text) => copied.push(text) },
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
      { onOpen: () => undefined, onCopy: () => undefined },
    );
    assert.deepEqual(
      items.map((item) => item.label),
      ['Copy path'],
    );
  });
});
