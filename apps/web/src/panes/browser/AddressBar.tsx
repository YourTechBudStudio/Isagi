import { File, Folder } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';

import type { PathSuggestion } from '@isagi/shared/contracts';

import { browserCopy } from '../../copy/index.js';
import { addressParts, editableAddress, isPathAddress } from '../../lib/browser/address.js';
import { suggestBrowserPaths } from '../../lib/browser/queries.js';
import { useAppRun } from '../../lib/state/registry.js';

const SUGGEST_DELAY_MS = 80;

/** A folder's suggestion ends in `/`, so choosing it goes on listing what is inside. */
const suggestedPath = (suggestion: PathSuggestion) =>
  suggestion.kind === 'directory' ? `${suggestion.path.replace(/\/$/u, '')}/` : suggestion.path;

/**
 * The page's address. At rest it reads short, with the host emphasized; while edited it is the full URL (a plain path
 * for files), with files and folders on the runtime's machine offered as a path is typed.
 */
export function AddressBar({
  url,
  inputRef,
  onSubmit,
  onLeave,
  readOnly = false,
  trailing,
  floating = false,
}: {
  readonly url: string | null;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  /** Opens the address. `false` keeps the text in the bar, to be corrected. */
  readonly onSubmit: (address: string) => Promise<boolean>;
  /** Hands focus back to the page: after an address opened, or Escape. */
  readonly onLeave: () => void;
  /** The address can be read, selected and copied, but not changed. */
  readonly readOnly?: boolean;
  readonly trailing?: ReactNode;
  /** Sits on a panel at the bottom of a phone: the panel is its frame, and suggestions open upwards. */
  readonly floating?: boolean;
}) {
  const [draft, setDraftState] = useState<string | null>(null);
  /** The draft as of now, for answers that arrive after the user typed on or left. */
  const latestDraft = useRef<string | null>(null);
  const setDraft = (text: string | null) => {
    latestDraft.current = text;
    setDraftState(text);
  };
  const [active, setActive] = useState(-1);
  /** The address editing began with, so submitting it unchanged reopens exactly that page. */
  const startedFrom = useRef<string | null>(null);
  /** A refused address stays in the bar even when it loses focus. */
  const refused = useRef(false);
  const listId = useId();
  /** Focused while read-only: the full address shows, to be selected. */
  const [reading, setReading] = useState(false);
  const editing = draft !== null;
  const unchanged = editing && draft === initialDraft(startedFrom.current);
  const { suggestions, fresh } = usePathSuggestions(
    editing && !unchanged && isPathAddress(draft) ? draft : null,
  );

  const edit = (text: string) => {
    refused.current = false;
    setDraft(text);
    setActive(-1);
  };
  const stopEditing = () => {
    refused.current = false;
    setDraft(null);
    setActive(-1);
  };
  // A refused address belongs to the page it was typed over; once that page has moved on, the bar follows it.
  useEffect(() => {
    if (!refused.current) return;
    refused.current = false;
    if (document.activeElement === inputRef.current) return;
    latestDraft.current = null;
    setDraftState(null);
    setActive(-1);
  }, [url, inputRef]);
  const startEditing = () => {
    startedFrom.current = url;
    setDraft(initialDraft(url));
  };
  // Changing hands mid-edit drops the draft: the address now follows whoever drives the page.
  const wasReadOnly = useRef(readOnly);
  useEffect(() => {
    if (wasReadOnly.current === readOnly) return;
    wasReadOnly.current = readOnly;
    const focused = document.activeElement === inputRef.current;
    stopEditing();
    setReading(readOnly && focused);
    if (!readOnly && focused) startEditing();
  });
  const submit = (text: string) => {
    const address =
      startedFrom.current !== null && text === initialDraft(startedFrom.current)
        ? startedFrom.current
        : text.trim();
    if (address === '') return;
    void onSubmit(address).then((opened) => {
      if (latestDraft.current !== text) return;
      if (!opened) {
        refused.current = true;
        return;
      }
      const focused = document.activeElement === inputRef.current;
      stopEditing();
      if (focused) onLeave();
    });
  };
  const choose = (suggestion: PathSuggestion) => {
    const path = suggestedPath(suggestion);
    edit(path);
    inputRef.current?.focus();
    if (suggestion.kind === 'file') submit(path);
  };

  const parts = !editing && !reading && url !== null ? addressParts(url) : null;
  const open = suggestions.length > 0;
  // Safari zooms in on a field with smaller text.
  const textSize = floating ? 'text-[16px]' : 'text-[11.5px]';
  return (
    // The pane's own menu stays off the address, which keeps the browser's (paste, spelling) where there is one.
    <div className="relative min-w-0 flex-1" onContextMenu={(event) => event.stopPropagation()}>
      <div
        className={
          floating
            ? 'flex h-11 items-center'
            : `flex h-6.5 items-center rounded-sm border pr-1 pl-2.5 transition-colors duration-micro ease-expo ${
                editing
                  ? 'border-blue/40 bg-scrim/60'
                  : readOnly
                    ? 'border-line/12'
                    : 'border-line/20 bg-scrim/35 hover:border-line/40'
              }`
        }
      >
        <div className="relative h-full min-w-0 flex-1">
          {parts ? (
            <div
              aria-hidden
              data-browser-address
              className={`pointer-events-none absolute inset-0 flex items-center overflow-hidden whitespace-nowrap ${textSize}`}
            >
              <span className="truncate font-mono text-fg-subtle">
                {parts.before}
                <span className={readOnly ? 'text-fg-muted' : 'text-fg'}>{parts.emphasis}</span>
                {parts.after}
              </span>
            </div>
          ) : null}
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            data-browser-address-input
            aria-label={browserCopy.addressBar.ariaLabel}
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            readOnly={readOnly}
            inputMode={floating ? 'url' : undefined}
            enterKeyHint={floating ? 'go' : undefined}
            placeholder={browserCopy.addressBar.placeholder}
            value={draft ?? (url === null ? '' : editableAddress(url))}
            onFocus={(event) => {
              if (draft !== null) return;
              if (readOnly) setReading(true);
              else startEditing();
              const input = event.currentTarget;
              requestAnimationFrame(() => {
                if (document.activeElement === input) input.select();
              });
            }}
            onBlur={() => {
              setReading(false);
              if (!refused.current) stopEditing();
            }}
            onChange={(event) => {
              if (!readOnly) edit(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                if (readOnly) return;
                const suggestion = fresh ? suggestions[active] : undefined;
                if (suggestion) choose(suggestion);
                else submit(event.currentTarget.value);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                stopEditing();
                onLeave();
              } else if (event.key === 'Tab' && !event.shiftKey && open) {
                event.preventDefault();
                if (fresh) edit(suggestedPath(suggestions[Math.max(active, 0)]!));
              } else if (event.key === 'ArrowDown' && open) {
                event.preventDefault();
                setActive((active + 1) % suggestions.length);
              } else if (event.key === 'ArrowUp' && open) {
                event.preventDefault();
                setActive((active <= 0 ? suggestions.length : active) - 1);
              }
            }}
            className={`size-full bg-transparent font-mono ${textSize} text-fg outline-none placeholder:text-fg-subtle ${
              parts ? 'opacity-0' : ''
            }`}
          />
        </div>
        {trailing}
      </div>
      {open ? (
        <div
          id={listId}
          role="listbox"
          aria-label={browserCopy.addressBar.suggestions}
          className={`absolute z-30 min-w-60 overflow-y-auto rounded-md border border-line/30 bg-elevated/95 p-1 shadow-soft backdrop-blur-xl ${
            floating
              ? 'right-0 bottom-full left-0 mb-3 max-h-[min(15rem,30dvh)]'
              : 'top-full right-0 left-0 mt-1.5 max-h-72'
          }`}
        >
          {suggestions.map((suggestion, row) => {
            const Icon = suggestion.kind === 'directory' ? Folder : File;
            return (
              <button
                key={suggestion.path}
                id={`${listId}-${row}`}
                type="button"
                role="option"
                aria-selected={row === active}
                tabIndex={-1}
                // Keeps the input focused, so its blur does not close the list first.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(suggestion)}
                className={`flex w-full items-center gap-2.5 rounded-sm px-2.5 py-1.5 phone:min-h-11 text-left font-mono text-[11.5px] ${
                  row === active ? 'bg-tint/8 text-fg' : 'text-fg-muted hover:bg-tint/6'
                }`}
              >
                <Icon size={13} className="flex-none text-fg-subtle" />
                <span className="truncate">
                  {suggestion.label}
                  {suggestion.kind === 'directory' ? '/' : ''}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

const initialDraft = (url: string | null) => (url === null ? '' : editableAddress(url));

/**
 * Files and folders matching `text`. The last answer stays on screen until the next one arrives, marked not `fresh`
 * so that a key cannot pick from a list that no longer matches the text.
 */
function usePathSuggestions(text: string | null): {
  readonly suggestions: readonly PathSuggestion[];
  readonly fresh: boolean;
} {
  const runApp = useAppRun();
  const [answer, setAnswer] = useState<{
    readonly text: string;
    readonly suggestions: readonly PathSuggestion[];
  } | null>(null);

  useEffect(() => {
    if (text === null) {
      setAnswer(null);
      return;
    }
    let current = true;
    const answered = (suggestions: readonly PathSuggestion[]) => {
      if (current) setAnswer({ text, suggestions });
    };
    const timer = window.setTimeout(() => {
      // Suggestions are a convenience: when they fail, the path can still be typed out and opened.
      void runApp(suggestBrowserPaths(text)).then(
        (output) => answered(output.suggestions),
        () => answered([]),
      );
    }, SUGGEST_DELAY_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [runApp, text]);

  return text === null || answer === null
    ? { suggestions: [], fresh: false }
    : { suggestions: answer.suggestions, fresh: answer.text === text };
}
