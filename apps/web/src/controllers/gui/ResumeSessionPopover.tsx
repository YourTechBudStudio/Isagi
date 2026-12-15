import { useEffect, useId, useMemo, useRef, useState } from 'react';

import type { ResumableGuiSessionWire } from '@isagi/shared/contracts';

import { composerCopy } from '../../copy/index.js';
import type { ResumeActionResult } from './session-driver.js';

export type { ResumeActionResult };

export interface ResumeSessionPopoverProps {
  readonly harnessName: string;
  readonly busy: boolean;
  readonly loadSessions: () => Promise<ResumeActionResult<readonly ResumableGuiSessionWire[]>>;
  readonly onResume: (token: string) => Promise<ResumeActionResult>;
  readonly onClose: () => void;
}

function formatRelativeTime(iso: string, nowMs: number): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed) || parsed <= 0) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'yesterday';
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(parsed).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function ResumeSessionPopover({
  harnessName,
  busy,
  loadSessions,
  onResume,
  onClose,
}: ResumeSessionPopoverProps) {
  const copy = composerCopy.resume;
  const idPrefix = useId();
  const listboxId = `${idPrefix}-list`;
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(!busy);
  const [resumingToken, setResumingToken] = useState<string | null>(null);
  const [sessions, setSessions] = useState<readonly ResumableGuiSessionWire[]>([]);
  const [error, setError] = useState<{
    readonly phase: 'list' | 'resume';
    readonly code: string | null;
    readonly diagnostic: string;
  } | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [nowMs] = useState(() => Date.now());

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (busy) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void loadSessions().then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (result.ok) {
        setSessions(result.data);
        setSelectedIndex(0);
      } else {
        setError({ phase: 'list', code: result.code, diagnostic: result.diagnostic });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [busy, loadSessions]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (resumingToken !== null) return;
      if (!popRef.current?.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (resumingToken === null) onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose, resumingToken]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return sessions;
    return sessions.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.preview?.toLowerCase().includes(q) ?? false) ||
        (item.gitBranch?.toLowerCase().includes(q) ?? false),
    );
  }, [sessions, query]);

  const clampedIndex = filtered.length === 0 ? -1 : Math.min(selectedIndex, filtered.length - 1);
  const activeOptionId = clampedIndex >= 0 ? `${idPrefix}-opt-${clampedIndex}` : undefined;

  useEffect(() => {
    if (!activeOptionId) return;
    const activeEl = document.getElementById(activeOptionId);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeOptionId]);

  const pick = async (token: string) => {
    if (resumingToken !== null || busy) return;
    setResumingToken(token);
    setError(null);
    const result = await onResume(token);
    if (result.ok) {
      onClose();
      return;
    }
    setResumingToken(null);
    setError({ phase: 'resume', code: result.code, diagnostic: result.diagnostic });
    if (
      result.code === 'gui_resume_session_in_use' ||
      result.code === 'gui_resume_session_not_found'
    ) {
      setSessions((current) => current.filter((item) => item.token !== token));
    }
  };

  return (
    <div
      ref={popRef}
      className="slash-pop open resume-pop"
      role="dialog"
      aria-label={copy.label}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          if (filtered.length > 0) setSelectedIndex((idx) => (idx + 1) % filtered.length);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          if (filtered.length > 0) {
            setSelectedIndex((idx) => (idx - 1 + filtered.length) % filtered.length);
          }
        } else if (event.key === 'Enter' && clampedIndex >= 0) {
          event.preventDefault();
          const chosen = filtered[clampedIndex];
          if (chosen) void pick(chosen.token);
        }
      }}
    >
      {!busy ? (
        <div className="uni-search">
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            value={query}
            disabled={resumingToken !== null}
            placeholder={copy.searchPlaceholder(harnessName)}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
          />
          <span className="kbd">↑↓</span>
          <span className="kbd">↵</span>
          <span className="kbd">esc</span>
        </div>
      ) : null}

      {error !== null ? (
        <div className="resume-pop-alert" role="alert">
          <div>
            {error.phase === 'list'
              ? copy.listErrorForCode(error.code, harnessName)
              : copy.resumeErrorForCode(error.code, harnessName)}
          </div>
          {error.diagnostic.trim().length > 0 ? (
            <div className="resume-pop-diag">{error.diagnostic}</div>
          ) : null}
        </div>
      ) : null}

      {busy ? (
        <div className="resume-pop-state">
          <div className="resume-pop-busy-title">{copy.busyTitle}</div>
          <div className="resume-pop-whisper">{copy.busyBody(harnessName)}</div>
        </div>
      ) : loading ? (
        <div className="resume-pop-state">
          <div>{copy.loading(harnessName)}</div>
          <div className="resume-ray-track" aria-hidden />
          <div className="resume-pop-whisper">{copy.loadingWhisper}</div>
        </div>
      ) : resumingToken !== null ? (
        <div className="resume-pop-state">
          <div>{copy.resuming}</div>
          <div className="resume-ray-track" aria-hidden />
        </div>
      ) : sessions.length === 0 ? (
        <div className="resume-pop-state">
          <div>{copy.empty(harnessName)}</div>
          <div className="resume-pop-whisper">{copy.emptyWhisper}</div>
        </div>
      ) : filtered.length === 0 ? (
        <div className="resume-pop-state">
          <div>{copy.noMatch(query.trim())}</div>
        </div>
      ) : (
        <>
          <div className="ctrl-pop-head resume-pop-head">
            <span>{copy.sectionHeading}</span>
            <span>{filtered.length}</span>
          </div>
          <div id={listboxId} className="resume-pop-list" role="listbox" aria-label={copy.label}>
            {filtered.map((item, index) => {
              const selected = index === clampedIndex;
              const metaParts = [
                item.gitBranch,
                item.messageCount !== undefined ? `${item.messageCount} msgs` : undefined,
              ].filter((part): part is string => Boolean(part));
              return (
                <button
                  key={item.token}
                  id={`${idPrefix}-opt-${index}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`ctrl-opt ${selected ? 'resume-opt-sel' : ''}`}
                  onMouseEnter={() => setSelectedIndex(index)}
                  onClick={() => void pick(item.token)}
                >
                  <span className="ctrl-opt-meta">
                    <span className="resume-opt-title">{item.title}</span>
                    {metaParts.length > 0 || item.preview ? (
                      <span className="resume-opt-sub">
                        {metaParts.length > 0 ? metaParts.join(' · ') : item.preview}
                      </span>
                    ) : null}
                  </span>
                  <span className="resume-opt-time">
                    {formatRelativeTime(item.updatedAt, nowMs)}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}

      <div className="resume-pop-foot">
        <span>{copy.footerWhisper}</span>
        <span>{copy.scopeTag}</span>
      </div>
    </div>
  );
}
