import { Fragment, useEffect, useRef, useState } from 'react';

import { chatTranscriptCopy, toolCategoryLabels } from '../../copy/index.js';
import { diffLines } from '../../lib/chat/markdown.js';
import {
  conveyorRows,
  conveyorWindow,
  formatDuration,
  presentCategories,
  type ToolRowItem,
  type ToolRunGroupItem,
} from '../../lib/chat/transcript.js';

const DIGITS = Array.from({ length: 10 }, (_, digit) => digit);
/** One odometer digit's height in the strip, matching `.odo-win`. */
const ODOMETER_ROW_PX = 19;
/** How long a conveyor row takes to leave, matching `.conv-row.leaving`. */
const CONVEYOR_EXIT_MS = 290;

function StepGlyph({ status }: { readonly status: ToolRowItem['status'] }) {
  if (status === 'running') return <span className="g-dot run step-glyph">⏺</span>;
  if (status === 'unfinished') {
    return (
      <span className="step-glyph" style={{ color: 'var(--color-fg-subtle)', fontSize: 10 }}>
        –
      </span>
    );
  }
  return (
    <span
      className="step-glyph"
      style={{
        color: status === 'error' ? 'var(--color-error)' : 'var(--color-green)',
        fontSize: 10,
      }}
    >
      {status === 'error' ? '✕' : '✓'}
    </span>
  );
}

/** The row's tool and its one-line summary; the classifier's summary already names the target. */
function rowLabel(row: ToolRowItem): { readonly verb: string; readonly arg: string } {
  const summary = row.summary.trim();
  if (summary.startsWith(row.name))
    return { verb: row.name, arg: summary.slice(row.name.length).trim() };
  return { verb: row.name, arg: summary };
}

function rowDuration(row: ToolRowItem): string {
  return row.startedAt !== null && row.finishedAt !== null
    ? formatDuration(Math.max(0, row.finishedAt - row.startedAt))
    : '';
}

/** What a row opens to: its structured result when the runtime gave one, else its raw output. */
function ToolDetail({ row }: { readonly row: ToolRowItem }) {
  const copy = chatTranscriptCopy.toolDetail;
  const error = row.status === 'error';
  const detail = row.result?.detail ?? null;
  if (detail?.kind === 'diff') {
    return (
      <div className={`t-detail ${error ? 'is-err' : ''}`}>
        <span className="t-detail-lbl">
          {copy.diff} · {detail.path}
        </span>
        <pre>
          {diffLines(detail).map((line, index) => (
            <span key={index} className={`diff-${line.kind}`}>
              {line.kind === 'add'
                ? '+ '
                : line.kind === 'del'
                  ? '- '
                  : line.kind === 'ctx'
                    ? '  '
                    : ''}
              {line.text}
            </span>
          ))}
        </pre>
      </div>
    );
  }
  if (detail?.kind === 'command') {
    return (
      <div className={`t-detail ${error ? 'is-err' : ''}`}>
        <span className="t-detail-lbl">
          {copy.command}
          {detail.exitCode === null ? '' : ` · ${copy.exit(detail.exitCode)}`}
        </span>
        <pre>$ {detail.command}</pre>
        {detail.stdout ? (
          <>
            <span className="t-detail-lbl">{copy.stdout}</span>
            <pre>{detail.stdout}</pre>
          </>
        ) : null}
        {detail.stderr ? (
          <>
            <span className="t-detail-lbl">{copy.stderr}</span>
            <pre>{detail.stderr}</pre>
          </>
        ) : null}
      </div>
    );
  }
  const body =
    detail?.kind === 'output' ? detail.text : (row.result?.content ?? row.liveOutput ?? row.input);
  const label =
    detail?.kind === 'output'
      ? detail.label
      : row.result || row.liveOutput
        ? copy.output
        : copy.input;
  const truncated = row.result?.truncated ?? row.inputTruncated;
  return (
    <div className={`t-detail ${error ? 'is-err' : ''}`}>
      <span className="t-detail-lbl">{label}</span>
      <pre>
        {body}
        {truncated ? `\n${copy.truncated}` : ''}
      </pre>
    </div>
  );
}

