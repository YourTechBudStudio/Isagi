import { Fragment, useEffect, useRef, useState } from 'react';

import { chatTranscriptCopy, toolCategoryLabels } from '../../copy/index.js';
import { diffLines } from '../../lib/chat/markdown.js';
import {
  conveyorRows,
  conveyorWindow,
  formatDuration,
  formatWholeSeconds,
  presentCategories,
  type ToolRowItem,
  type ToolRunGroupItem,
} from '../../lib/chat/transcript.js';
import { useNow } from '../../lib/chat/useNow.js';

const DIGITS = Array.from({ length: 10 }, (_, digit) => digit);
/** One odometer digit's height in the strip, matching `.odo-win`. */
const ODOMETER_ROW_PX = 19;
/** How long a conveyor row takes to leave, matching `.t-item.leaving`. */
const CONVEYOR_EXIT_MS = 290;

function StepGlyph({ status }: { readonly status: ToolRowItem['status'] }) {
  if (status === 'running') return <span className="g-dot run step-glyph">⏺</span>;
  if (status === 'streaming') return <span className="g-dot streaming step-glyph">○</span>;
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

/** How long a finished row or group ran, or `null` when there is nothing to show. */
function ranFor(
  span: Pick<ToolRowItem, 'startedAt' | 'finishedAt'> & Partial<Pick<ToolRowItem, 'durationMs'>>,
  wholeSeconds: boolean,
): string | null {
  const recorded =
    span.startedAt === null || span.finishedAt === null ? null : span.finishedAt - span.startedAt;
  const ms = span.durationMs ?? recorded;
  if (ms === null) return null;
  return wholeSeconds ? formatWholeSeconds(Math.max(0, ms)) : formatDuration(Math.max(0, ms));
}

/**
 * How long a tool or group has been running, in whole seconds; `fallback` until the first one. It ticks
 * alone, so a long chat's rows do not re-render each second, and is hidden from assistive technology
 * because it sits in a button whose name would otherwise change every second.
 */
function RunningFor({
  since,
  fallback = null,
}: {
  readonly since: number;
  readonly fallback?: string | null;
}) {
  const text = formatWholeSeconds(Math.max(0, useNow(true) - since)) ?? fallback;
  return text === null ? null : <span aria-hidden="true">{text}</span>;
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
  wholeSeconds,
  className = '',
}: {
  readonly row: ToolRowItem;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly wholeSeconds: boolean;
  readonly className?: string;
}) {
  const { verb, arg } = rowLabel(row);
  const duration =
    row.status === 'running' && row.startedAt !== null ? (
      <RunningFor since={row.startedAt} />
    ) : (
      ranFor(row, wholeSeconds)
    );
  return (
    <div className={`t-item ${className}`.trim()} data-open={open}>
      <button
        type="button"
        className={`t-row ${row.status === 'error' ? 'is-err' : ''} ${row.status === 'streaming' ? 'is-streaming' : ''}`.trim()}
        aria-expanded={open}
        onClick={onToggle}
      >
        <StepGlyph status={row.status} />
        <strong style={{ fontWeight: 500 }}>{verb}</strong>
        <span
          style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {arg}
        </span>
        {duration !== null ? <span className="t-dur">{duration}</span> : null}
      </button>
      <div className="t-detail-wrap">
        <div className="t-detail-inner">{open ? <ToolDetail row={row} /> : null}</div>
      </div>
    </div>
  );
}

/**
 * One accordion per consecutive tool burst. Medium verbosity shows the odometer (categories in fixed
 * `Explored · Writes · Commands` order, shimmering only when a row in that category is actively
 * executing) over a single cohesive list: while collapsed and live it shows the newest 3 rows, and
 * expanding reveals the hidden earlier rows directly above them so the last 3 push down in place.
 * High verbosity shows every row. Both render, and the pane root's `data-verbosity` picks one, so
 * switching verbosity never remounts the transcript.
 */
