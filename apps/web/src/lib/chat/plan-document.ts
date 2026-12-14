/**
 * What the plan shelf and the plan reader show about a plan, derived from its markdown alone: a
 * summary, numbered sections with their step counts, the files it touches and a reading time. Pure
 * and shared, so the shelf's outline and the reader's scroll-spy use the same section ids.
 *
 * A plan's sections are its shallowest headings below a lone leading title (`# Plan` then `## …`).
 * Steps are a section's top-level ordered-list items. Files are inline-code spans that look like
 * paths (see `collectFiles`). Fenced code is never read for structure.
 */

interface PlanSection {
  /** Unique within the plan; used as `data-section` and for jumps. */
  readonly id: string;
  readonly title: string;
  readonly steps: number;
  /** The section's markdown without its heading. */
  readonly markdown: string;
}

export interface PlanDocumentView {
  /** Markdown before the first section (or the first paragraph, when it all reads as one). */
  readonly summary: string;
  readonly sections: readonly PlanSection[];
  readonly files: readonly string[];
  readonly steps: number;
  readonly readMinutes: number;
}

const wordsPerMinute = 230;
const headingPattern = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const orderedItemPattern = /^\d+[.)]\s+/;
const fencePattern = /^\s{0,3}(```|~~~)/;
const inlineCodePattern = /`([^`\n]+)`/g;
// Path-shaped, no spaces or scheme: `src/a.ts`, `config.yaml`, `apps/web/`.
const pathShapePattern = /^[\w@.~-][\w@.~/-]*$/;
// The extensions a bare `name.ext` must end in to count as a file, so identifiers like
// `assert.equal`, `console.log` or `array.map` do not.
const fileExtensions = new Set(
  (
    'ts tsx mts cts js jsx mjs cjs json jsonc json5 md mdx txt yaml yml toml ini cfg conf env lock ' +
    'sh bash zsh fish ps1 py pyi rb rs go java kt kts swift c h cc cpp hpp cs fs php lua pl r ' +
    'scala dart ex exs erl hs ml clj vue svelte astro html htm css scss sass less xml svg png jpg ' +
    'jpeg gif webp ico pdf csv tsv sql graphql gql proto prisma tf hcl nix gradle mk cmake ' +
    'dockerfile zig wasm patch diff log'
  ).split(' '),
);
// Extensionless names that are files by convention.
const knownFileNames =
  /^(?:\.[\w.-]+|Makefile|Dockerfile|Containerfile|Justfile|Procfile|Gemfile|Rakefile|Brewfile|LICENSE|README|CHANGELOG|CODEOWNERS)$/;
// Identifiers that happen to end in a file extension (`console.log` is a call, not a log file).
const notFiles = new Set(['console.log', 'process.env', 'import.meta']);
// A clause that says a file is not part of the change: "No `package.json` is needed", "Don't edit
// `a.ts`". Before the span any negation counts; after it, only one about the file itself, so
// "Update `a.ts` so it does not throw" still touches `a.ts`.
const negationPattern = /\b(?:no|not|never|without|nor|neither|none|avoid|skip)\b|n't\b/i;
const negatedAfterPattern =
  /^\W*(?:(?:is|are|stays?|remains?|can stay|should stay)\s+(?:not\b|unchanged|untouched|as[- ]is)|(?:is|are)n't\b|(?:unchanged|untouched|alone|as[- ]is)\b)/i;
// Sections that reference files rather than change them; files only named there are dropped.
const referenceSectionPattern =
  /\b(?:verif\w*|validat\w*|risks?|assumptions?|out of scope|non-goals?|alternatives?|open questions?|references?)\b/i;
// A section that lists exactly the files the plan touches.
const filesSectionPattern = /^(?:(?:touched|changed|affected|modified|key)\s+)?files\b/i;

interface Line {
  readonly text: string;
  readonly inFence: boolean;
}

function scanLines(markdown: string): readonly Line[] {
  const lines: Line[] = [];
  let fence: string | null = null;
  for (const text of markdown.split('\n')) {
    const marker = fencePattern.exec(text)?.[1] ?? null;
    if (marker !== null) {
      lines.push({ text, inFence: true });
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
      continue;
    }
    lines.push({ text, inFence: fence !== null });
  }
  return lines;
}

function headingOf(line: Line): { readonly level: number; readonly title: string } | null {
  if (line.inFence) return null;
  const match = headingPattern.exec(line.text);
  if (match === null) return null;
  return { level: match[1]?.length ?? 1, title: match[2] ?? '' };
}

/** `2. Worker: attach` → `Worker: attach`; `**Tests**` → `Tests`. */
function cleanTitle(raw: string): string {
  return raw
    .replace(/^\d+[.)]\s+/, '')
    .replace(/^(\*\*|__)(.*)\1$/, '$2')
    .trim();
}

function slug(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base === '' ? 'section' : base;
}

function countSteps(lines: readonly Line[]): number {
  let steps = 0;
  for (const line of lines) {
    if (!line.inFence && orderedItemPattern.test(line.text)) steps += 1;
  }
  return steps;
}

/** `./a.ts:12` → `a.ts`; `null` when the span is not a plausible file path. */
function filePath(span: string): string | null {
  const candidate = span
    .trim()
    .replace(/(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)$/, '')
    .replace(/^(?:\.\/)+/, '');
  if (!pathShapePattern.test(candidate) || notFiles.has(candidate)) return null;
  // A version (`0.3.0`) or a bare number is not a file.
  if (/^[\d.]+$/.test(candidate)) return null;
  const name = candidate.split('/').at(-1) ?? '';
  // A directory (`apps/web/`) or a nested path (`apps/runtime/src`), but not a scoped package
  // (`@isagi/shared`) or a ref (`origin/main`).
  if (name === '') return candidate.includes('/') ? candidate : null;
  if (knownFileNames.test(name)) return candidate;
  const extension = /\.([A-Za-z][\w]{0,9})$/.exec(name)?.[1];
  if (extension !== undefined)
    return fileExtensions.has(extension.toLowerCase()) ? candidate : null;
  return candidate.split('/').length >= 3 && !candidate.startsWith('@') ? candidate : null;
}

interface FileMention {
  readonly path: string;
  readonly negated: boolean;
  /** The section the mention sits in; `null` before the first heading. */
  readonly section: string | null;
}

function fileMentions(markdown: string): readonly FileMention[] {
  const mentions: FileMention[] = [];
  let section: string | null = null;
  for (const line of scanLines(markdown)) {
    if (line.inFence) continue;
    const heading = headingOf(line);
    if (heading !== null) section = cleanTitle(heading.title);
    for (const match of line.text.matchAll(inlineCodePattern)) {
      const path = filePath(match[1] ?? '');
      if (path === null) continue;
      const at = match.index;
      const end = at + match[0].length;
      // The clause around the span: back to the last sentence, clause or dash break, and on to
      // the next one.
      const start = /.*(?:[.!?;,:]|\s[—–-])\s/.exec(line.text.slice(0, at))?.[0].length ?? 0;
      const stop = line.text.slice(end).search(/[.!?;,](?:\s|$)|\s[—–-]\s/);
      const after = line.text.slice(end, stop === -1 ? undefined : end + stop);
      const negated =
        negationPattern.test(line.text.slice(start, at)) || negatedAfterPattern.test(after);
      mentions.push({ path, negated, section });
    }
  }
  return mentions;
}

/**
 * The files a plan touches, in first-mention order and deduplicated (`./a.ts` is `a.ts`). A
 * heuristic over inline-code spans: a bare `name.ext` needs a known file extension, so `node:test`
 * and `assert.equal` are not files. A `Files` section, when it names any, is the list. Otherwise a
 * file only ever named in a negated clause ("No `package.json` is needed") or only in a reference
 * section (verification, risks, assumptions) is dropped, unless that would drop every file.
 */
function collectFiles(markdown: string): readonly string[] {
  const mentions = fileMentions(markdown);
  const unique = (list: readonly FileMention[]) => [...new Set(list.map((item) => item.path))];
  const listed = mentions.filter(
    (item) => item.section !== null && filesSectionPattern.test(item.section) && !item.negated,
  );
  if (listed.length > 0) return unique(listed);
  const affirmed = mentions.filter((item) => !item.negated);
  const changed = affirmed.filter(
    (item) => item.section === null || !referenceSectionPattern.test(item.section),
  );
  return unique(changed.length > 0 ? changed : affirmed);
}

function firstParagraph(lines: readonly Line[]): { summary: string; rest: readonly Line[] } {
  let start = 0;
  while (start < lines.length && lines[start]?.text.trim() === '') start += 1;
  let end = start;
  while (end < lines.length && lines[end]?.text.trim() !== '' && !lines[end]?.inFence) end += 1;
  return {
    summary: lines
      .slice(start, end)
      .map((line) => line.text)
      .join('\n'),
    rest: lines.slice(end),
  };
}

const joinLines = (lines: readonly Line[]) =>
  lines
    .map((line) => line.text)
    .join('\n')
    .trim();

export function parsePlanDocument(markdown: string): PlanDocumentView {
  let lines = scanLines(markdown.replace(/\r\n?/g, '\n'));
  // A lone leading `# Title` is the plan's name, which the header already shows.
  const headings = lines.flatMap((line, index) => {
    const heading = headingOf(line);
    return heading === null ? [] : [{ ...heading, index }];
  });
  const first = headings[0];
  if (
    first !== undefined &&
    first.level === 1 &&
    headings.filter((heading) => heading.level === 1).length === 1 &&
    headings.length > 1 &&
    lines.slice(0, first.index).every((line) => line.text.trim() === '')
  ) {
    lines = lines.slice(first.index + 1);
  }

  const remaining = lines.flatMap((line, index) => {
    const heading = headingOf(line);
    return heading === null ? [] : [{ ...heading, index }];
  });
  const level = remaining.reduce((min, heading) => Math.min(min, heading.level), 7);

  const sections: PlanSection[] = [];
  const usedIds = new Map<string, number>();
  let summaryLines: readonly Line[] = lines;
  if (level <= 6) {
    const starts = remaining.filter((heading) => heading.level === level);
    summaryLines = lines.slice(0, starts[0]?.index ?? lines.length);
    starts.forEach((heading, position) => {
      const body = lines.slice(heading.index + 1, starts[position + 1]?.index ?? lines.length);
      const title = cleanTitle(heading.title);
      const base = slug(title);
      const seen = usedIds.get(base) ?? 0;
      usedIds.set(base, seen + 1);
      sections.push({
        id: seen === 0 ? base : `${base}-${seen + 1}`,
        title,
        steps: countSteps(body),
        markdown: joinLines(body),
      });
    });
  }

  let summary = joinLines(summaryLines);
  if (sections.length === 0) {
    // No headings: the first paragraph is the summary and the rest is one untitled section.
    const split = firstParagraph(lines);
    summary = split.summary.trim();
    const rest = joinLines(split.rest);
    if (rest !== '') {
      sections.push({ id: 'plan', title: 'Plan', steps: countSteps(split.rest), markdown: rest });
    }
  }

  const words = markdown.split(/\s+/).filter((word) => word.length > 0).length;
  return {
    summary,
    sections,
    files: collectFiles(markdown),
    steps: sections.reduce((total, section) => total + section.steps, 0),
    readMinutes: Math.max(1, Math.round(words / wordsPerMinute)),
  };
}

/**
 * A block of agent text that reads as a plan document (a heading with more after it), as Codex's
 * plan item does: its first heading is the title, and the body is what follows when that heading
 * opens the text. `null` for anything else, such as a one-line status or a step checklist.
 */
export function planDocumentHeading(
  markdown: string,
): { readonly title: string; readonly body: string } | null {
  const lines = scanLines(markdown.replace(/\r\n?/g, '\n'));
  const index = lines.findIndex((line) => headingOf(line) !== null);
  const heading = index === -1 ? null : headingOf(lines[index]!);
  if (heading === null) return null;
  const rest = lines.slice(index + 1);
  if (!rest.some((line) => line.text.trim() !== '')) return null;
  const opens = lines.slice(0, index).every((line) => line.text.trim() === '');
  return { title: cleanTitle(heading.title), body: opens ? joinLines(rest) : joinLines(lines) };
}
