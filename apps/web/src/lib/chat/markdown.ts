/**
 * Markdown for agent replies, plus syntax highlighting and diff lines for tool details.
 *
 * Model output is untrusted. `markdown-it` runs with `html: false`, so raw HTML in a reply is
 * escaped as text and never parsed; its link validator drops `javascript:`, `vbscript:` and
 * non-image `data:` URLs; every web link opens a new browsing context with
 * `rel="noopener noreferrer"`. A link to a local file (`file:` or a bare path, as agents write
 * `[math.js](file:///tmp/math.js)`) never becomes an anchor: the page must not navigate to it, so it
 * renders as a styled, non-navigating label whose title is the path. Highlighted code is
 * `highlight.js` output, which escapes its input.
 * Diffs are never HTML at all: `diffLines` returns structured rows the component renders as React
 * nodes.
 */
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdownLanguage from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import MarkdownIt from 'markdown-it';

import type { ToolResultDetailWire } from '@isagi/shared/contracts';

import { chatMessageActionsCopy } from '../../copy/chat.js';
import { splitMentions } from './mentions.js';

// A small, common set keeps the bundle lean; anything else renders escaped and unhighlighted.
const languages = {
  bash,
  css,
  diff,
  go,
  javascript,
  json,
  markdown: markdownLanguage,
  python,
  rust,
  shell,
  sql,
  typescript,
  xml,
  yaml,
} as const;
for (const [name, language] of Object.entries(languages)) hljs.registerLanguage(name, language);
hljs.registerAliases(['ts', 'tsx', 'mts', 'cts'], { languageName: 'typescript' });
hljs.registerAliases(['js', 'jsx', 'mjs', 'cjs'], { languageName: 'javascript' });
hljs.registerAliases(['sh', 'zsh', 'console'], { languageName: 'bash' });
hljs.registerAliases(['html', 'svg'], { languageName: 'xml' });
hljs.registerAliases(['yml'], { languageName: 'yaml' });
hljs.registerAliases(['py'], { languageName: 'python' });
hljs.registerAliases(['md'], { languageName: 'markdown' });
hljs.registerAliases(['rs'], { languageName: 'rust' });

const escapeHtml = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** Highlighted, escaped HTML for `code`; plain escaped text for a language not registered. */
export function highlightCode(code: string, language: string | null): string {
  const name = language?.trim().toLowerCase() ?? '';
  if (name !== '' && hljs.getLanguage(name) !== undefined) {
    return hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
  }
  return escapeHtml(code);
}

/** The language name a fenced block declares (`ts`, `python title=x` → `ts`, `python`). */
const fenceLanguage = (info: string) => info.trim().split(/\s+/)[0] ?? '';

export const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: false,
  breaks: false,
})
  // An image would be a remote fetch the runtime's CSP (`img-src 'self' data: blob:`) blocks, so
  // it renders as a broken frame. `![alt](url)` stays literal text instead; a bare link still links.
  .disable('image');

