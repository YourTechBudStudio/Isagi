/**
 * Pure slash-menu catalog, VS Code-style fuzzy matching, grouping, capping, highlight-span and
 * keyboard-action logic for the GUI composer. Local commands win over colliding harness skills
 * (for example, local `/plan` shadows a harness-reported `plan` command when Plan Mode is
 * supported).
 */
import type { GuiSkill } from '@isagi/shared/contracts';

/** Maximum number of slash options shown at once (both on bare `/` and while filtering). */
export const MAX_SLASH_OPTIONS = 8;

/** A client-side command: handled by Isagi, never sent to the agent. */
export type LocalCommand = 'new' | 'clear' | 'usage' | 'context' | 'plan' | 'resume';

export type SlashOptionKind = 'command' | 'skill';

export type SlashMatchKind = 'none' | 'exact' | 'prefix' | 'substring' | 'fuzzy';

export interface LocalCommandCopy {
  readonly name: string;
  readonly description: string;
}

export interface SlashOption {
  readonly name: string;
  readonly description: string;
  readonly kind: SlashOptionKind;
  readonly local: LocalCommand | null;
  /** How strongly the current query matched this option; governs implicit Enter acceptance. */
  readonly matchKind: SlashMatchKind;
  /** Matched character indices inside `name.slice(1)` (the bare name after `/`). */
  readonly matchIndices: readonly number[];
}

export interface TextSegment {
  readonly text: string;
  readonly matched: boolean;
}

export interface FuzzyMatchResult {
  readonly score: number;
  readonly kind: SlashMatchKind;
  readonly indices: readonly number[];
}

export type ComposerKeyAction =
  | { readonly type: 'move'; readonly delta: 1 | -1 }
  | { readonly type: 'dismiss' }
  | { readonly type: 'select'; readonly option: SlashOption }
  | { readonly type: 'removeLastSkill' }
  | { readonly type: 'send'; readonly queue: boolean }
  | { readonly type: 'noop' };

/** The token being typed at the end of the text, if it is a `/` word. */
export const slashToken = (text: string): string | null =>
  /(?:^|\s)(\/\S*)$/.exec(text)?.[1] ?? null;

/** Removes a trailing `/token` being completed from the draft text. */
export const withoutSlashToken = (text: string): string =>
  text.replace(/(?:^|\s)\/\S*$/, '').trimStart();

const isWordBoundary = (text: string, index: number): boolean => {
  if (index === 0) return true;
  const prev = text[index - 1];
  return prev === '-' || prev === '_' || prev === ':';
};

/**
 * VS Code Cmd+P style fuzzy subsequence matcher. Prefers exact matches, prefixes, contiguous
 * substrings, word-boundary hits, consecutive character runs, and shorter names.
 */
export function fuzzyMatch(text: string, query: string): FuzzyMatchResult | null {
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (q === '') return { score: 0, kind: 'none', indices: [] };
  if (t === q) {
    return {
      score: 1000,
      kind: 'exact',
      indices: Array.from({ length: t.length }, (_, i) => i),
    };
  }

  const subIndex = t.indexOf(q);
  if (subIndex === 0) {
    return {
      score: 850 - (t.length - q.length),
      kind: 'prefix',
      indices: Array.from({ length: q.length }, (_, i) => i),
    };
  }

  const indices: number[] = [];
  let cursor = 0;
  let score = 0;
  let prev = -1;

  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    let preferred = -1;
    let fallback = -1;
    for (let j = cursor; j < t.length; j++) {
      if (t[j] !== ch) continue;
      if (fallback === -1) fallback = j;
      if ((prev !== -1 && j === prev + 1) || isWordBoundary(t, j)) {
        preferred = j;
        break;
      }
    }
    const pick = preferred !== -1 ? preferred : fallback;
    if (pick === -1) return null;
    indices.push(pick);

    const consecutive = prev !== -1 && pick === prev + 1;
    if (consecutive) score += 28;
    else if (isWordBoundary(t, pick)) score += 22;
    else score += 6;

    if (prev !== -1) score -= Math.min(8, pick - prev - 1);
    prev = pick;
    cursor = pick + 1;
  }

  if (subIndex > 0) score += 80;
  score -= t.length * 0.5;
  return {
    score,
    kind: subIndex > 0 ? 'substring' : 'fuzzy',
    indices,
  };
}

/** Splits `text` into contiguous plain and matched segments for `<mark>` highlighting. */
export function highlightIndices(text: string, indices: readonly number[]): readonly TextSegment[] {
  if (indices.length === 0 || text.length === 0) {
    return [{ text, matched: false }];
  }
  const matchedSet = new Set(indices);
  const segments: TextSegment[] = [];
  let currentText = '';
  let currentMatched = matchedSet.has(0);

  for (let i = 0; i < text.length; i++) {
    const hit = matchedSet.has(i);
    if (hit !== currentMatched && currentText.length > 0) {
      segments.push({ text: currentText, matched: currentMatched });
      currentText = '';
      currentMatched = hit;
    }
    currentText += text[i];
  }
  if (currentText.length > 0) {
    segments.push({ text: currentText, matched: currentMatched });
  }
  return segments;
}

/**
 * Decides what a keydown inside the composer textarea should do.
 *
 * When the slash menu is open:
 * - `ArrowDown` / `ArrowUp` move the highlight; `Escape` dismisses the menu.
 * - `Tab` always accepts the highlighted option.
 * - `Enter` (without Shift) accepts the highlighted option only when the user explicitly moved the
 *   highlight or the active option is an exact/prefix match; otherwise it falls through to `send`
 *   so prose ending in a loose path or unknown `/word` (e.g. `clean up /tmp`) still sends verbatim.
 */
