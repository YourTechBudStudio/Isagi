/**
 * Pure slash-menu catalog, VS Code-style fuzzy matching, grouping, capping, highlight-span and
 * keyboard-action logic for the GUI composer. Local commands win over colliding harness skills
 * (for example, local `/plan` shadows a harness-reported `plan` command when Plan Mode is
 * supported).
 */
import type { GuiSkill } from '@isagi/shared/contracts';

/** Maximum number of slash options shown at once (both on bare `/` and while filtering). */
export const MAX_SLASH_OPTIONS = 10;

/** A client-side command: handled by Isagi, never sent to the agent. */
export type LocalCommand =
  | 'new'
  | 'clear'
  | 'compact'
  | 'model'
  | 'usage'
  | 'context'
  | 'plan'
  | 'resume'
  | 'delete';

export type SlashOptionKind = 'command' | 'skill';

export type SlashMatchKind = 'none' | 'exact' | 'prefix' | 'substring' | 'fuzzy';

export interface LocalCommandCopy {
  readonly name: string;
  readonly description: string;
}

export interface LocalCommandCatalog {
  readonly new: LocalCommandCopy;
  readonly clear: LocalCommandCopy;
  readonly compact?: LocalCommandCopy | undefined;
  readonly model: LocalCommandCopy;
  readonly usage: LocalCommandCopy;
  readonly context: LocalCommandCopy;
  readonly plan: LocalCommandCopy;
  readonly resume: LocalCommandCopy;
  readonly delete: LocalCommandCopy;
}

export interface SlashTokenMatch {
  readonly token: string;
  readonly start: number;
  readonly end: number;
}