/** `file:` URLs and scheme-less hrefs (`src/a.ts`, `/tmp/a.ts`) name local files, not pages. */
export const isFileReference = (href: string) =>
  /^file:/i.test(href) || (!/^[a-z][a-z\d+.-]*:/i.test(href) && !/^(#|\/\/)/.test(href));

/** The path a file reference names, for its title: `file:///tmp/a%20b.ts` → `/tmp/a b.ts`. */
export function fileReferencePath(href: string): string {
  const path = href.replace(/^file:\/\//i, '');
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

// markdown-it rejects `file:` outright, which leaves `[label](file:///…)` as raw text. Accept it here;
// `link_open` below renders it inert, and every other scheme keeps the default check.
const defaultValidateLink = markdown.validateLink.bind(markdown);
markdown.validateLink = (url) => /^file:/i.test(url.trim()) || defaultValidateLink(url);

markdown.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  const token = tokens[index];
  if (token === undefined) return '';
  const href = String(token.attrGet('href') ?? '');
  if (isFileReference(href)) {
    token.meta = { fileReference: true };
    const path = escapeHtml(fileReferencePath(href));
    return `<span class="md-file-link" data-file-path="${path}" title="${path}">`;
  }
  token.attrSet('target', '_blank');
  token.attrSet('rel', 'noopener noreferrer');
  return self.renderToken(tokens, index, options);
};
markdown.renderer.rules.link_close = (tokens, index, options, _env, self) => {
  // Links never nest, so the nearest opener is this link's.
  for (let at = index - 1; at >= 0; at--) {
    const open = tokens[at];
    if (open?.type !== 'link_open') continue;
    if ((open.meta as { fileReference?: boolean } | null)?.fileReference === true) return '</span>';
    break;
  }
  return self.renderToken(tokens, index, options);
};
// A wide table scrolls inside its own frame instead of widening the reply.
markdown.renderer.rules.table_open = () => '<div class="md-table"><table>\n';
markdown.renderer.rules.table_close = () => '</table></div>\n';
const CODE_COPY_ICON_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5h-.5a1.5 1.5 0 0 1-1.5-1.5V3a1.5 1.5 0 0 1 1.5-1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>';
const CODE_CHECK_ICON_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';

function codeHeadHtml(language: string): string {
  const label = language === '' ? '<span></span>' : `<span>${escapeHtml(language)}</span>`;
  const copyLabel = escapeHtml(chatMessageActionsCopy.copyCode);
  return `<div class="code-head">${label}<button type="button" class="ghost-icon-btn code-copy-btn" data-code-copy="true" title="${copyLabel}" aria-label="${copyLabel}"><span class="code-copy-icon">${CODE_COPY_ICON_SVG}</span><span class="code-check-icon">${CODE_CHECK_ICON_SVG}</span></button></div>`;
}

/** One fenced `mermaid` block extracted from rendered Markdown for interactive mounting. */
export interface MermaidBlockSpec {
  readonly source: string;
  /** False while a streaming reply has opened the fence without closing it yet. */
  readonly complete: boolean;
}

interface MarkdownRenderEnv {
  /** Agent names whose `@name` is marked in prose; code and link targets are left alone. */
  readonly mentions?: readonly string[] | undefined;
  readonly mermaidDiagrams: MermaidBlockSpec[];
  readonly sourceLines: readonly string[];
}

function isFenceClosed(
  lines: readonly string[],
  token: { readonly markup: string; readonly map: [number, number] | null },
): boolean {
  if (token.map === null) return true;
  const [startLine, endLine] = token.map;
  if (endLine <= startLine + 1) return false;
  const closingLine = lines[endLine - 1] ?? '';
  const stripped = closingLine.replace(/^[\s>]+/, '').trimEnd();
  const markerChar = token.markup[0];
  if (markerChar !== '`' && markerChar !== '~') return true;
  return stripped.length >= token.markup.length && [...stripped].every((ch) => ch === markerChar);
}

markdown.renderer.rules.fence = (tokens, index, _options, env) => {
  const token = tokens[index];
  if (token === undefined) return '';
  const language = fenceLanguage(token.info);
  const renderEnv = env as Partial<MarkdownRenderEnv> | undefined;
  if (language.toLowerCase() === 'mermaid' && renderEnv?.mermaidDiagrams !== undefined) {
    const diagramIndex = renderEnv.mermaidDiagrams.length;
    const complete =
      renderEnv.sourceLines === undefined ? true : isFenceClosed(renderEnv.sourceLines, token);
    renderEnv.mermaidDiagrams.push({ source: token.content, complete });
    return `<div class="md-mermaid-slot" data-mermaid-index="${diagramIndex}"></div>`;
  }
  return `<div class="code-block">${codeHeadHtml(language)}<pre><code class="hljs">${highlightCode(token.content, language)}</code></pre></div>`;
};
markdown.renderer.rules.code_block = (tokens, index) => {
  const token = tokens[index];
  return token === undefined
    ? ''
    : `<div class="code-block">${codeHeadHtml('')}<pre><code>${escapeHtml(token.content)}</code></pre></div>`;
};

const renderText = markdown.renderer.rules.text;
markdown.renderer.rules.text = (tokens, index, options, env, self) => {
  const names = (env as Partial<MarkdownRenderEnv> | undefined)?.mentions;
  const content = tokens[index]?.content ?? '';
  if (names === undefined || names.length === 0 || !content.includes('@')) {
    return renderText?.(tokens, index, options, env, self) ?? escapeHtml(content);
  }
  return splitMentions(content, names)
    .map((part) =>
      part.mention
        ? `<span class="md-mention">${escapeHtml(part.text)}</span>`
        : escapeHtml(part.text),
    )
    .join('');
};

/**
 * Safe HTML for one Markdown block, with fenced `mermaid` blocks extracted into placeholder slots
 * (`[data-mermaid-index]`) so `<Markdown>` can portal interactive diagram viewers into them.
 */
export function renderMarkdown(
  source: string,
  mentions?: readonly string[] | undefined,
): {
  readonly html: string;
  readonly diagrams: readonly MermaidBlockSpec[];
} {
  const mermaidDiagrams: MermaidBlockSpec[] = [];
  const html = markdown.render(source, {
    mentions,
    mermaidDiagrams,
    sourceLines: source.split('\n'),
  } satisfies MarkdownRenderEnv);
  return { html, diagrams: mermaidDiagrams };
}

/** Shared delegated click handler for the subtle copy button inside `.code-block` headers. */
export function handleMarkdownCodeCopyClick(event: { readonly target: EventTarget | null }): void {
  const target =
    event.target instanceof Element ? event.target.closest('[data-code-copy="true"]') : null;
  if (!(target instanceof HTMLButtonElement)) return;
  const code = target.closest('.code-block')?.querySelector('pre code')?.textContent ?? '';
  const write = navigator.clipboard?.writeText(code);
  if (!write) return;
  void write
    .then(() => {
      target.dataset.copied = 'true';
      window.setTimeout(() => {
        delete target.dataset.copied;
      }, 1200);
    })
    .catch(() => undefined);
}

// One-line labels (a plan's title) take code spans, emphasis and escapes, never links or blocks, so
// they stay safe inside a button.
const inlineMarkdown = new MarkdownIt('zero', { html: false }).enable([
  'backticks',
  'emphasis',
  'escape',
  'entity',
]);

/** Safe inline HTML for a one-line label: `add \`subtract\`` → `add <code>subtract</code>`. */
export function renderInlineMarkdown(source: string): string {
  return inlineMarkdown.renderInline(source);
}

/** A one-line label as plain text, its markdown marks dropped: `add \`subtract\`` → `add subtract`. */
export function inlineMarkdownText(source: string): string {
  return inlineMarkdown
    .parseInline(source, {})
    .flatMap((token) => token.children ?? [])
    .map((child) => (child.type === 'text' || child.type === 'code_inline' ? child.content : ''))
    .join('');
}

/**
 * Splits a streaming reply into top-level blocks at blank lines outside code fences, so each block
 * mounts once (and sweeps in once) while only the last one keeps growing.
 */
export function splitMarkdownBlocks(source: string): readonly string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of source.split('\n')) {
    const marker = /^\s{0,3}(```|~~~)/.exec(line)?.[1] ?? null;
    if (marker !== null) {
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
    }
    if (fence === null && line.trim() === '' && current.length > 0) {
      blocks.push(current.join('\n'));
      current = [];
      continue;
    }
    if (line.trim() === '' && current.length === 0) continue;
    current.push(line);
  }
  if (current.length > 0) blocks.push(current.join('\n'));
  return blocks;
}

/** One line of a diff, ready for `.diff-add` / `.diff-del` styling. */
export interface DiffLine {
  readonly kind: 'add' | 'del' | 'ctx' | 'hunk';
  readonly text: string;
}

/** Above this many lines a side, the diff shows the change whole instead of computing a match. */
const maxDiffLines = 400;

function parseUnified(unified: string): DiffLine[] {
  const lines: DiffLine[] = [];
  for (const line of unified.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('@@')) lines.push({ kind: 'hunk', text: line });
    else if (line.startsWith('+')) lines.push({ kind: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) lines.push({ kind: 'del', text: line.slice(1) });
    else if (line.startsWith(' ')) lines.push({ kind: 'ctx', text: line.slice(1) });
    else if (line.length > 0 && !line.startsWith('\\')) lines.push({ kind: 'ctx', text: line });
  }
  return lines;
}

/** A line-level diff of two texts by longest common subsequence. */
function diffTexts(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  if (a.length > maxDiffLines || b.length > maxDiffLines) {
    return [
      ...a.map((text) => ({ kind: 'del' as const, text })),
      ...b.map((text) => ({ kind: 'add' as const, text })),
    ];
  }
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'ctx', text: a[i]! });
      i++;
      j++;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      lines.push({ kind: 'del', text: a[i]! });
      i++;
    } else {
      lines.push({ kind: 'add', text: b[j]! });
      j++;
    }
  }
  while (i < a.length) lines.push({ kind: 'del', text: a[i++]! });
  while (j < b.length) lines.push({ kind: 'add', text: b[j++]! });
  return lines;
}

/** The rows of a `diff` tool detail: its unified diff when given, else before against after. */
export function diffLines(
  detail: Extract<ToolResultDetailWire, { kind: 'diff' }>,
): readonly DiffLine[] {
  if (detail.unified !== undefined && detail.unified.trim() !== '')
    return parseUnified(detail.unified);
  return diffTexts(detail.before ?? '', detail.after ?? '');
}
