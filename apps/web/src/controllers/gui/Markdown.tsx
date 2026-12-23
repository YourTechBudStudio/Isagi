import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';

import {
  handleMarkdownCodeCopyClick,
  renderInlineMarkdown,
  renderMarkdown,
} from '../../lib/chat/markdown.js';
import { MermaidBlock } from './mermaid/MermaidBlock.js';

/**
 * Markdown rendered by `markdown.ts`, which escapes raw HTML, highlights fenced code, and portals
 * interactive Mermaid viewers into fenced `mermaid` blocks.
 */
export function Markdown({
  source,
  className = 'md',
  mentions,
}: {
  readonly source: string;
  readonly className?: string;
  /** Agent names whose `@name` is highlighted; keep the array stable between renders. */
  readonly mentions?: readonly string[] | undefined;
}) {
  const { html, diagrams } = useMemo(() => renderMarkdown(source, mentions), [source, mentions]);
  const rootRef = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<readonly HTMLElement[]>([]);

  useLayoutEffect(() => {
    if (diagrams.length === 0) {
      setSlots((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const found = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>('[data-mermaid-index]') ?? []),
    ];
    setSlots(found);
  }, [html, diagrams.length]);

  const onClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    handleMarkdownCodeCopyClick(event);
  }, []);

  return (
    <>
      <div
        ref={rootRef}
        className={className}
        onClick={onClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {slots.map((slot) => {
        const index = Number(slot.dataset.mermaidIndex);
        const spec = diagrams[index];
        return spec === undefined ? null : createPortal(<MermaidBlock spec={spec} />, slot, index);
      })}
    </>
  );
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