export function ToolRunBlock({
  group,
  wholeSeconds = false,
}: {
  readonly group: ToolRunGroupItem;
  readonly wholeSeconds?: boolean | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
  const [leaving, setLeaving] = useState<ToolRowItem | null>(null);
  const previous = useRef(group.rows.length);

  // Keyed on the count, not the rows array: the transcript rebuilds that array on every
  // observation, and a streaming token must not cancel a row's exit.
  const count = group.rows.length;
  const splitIndex = Math.max(0, count - conveyorRows);
  const pushedOut = count > conveyorRows ? group.rows[splitIndex - 1] : undefined;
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
  const hiddenRows = group.rows.slice(0, splitIndex);
  const tailRows = conveyorWindow(group);
  const duration = ranFor(group, wholeSeconds);
  // Derive all group-level live indicators strictly bottom-up from the individual rows.
  // Once no row is actively running or streaming, the leading dot reflects the latest tool call
  // in the group rather than staying red for earlier failures (the header still reports errorCount).
  const isExecuting = group.rows.some((row) => row.status === 'running');
  const isStreaming = group.rows.some((row) => row.status === 'streaming');
  const isActive = isExecuting || isStreaming;
  const latestStatus = group.rows.at(-1)?.status;
  const dot = isExecuting
    ? 'run'
    : isStreaming
      ? 'streaming'
      : latestStatus === 'error'
        ? 'err'
        : latestStatus === 'ok'
          ? 'ok'
          : '';
  const listFolded = !open && group.settled;

  return (
    <div className="gutter" data-open={open}>
      <span className={`g-dot ${dot}`} style={{ lineHeight: '30px' }}>
        {dot === 'streaming' ? '○' : '⏺'}
      </span>
      <div>
        <div className="medium-only">
          <button
            type="button"
            className="acc-btn"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
          >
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
            <span
              style={{
                marginLeft: 'auto',
                flex: 'none',
                whiteSpace: 'nowrap',
                fontVariantNumeric: 'tabular-nums',
                fontSize: 10.5,
                color: 'var(--color-fg-subtle)',
              }}
            >
              {isExecuting && group.startedAt !== null ? (
                <>
                  <span className="sr-only">{chatTranscriptCopy.live}</span>
                  <RunningFor since={group.startedAt} fallback={chatTranscriptCopy.live} />
                </>
              ) : isActive ? (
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
          <div className={`tool-list-wrap ${listFolded ? 'folded' : ''}`.trim()}>
            <div className="tool-list-inner">
              <div className="tool-list">
                {hiddenRows.length > 0 ? (
                  <div className="tool-hidden-wrap">
                    <div className="tool-hidden-inner">
                      {hiddenRows.map((row) => (
                        <ToolRow
                          key={row.toolUseId}
                          row={row}
                          wholeSeconds={wholeSeconds}
                          open={openRows.has(row.toolUseId)}
                          onToggle={() => toggleRow(row.toolUseId)}
                        />
                      ))}
                    </div>
                  </div>
                ) : null}
                {!open && leaving !== null ? (
                  <ToolRow
                    key={`leaving-${leaving.toolUseId}`}
                    row={leaving}
                    wholeSeconds={wholeSeconds}
                    open={false}
                    onToggle={() => undefined}
                    className="leaving"
                  />
                ) : null}
                {tailRows.map((row, index) => {
                  const ageClass =
                    !open && !group.settled && tailRows.length === conveyorRows
                      ? index === 0
                        ? 'age-2'
                        : index === 1
                          ? 'age-1'
                          : ''
                      : '';
                  const enterClass = !open && !group.settled ? 'conveyor-in' : '';
                  return (
                    <ToolRow
                      key={row.toolUseId}
                      row={row}
                      wholeSeconds={wholeSeconds}
                      open={openRows.has(row.toolUseId)}
                      onToggle={() => toggleRow(row.toolUseId)}
                      className={[enterClass, ageClass].filter(Boolean).join(' ')}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </div>
        <div className="high-only" style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {group.rows.map((row) => (
            <ToolRow
              key={row.toolUseId}
              row={row}
              wholeSeconds={wholeSeconds}
              open={openRows.has(row.toolUseId)}
              onToggle={() => toggleRow(row.toolUseId)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