export interface LeadingLocalCommandMatch {
  readonly command: LocalCommand;
  readonly match: SlashTokenMatch;
  /** Optional trailing text consumed as an argument (used by `/compact [instructions]`). */
  readonly argument?: string | undefined;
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
  | { readonly type: 'cycleEffort'; readonly delta: 1 | -1 }
  | { readonly type: 'consume' }
  | { readonly type: 'send'; readonly queue: boolean }
  | { readonly type: 'noop' };

/**
 * Finds the active `/token` span ending at `caret` (defaulting to the end of `text`).
 *
 * Inspects only the text immediately preceding `caret` so a `/` typed at the start (or middle) of
 * existing draft text activates the switcher even with no separating space.
 */
export function findSlashToken(text: string, caret: number = text.length): SlashTokenMatch | null {
  const pos = Math.max(0, Math.min(caret, text.length));
  const match = /(?:^|\s)(\/\S*)$/.exec(text.slice(0, pos));
  if (match === null) return null;
  const token = match[1]!;
  return { token, start: pos - token.length, end: pos };
}

/**
 * Removes the matched `/token` span from `text`, preserving surrounding text and cleaning up at
 * most one adjacent horizontal space. When `chosenName` is provided and the text starting at
 * `match.start` already contains that full command/skill token (e.g. editing mid-token at caret 3
 * in `/review fix`), removes the full token rather than leaving its suffix behind.
 */
export function removeSlashToken(
  text: string,
  match: SlashTokenMatch,
  chosenName?: string,
): { readonly text: string; readonly caret: number } {
  let end = match.end;
  if (chosenName !== undefined) {
    const candidateEnd = match.start + chosenName.length;
    if (
      candidateEnd > end &&
      candidateEnd <= text.length &&
      text.slice(match.start, candidateEnd).toLowerCase() === chosenName.toLowerCase() &&
      (candidateEnd === text.length || /\s/.test(text[candidateEnd]!))
    ) {
      end = candidateEnd;
    }
  }

  const before = text.slice(0, match.start);
  const after = text.slice(end);

  if (before === '') {
    return { text: after.replace(/^[ \t]/, ''), caret: 0 };
  }

  if (after === '') {
    const nextBefore = before.replace(/[ \t]+$/, '');
    return { text: nextBefore, caret: nextBefore.length };
  }

  if (/[ \t\n]$/.test(before) && /^[ \t]/.test(after)) {
    return { text: `${before}${after.slice(1)}`, caret: before.length };
  }

  return { text: `${before}${after}`, caret: before.length };
}

function enabledLocalCommands(
  localCommands: LocalCommandCatalog,
  flags: {
    readonly planSupported: boolean;
    readonly resumeSupported: boolean;
    readonly compactSupported?: boolean | undefined;
  },
): ReadonlyArray<readonly [LocalCommand, LocalCommandCopy]> {
  return [
    ['new', localCommands.new],
    ['clear', localCommands.clear],
    ...(flags.compactSupported && localCommands.compact
      ? ([['compact', localCommands.compact]] as const)
      : []),
    ['model', localCommands.model],
    ['usage', localCommands.usage],
    ['context', localCommands.context],
    ...(flags.planSupported ? ([['plan', localCommands.plan]] as const) : []),
    ...(flags.resumeSupported ? ([['resume', localCommands.resume]] as const) : []),
    ['delete', localCommands.delete],
  ];
}

const DESTRUCTIVE_LOCAL_COMMANDS: ReadonlySet<LocalCommand> = new Set(['delete']);

const isDestructiveLocalCommand = (command: LocalCommand | null): boolean =>
  command !== null && DESTRUCTIVE_LOCAL_COMMANDS.has(command);

/**
 * Matches an enabled local command at the start of `text` (even when followed by trailing prompt
 * text, except for destructive commands like `/delete` which only match when they are the entire
 * draft), returning the command and its token span so callers can strip only the command token.
 */
export function matchLeadingLocalCommand(input: {
  readonly text: string;
  readonly planSupported: boolean;
  readonly resumeSupported: boolean;
  readonly compactSupported?: boolean | undefined;
  readonly localCommands: LocalCommandCatalog;
}): LeadingLocalCommandMatch | null {
  const leading = /^([ \t]*)(\/\S+)(?=$|\s)/.exec(input.text);
  if (leading === null) return null;
  const start = leading[1]!.length;
  const token = leading[2]!;
  const end = start + token.length;
  const needle = token.toLowerCase();
  for (const [command, copy] of enabledLocalCommands(input.localCommands, input)) {
    const name = normalizeSlashName(copy.name);
    if (name !== null && name.toLowerCase() === needle) {
      const trailing = input.text.slice(end).trim();
      if (isDestructiveLocalCommand(command) && trailing !== '') {
        return null;
      }
      const argument = command === 'compact' && trailing !== '' ? trailing : undefined;
      return {
        command,
        match: { token, start, end },
        ...(argument !== undefined ? { argument } : {}),
      };
    }
  }
  return null;
}

/**
 * Whether the draft is exactly `/swarm board`, which opens the swarm panel instead of going to the
 * agent. `/swarm` is the agent's own command, so picking it from the menu leaves a chip and only
 * `board` as text; both forms count. Anything else after `/swarm` is the agent's.
 */
export function isSwarmBoardCommand(draft: {
  readonly text: string;
  readonly skills: readonly string[];
}): boolean {
  const chips = draft.skills.map((skill) => normalizeSlashName(skill) ?? '');
  return /^\/swarm\s+board$/i.test([...chips, draft.text.trim()].join(' ').trim());
}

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
 *   highlight or the active option is an exact/prefix match (destructive `/delete` requires an
 *   exact bare token or explicit navigation so typing `/d` or `fix POST /delete` + Enter never
 *   closes the pane); otherwise it falls through to `send` so prose ending in a loose path or
 *   unknown `/word` (e.g. `clean up /tmp`) still sends verbatim.
 */
export function resolveComposerKeyAction(input: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly slashOpen: boolean;
  readonly options: readonly SlashOption[];
  readonly activeIndex: number | null;
  readonly explicitNavigation: boolean;
  readonly isBareToken: boolean;
  readonly skillCount: number;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
  readonly canCycleEffort: boolean;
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
      const implicitMatch =
        chosen !== undefined &&
        (isDestructiveLocalCommand(chosen.local)
          ? chosen.matchKind === 'exact' && input.isBareToken
          : chosen.matchKind === 'exact' || chosen.matchKind === 'prefix');
      if (chosen !== undefined && (input.explicitNavigation || implicitMatch)) {
        return { type: 'select', option: chosen };
      }
    }
  }

  if (
    input.canCycleEffort &&
    input.shiftKey &&
    !input.metaKey &&
    !input.ctrlKey &&
    !input.altKey &&
    (input.key === 'ArrowUp' || input.key === 'ArrowDown')
  ) {
    if (input.repeat) return { type: 'consume' };
    return { type: 'cycleEffort', delta: input.key === 'ArrowUp' ? 1 : -1 };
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
  readonly resumeSupported: boolean;
  readonly compactSupported?: boolean | undefined;
  readonly skills: readonly GuiSkill[];
  readonly localCommands: LocalCommandCatalog;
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

  for (const [command, copy] of enabledLocalCommands(input.localCommands, input)) {
    addEntry(copy.name, copy.description, 'command', command);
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