export function resolveComposerKeyAction(input: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly isComposing: boolean;
  readonly slashOpen: boolean;
  readonly options: readonly SlashOption[];
  readonly activeIndex: number | null;
  readonly explicitNavigation: boolean;
  readonly skillCount: number;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
}): ComposerKeyAction {
  if (input.isComposing) return { type: 'noop' };

  if (input.slashOpen && input.options.length > 0) {
    if (input.key === 'ArrowDown') return { type: 'move', delta: 1 };
    if (input.key === 'ArrowUp') return { type: 'move', delta: -1 };
    if (input.key === 'Escape') return { type: 'dismiss' };
    if (input.key === 'Tab') {
      const chosen = input.options[input.activeIndex ?? 0];
      if (chosen) return { type: 'select', option: chosen };
    }
    if (input.key === 'Enter' && !input.shiftKey) {
      const chosen = input.options[input.activeIndex ?? 0];
      if (
        chosen !== undefined &&
        (input.explicitNavigation || chosen.matchKind === 'exact' || chosen.matchKind === 'prefix')
      ) {
        return { type: 'select', option: chosen };
      }
    }
  }

  if (
    input.key === 'Backspace' &&
    input.skillCount > 0 &&
    input.selectionStart === 0 &&
    input.selectionEnd === 0
  ) {
    return { type: 'removeLastSkill' };
  }

  if (input.key === 'Enter' && !input.shiftKey) {
    return { type: 'send', queue: input.metaKey || input.ctrlKey };
  }

  return { type: 'noop' };
}

interface CatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly kind: SlashOptionKind;
  readonly local: LocalCommand | null;
}

const normalizeSlashName = (raw: string): string | null => {
  const bare = raw.trim().replace(/^\/+/, '');
  return bare === '' ? null : `/${bare}`;
};

function parseSlashQuery(rawQuery: string): {
  readonly scope: SlashOptionKind | 'all';
  readonly query: string;
} {
  const trimmed = rawQuery.trim();
  if (/^skills?:/i.test(trimmed)) {
    return { scope: 'skill', query: trimmed.replace(/^skills?:/i, '') };
  }
  if (/^(?:cmd|commands?):/i.test(trimmed)) {
    return { scope: 'command', query: trimmed.replace(/^(?:cmd|commands?):/i, '') };
  }
  return { scope: 'all', query: trimmed };
}

/**
 * Builds the deduplicated, grouped (`command` then `skill`), fuzzy-ranked, and capped slash-command
 * option list for a query string (without the leading `/`). Supports optional `skill:` / `cmd:`
 * scope prefixes.
 */
export function buildSlashOptions(input: {
  readonly query: string;
  readonly planSupported: boolean;
  readonly resumeSupported?: boolean | undefined;
  readonly skills: readonly GuiSkill[];
  readonly localCommands: {
    readonly new: LocalCommandCopy;
    readonly clear: LocalCommandCopy;
    readonly usage: LocalCommandCopy;
    readonly context: LocalCommandCopy;
    readonly plan: LocalCommandCopy;
    readonly resume?: LocalCommandCopy | undefined;
  };
  readonly limit?: number;
}): readonly SlashOption[] {
  const limit = input.limit ?? MAX_SLASH_OPTIONS;
  const catalog: CatalogEntry[] = [];
  const seen = new Set<string>();

  const addEntry = (
    rawName: string,
    description: string,
    kind: SlashOptionKind,
    local: LocalCommand | null,
  ) => {
    const name = normalizeSlashName(rawName);
    if (name === null) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    catalog.push({ name, description, kind, local });
  };

  addEntry(input.localCommands.new.name, input.localCommands.new.description, 'command', 'new');
  addEntry(
    input.localCommands.clear.name,
    input.localCommands.clear.description,
    'command',
    'clear',
  );
  addEntry(
    input.localCommands.usage.name,
    input.localCommands.usage.description,
    'command',
    'usage',
  );
  addEntry(
    input.localCommands.context.name,
    input.localCommands.context.description,
    'command',
    'context',
  );
  if (input.planSupported) {
    addEntry(
      input.localCommands.plan.name,
      input.localCommands.plan.description,
      'command',
      'plan',
    );
  }
  if (input.resumeSupported === true && input.localCommands.resume !== undefined) {
    addEntry(
      input.localCommands.resume.name,
      input.localCommands.resume.description,
      'command',
      'resume',
    );
  }
  for (const skill of input.skills) {
    addEntry(skill.name, skill.description, 'skill', null);
  }

  const { scope, query } = parseSlashQuery(input.query);
  const rankKind = (kind: SlashOptionKind): SlashOption[] => {
    if (scope !== 'all' && scope !== kind) return [];
    const subset = catalog.filter((entry) => entry.kind === kind);
    if (query === '') {
      return subset.map((entry) => ({ ...entry, matchKind: 'none', matchIndices: [] }));
    }
    const ranked: Array<{ readonly score: number; readonly option: SlashOption }> = [];
    for (const entry of subset) {
      const match = fuzzyMatch(entry.name.slice(1), query);
      if (match === null) continue;
      ranked.push({
        score: match.score,
        option: {
          ...entry,
          matchKind: match.kind,
          matchIndices: match.indices,
        },
      });
    }
    ranked.sort((a, b) => b.score - a.score);
    return ranked.map((item) => item.option);
  };

  return [...rankKind('command'), ...rankKind('skill')].slice(0, limit);
}