function ToolRow({
  row,
  open,
  onToggle,
}: {
  readonly row: ToolRowItem;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const { verb, arg } = rowLabel(row);
  return (
    <div className="t-item" data-open={open}>
      <button
        type="button"
        className={`t-row ${row.status === 'error' ? 'is-err' : ''}`}
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="t-caret">▸</span>
        <StepGlyph status={row.status} />
        <strong style={{ fontWeight: 500 }}>{verb}</strong>
        <span
          style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {arg}
        </span>
        <span style={{ fontSize: 10.5, opacity: 0.7 }}>{rowDuration(row)}</span>
      </button>
      <div className="t-detail-wrap">
        <div className="t-detail-inner">{open ? <ToolDetail row={row} /> : null}</div>
      </div>
    </div>
  );
}

function ConveyorRow({
  row,
  className,
}: {
  readonly row: ToolRowItem;
  readonly className: string;
}) {
  const { verb, arg } = rowLabel(row);
  return (
    <div className={`conv-row ${row.status === 'error' ? 'is-err' : ''} ${className}`}>
      <StepGlyph status={row.status} />
      <strong style={{ fontWeight: 500 }}>{verb}</strong>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {arg}
      </span>
    </div>
  );
}

/**
 * One accordion per consecutive tool burst. Medium verbosity shows the odometer (categories in fixed
 * `Explored · Writes · Commands` order, the running one shimmering) over a 3-line upward conveyor that
 * folds once the group settles; high verbosity shows every row. Both render, and the pane root's
 * `data-verbosity` picks one, so switching verbosity never remounts the transcript.
 */
export function ToolRunBlock({ group }: { readonly group: ToolRunGroupItem }) {
  const [open, setOpen] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
  const [leaving, setLeaving] = useState<ToolRowItem | null>(null);
  const previous = useRef(group.rows.length);

  // Keyed on the count, not the rows array: the transcript rebuilds that array on every
  // observation, and a streaming token must not cancel a row's exit.
  const count = group.rows.length;
  const pushedOut = count > conveyorRows ? group.rows[count - conveyorRows - 1] : undefined;
  const pushedOutRef = useRef(pushedOut);
  pushedOutRef.current = pushedOut;
  useEffect(() => {
    if (count > previous.current && count > conveyorRows) {
      // The row pushed out of the window leaves upward instead of vanishing.
      setLeaving(pushedOutRef.current ?? null);
      previous.current = count;
      const timer = window.setTimeout(() => setLeaving(null), CONVEYOR_EXIT_MS);
      return () => window.clearTimeout(timer);
    }
    previous.current = count;
    return undefined;
  }, [count]);

  const toggleRow = (id: string) =>
    setOpenRows((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const visible = conveyorWindow(group);
  const duration =
    group.startedAt !== null && group.finishedAt !== null
      ? formatDuration(Math.max(0, group.finishedAt - group.startedAt))
      : null;
  const live = !group.settled || group.runningRow !== null;
  const hasUnfinished = group.rows.some((row) => row.status === 'unfinished');
  const dot = live ? 'run' : group.errorCount > 0 ? 'err' : hasUnfinished ? '' : 'ok';

  return (
    <div className="gutter" data-open={open}>
      <span className={`g-dot ${dot}`} style={{ lineHeight: '34px' }}>
        ⏺
      </span>
      <div>
        <div className="medium-only">
          <button
            type="button"
            className="acc-btn"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
            <span className="acc-caret">▸</span>
            <span
              style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}
            >
              {presentCategories(group).map((category, index) => {
                const active = category === group.activeCategory;
                return (
                  <Fragment key={category}>
                    {index > 0 ? <span style={{ opacity: 0.4 }}>·</span> : null}
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span className={active ? 'shimmer' : ''}>
                        {toolCategoryLabels[category][active ? 0 : 1]}
                      </span>
                      <span
                        className={[
                          'odo',
                          category === 'skill' ? 'skill' : null,
                          active ? 'active' : null,
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <span className="odo-win">
                          <span
                            className="odo-strip"
                            style={{
                              transform: `translateY(${-Math.min(9, group.counts[category]) * ODOMETER_ROW_PX}px)`,
                            }}
                          >
                            {DIGITS.map((digit) => (
                              <span key={digit}>{digit}</span>
                            ))}
                          </span>
                        </span>
                        {group.counts[category] > 9 ? <span>+</span> : null}
                      </span>
                    </span>
                  </Fragment>
                );
              })}
            </span>
            <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--color-fg-subtle)' }}>
              {live ? (
                chatTranscriptCopy.live
              ) : (
                <>
                  {group.errorCount > 0 ? (
                    <span style={{ color: 'var(--color-error)' }}>
                      {chatTranscriptCopy.failed(group.errorCount)}
                    </span>
                  ) : null}
                  {group.errorCount > 0 && duration !== null ? ' · ' : ''}
                  {duration}
                </>
              )}
            </span>
          </button>
          <div className={`conv-wrap ${group.settled ? 'folded' : ''}`}>
            <div className="conv-inner">
              <div className="conv-list">
                {leaving !== null ? (
                  <ConveyorRow
                    key={`leaving-${leaving.toolUseId}`}
                    row={leaving}
                    className="leaving"
                  />
                ) : null}
                {visible.map((row, index) => (
                  <ConveyorRow
                    key={row.toolUseId}
                    row={row}
                    className={
                      visible.length === conveyorRows
                        ? index === 0
                          ? 'age-2'
                          : index === 1
                            ? 'age-1'
                            : ''
                        : ''
                    }
                  />
                ))}
              </div>
            </div>
          </div>
          <div className="exp-wrap">
            <div className="exp-inner">
              <div className="exp-list">
                {group.rows.map((row) => (
                  <ToolRow
                    key={row.toolUseId}
                    row={row}
                    open={openRows.has(row.toolUseId)}
                    onToggle={() => toggleRow(row.toolUseId)}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
        <div className="high-only" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {group.rows.map((row) => (
            <ToolRow
              key={row.toolUseId}
              row={row}
              open={openRows.has(row.toolUseId)}
              onToggle={() => toggleRow(row.toolUseId)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
