import { useCallback, useMemo, type MouseEvent } from 'react';

import {
  handleMarkdownCodeCopyClick,
  renderInlineMarkdown,
  renderMarkdown,
} from '../../lib/chat/markdown.js';

/** Markdown rendered by `markdown.ts`, which escapes raw HTML and highlights fenced code. */
export function Markdown({
  source,
  className = 'md',
}: {
  readonly source: string;
  readonly className?: string;
}) {
  const html = useMemo(() => renderMarkdown(source), [source]);
  const onClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    handleMarkdownCodeCopyClick(event);
  }, []);
  return <div className={className} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * A one-line label with its inline marks (code spans, emphasis) rendered, as a span safe inside a
 * button: `markdown.ts` renders no links or blocks here and escapes raw HTML.
 */
export function InlineMarkdown({
  source,
  className,
}: {
  readonly source: string;
  readonly className?: string;
}) {
  const html = useMemo(() => renderInlineMarkdown(source), [source]);
  return (
    <span
      className={className === undefined ? 'md-inline' : `md-inline ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
