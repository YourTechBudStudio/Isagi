import { interactionShelfCopy as copy } from '../../copy/index.js';
import type { ApprovalPreview } from '../../lib/chat/interaction-shelf.js';

export function CollapseButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <button
      type="button"
      className="wait-collapse-btn"
      title={copy.collapseTitle}
      onClick={onClick}
    >
      {copy.collapse}
    </button>
  );
}

export function CollapsedBar({
  label,
  detail,
  onExpand,
}: {
  readonly label: string;
  readonly detail: string;
  readonly onExpand: () => void;
}) {
  return (
    <button type="button" className="wait-collapsed-bar" onClick={onExpand}>
      <span className="wait-dot" />
      <span>{label}</span>
      <span className="muted">· {detail}</span>
      <span className="expand">{copy.expand}</span>
    </button>
  );
}

/**
 * An approval's detail: a file edit as its path over a compact diff (removed lines error-tinted,
 * added ones working-tinted), a file write as its path over the start of the content, anything
 * else as the runtime's text.
 */
export function ApprovalPreviewView({ preview }: { readonly preview: ApprovalPreview }) {
  if (preview.kind === 'text') return <pre className="wait-detail">{preview.text}</pre>;
  return (
    <>
      <span className="wait-path">{preview.path}</span>
      <pre className="wait-detail wait-diff">
        {preview.kind === 'diff'
          ? preview.lines.map((line, index) =>
              line.kind === 'gap' ? (
                <span key={index} className="diff-gap">
                  ⋯
                </span>
              ) : (
                <span key={index} className={`diff-${line.kind}`}>
                  {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}
                  {line.text}
                </span>
              ),
            )
          : preview.lines.map((line, index) => (
              <span key={index} className="diff-ctx">
                {line}
              </span>
            ))}
        {preview.more > 0 ? (
          <span className="diff-gap">
            {preview.kind === 'diff'
              ? copy.approval.moreChanged(preview.more)
              : copy.approval.moreLines(preview.more)}
          </span>
        ) : null}
      </pre>
    </>
  );
}
