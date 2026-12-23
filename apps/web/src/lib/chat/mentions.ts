export type MentionPart = { readonly text: string; readonly mention: boolean };

const mentionPattern = (names: readonly string[]) =>
  new RegExp(
    `(?<![\\w@./-])@(?:${[...names]
      .sort((a, b) => b.length - a.length)
      .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|')})(?![\\w-])`,
    'g',
  );

/** Splits text around the `@name`s of known agents; an unknown name stays ordinary text. */
export function splitMentions(text: string, names: readonly string[]): readonly MentionPart[] {
  if (names.length === 0) return [{ text, mention: false }];
  const parts: MentionPart[] = [];
  let from = 0;
  for (const match of text.matchAll(mentionPattern(names))) {
    if (match.index > from) parts.push({ text: text.slice(from, match.index), mention: false });
    parts.push({ text: match[0], mention: true });
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), mention: false });
  return parts;
}
