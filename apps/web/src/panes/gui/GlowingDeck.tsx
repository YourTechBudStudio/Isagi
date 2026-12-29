import { ArrowUp, CornerDownRight, ListPlus, SkipForward, Square } from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { GuiSkill, PromptDeliveryModeWire } from '@isagi/shared/contracts';

import { Tooltip } from '../../components/Tooltip.js';
import { composerCopy } from '../../copy/index.js';
import {
  draftSendBlock,
  formatBytes,
  isDraftEmpty,
  type ChatDraft,
  type DraftAttachment,
} from '../../lib/chat/draft-store.js';
import { moveIndex } from '../../lib/keyboard-selection.js';
import {
  composerActionMode,
  computeSkillTextOffset,
  deliveryFor,
  sendMode,
  type ComposerActionMode,
  type WaitingKind,
} from './composer-logic.js';
import { useRuntimeAssetUrl } from './runtime-assets.js';
import {
  buildSlashOptions,
  findSlashToken,
  isSwarmBoardCommand,
  highlightIndices,
  matchLeadingLocalCommand,
  removeSlashToken,
  resolveComposerKeyAction,
  type LocalCommand,
  type SlashOption,
  type SlashTokenMatch,
} from './slash-menu.js';

export type { LocalCommand };

export interface ComposerSend {
  readonly text: string;
  readonly skills: readonly string[];
  readonly delivery: PromptDeliveryModeWire;
  readonly skipActivePrompt: boolean;
}

export interface GlowingDeckProps {
  readonly harnessName: string;
  readonly skills: readonly GuiSkill[];
  readonly supportsSteer: boolean;
  readonly supportsInterrupt: boolean;
  readonly supportsImages: boolean;
  readonly planSupported: boolean;
  readonly resumeSupported: boolean;
  readonly compactSupported?: boolean | undefined;
  readonly compactSupportsInstructions?: boolean | undefined;
  readonly composerError?: string | null | undefined;
  /** Something worth saying beside the composer that is not a failure. */
  readonly composerNote?: string | null | undefined;
  /** Clears both the error and the note. */
  readonly onClearComposerError?: (() => void) | undefined;
  readonly busy: boolean;
  /** `POST .../gui/reset` or `.../gui/resume` is in flight; blocks new sends until confirmed or refused. */
  readonly replacing?: 'reset' | 'resume' | undefined;
  /** A pending approval, question or plan: typing skips it, or (for a plan) sends feedback. */
  readonly waiting: WaitingKind | null;
  readonly plan: boolean;
  readonly draft: ChatDraft;
  readonly onDraft: (update: (draft: ChatDraft) => ChatDraft) => void;
  readonly onSend: (send: ComposerSend) => void;
  readonly onInterrupt: () => void;
  /** `/swarm board`, for a harness with swarms; absent, the text goes to the agent. */
  readonly onSwarmBoard?: (() => void) | undefined;
  readonly onLocalCommand: (command: LocalCommand, argument?: string | null) => void;
  /** Cycles reasoning effort higher (`1`) or lower (`-1`) when the model supports multiple levels. */
  readonly onCycleEffort?: ((delta: 1 | -1) => void) | undefined;
  readonly onAddFiles: (files: readonly File[]) => void;
  readonly onRemoveAttachment: (localId: string) => void;
  /** Bumps once per tool call the agent starts; each bump fires one sweep around the deck. */
  readonly sweep: number;
  /** Phase 5 slot: the approval, question or plan shelf inside the deck. */
  readonly shelf?: ReactNode | undefined;
  /** Phase 5 slot: the approved-plan strip docked on the deck's top edge. */
  readonly strip?: ReactNode | undefined;
  /** Unified live turn status bar rendered above any docked strips, outside `.chat-scroll`. */
  readonly liveStatus?: ReactNode | undefined;
  /** Optional overlay popover anchored above the deck (e.g. `/resume` session picker). */
  readonly popover?: ReactNode | undefined;
  /** The `/context`, `/usage` and `/compact` panel, tucked behind the deck's top edge. */
  readonly peek?: ReactNode | undefined;
  /** Reports the slash menu opening and closing, since it goes in front of the peek. */
  readonly onSlashOpenChange?: ((open: boolean) => void) | undefined;
  /** The footer: Model · Reasoning, Approval Mode, Context Ring. */
  readonly controls: ReactNode;
}

const sendIcons: Record<ComposerActionMode, ReactNode> = {
  send: <ArrowUp size={14} strokeWidth={2.2} />,
  stop: <Square size={11} fill="currentColor" strokeWidth={0} />,
  steer: <CornerDownRight size={14} strokeWidth={2.1} />,
  queue: <ListPlus size={14} strokeWidth={2.1} />,
  skip: <SkipForward size={14} strokeWidth={2.1} />,
};

function useModifierHeld(): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key === 'Meta' || event.key === 'Control') setHeld(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.key === 'Meta' || event.key === 'Control') setHeld(false);
    };
    const blur = () => setHeld(false);
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, []);
  return held;
}

/**
 * The Glowing Deck: the composer inside the exterior Fluidcast glow. It edits the pane's draft (the
 * pane owns it, so a pane screen never loses it), keeps `/skill` tokens inline in the composer
 * input, runs enabled local commands (`/new`, `/clear`, `/model`, `/usage`, `/context`, `/plan`,
 * `/resume`, `/delete`) from either the slash menu or a leading command token while preserving any
 * remaining draft text, and sends everything else verbatim so unknown `/command`s still reach the
 * agent.
 */
export function GlowingDeck(props: GlowingDeckProps) {
  const { draft, onDraft, harnessName } = props;
  const listboxId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingCaretRef = useRef<number | null>(null);
  const [selection, setSelection] = useState<{
    readonly start: number;
    readonly end: number;
  } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [menuNav, setMenuNav] = useState<{
    readonly tokenKey: string;
    readonly index: number;
    readonly explicit: boolean;
  } | null>(null);
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);

  // Keep `--chat-deck-h` in sync with the deck's live height so downward popovers in the centered
  // empty state bound their max-height to the exact space left below the deck.
  useEffect(() => {
    const node = wrapRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const sync = (height: number) => {
      node.style.setProperty('--chat-deck-h', `${Math.ceil(height)}px`);
    };
    sync(node.getBoundingClientRect().height);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) sync(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const modHeld = useModifierHeld();
  const assetUrl = useRuntimeAssetUrl();
  const mode = sendMode({
    waiting: props.waiting,
    busy: props.busy,
    supportsSteer: props.supportsSteer,
    queueHeld: modHeld,
  });
  const buttonMode = composerActionMode({
    waiting: props.waiting,
    busy: props.busy,
    supportsSteer: props.supportsSteer,
    supportsInterrupt: props.supportsInterrupt,
    draftEmpty: isDraftEmpty(draft),
    queueHeld: modHeld,
  });
  const block = draftSendBlock(draft);
  const blockedReason = props.replacing
    ? props.replacing === 'resume'
      ? composerCopy.send.resuming
      : composerCopy.send.resetting
    : buttonMode === 'stop' || block === null
      ? null
      : block.kind === 'uploading'
        ? composerCopy.send.waitingForUpload
        : composerCopy.send.removeToSend(block.filename);
  const queueOnly = props.busy && !props.supportsSteer && buttonMode === 'queue';
  const tip =
    blockedReason ??
    (queueOnly ? composerCopy.send.queueOnly(harnessName) : composerCopy.send[buttonMode].tip);

  const placeholder =
    props.waiting === 'approval'
      ? composerCopy.placeholder.approval
      : props.waiting === 'question'
        ? composerCopy.placeholder.question
        : props.waiting === 'plan'
          ? composerCopy.placeholder.planReview
          : props.busy
            ? mode === 'queue'
              ? composerCopy.placeholder.queue
              : composerCopy.placeholder.steer
            : props.plan
              ? composerCopy.placeholder.plan(harnessName)
              : composerCopy.placeholder.idle(harnessName);

  const activeSelection =
    selection !== null && selection.start <= draft.text.length && selection.end <= draft.text.length
      ? selection
      : null;
  const tokenMatch =
    activeSelection === null
      ? findSlashToken(draft.text)
      : activeSelection.start === activeSelection.end
        ? findSlashToken(draft.text, activeSelection.start)
        : null;
  const tokenKey = tokenMatch === null ? null : `${tokenMatch.start}:${tokenMatch.token}`;
  const query = tokenMatch?.token.slice(1) ?? '';
  const options: readonly SlashOption[] =
    tokenMatch === null
      ? []
      : buildSlashOptions({
          query,
          planSupported: props.planSupported,
          resumeSupported: props.resumeSupported,
          compactSupported: props.compactSupported,
          skills: props.skills,
          localCommands: composerCopy.slash,
        });
  const slashOpen =
    props.popover == null && tokenKey !== null && tokenKey !== dismissedToken && options.length > 0;
  const { onSlashOpenChange } = props;
  useLayoutEffect(() => onSlashOpenChange?.(slashOpen), [onSlashOpenChange, slashOpen]);
  const navMatchesToken = tokenKey !== null && menuNav !== null && menuNav.tokenKey === tokenKey;
  const resolvedActiveIndex = slashOpen
    ? Math.min(navMatchesToken ? menuNav.index : 0, options.length - 1)
    : null;
  const explicitNavigation = navMatchesToken && menuNav.explicit;

  useEffect(() => {
    if (!slashOpen || resolvedActiveIndex === null) return;
    optionRefs.current[resolvedActiveIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [slashOpen, resolvedActiveIndex]);

  const syncPromptLayout = useCallback(() => {
    const element = textarea.current;
    if (!element) return;
    const field = fieldRef.current;
    const lastChip = chipsRef.current?.lastElementChild as HTMLElement | null;
    if (lastChip && field) {
      const { textIndent, paddingTop } = computeSkillTextOffset({
        fieldWidth: field.clientWidth,
        lastChipLeft: lastChip.offsetLeft,
        lastChipTop: lastChip.offsetTop,
        lastChipWidth: lastChip.offsetWidth,
      });
      element.style.textIndent = textIndent > 0 ? `${textIndent}px` : '';
      element.style.paddingTop = paddingTop > 0 ? `${paddingTop}px` : '';
    } else {
      element.style.textIndent = '';
      element.style.paddingTop = '';
    }
    const scrollTop = field?.scrollTop ?? 0;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
    if (field) field.scrollTop = scrollTop;
  }, []);

  useLayoutEffect(() => {
    syncPromptLayout();
    const pendingCaret = pendingCaretRef.current;
    if (pendingCaret !== null && textarea.current) {
      pendingCaretRef.current = null;
      const clamped = Math.max(0, Math.min(pendingCaret, draft.text.length));
      textarea.current.setSelectionRange(clamped, clamped);
    }
  }, [draft.text, draft.skills, syncPromptLayout]);

  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    let cancelled = false;
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => syncPromptLayout());
    observer?.observe(field);
    void document.fonts?.ready.then(() => {
      if (!cancelled) syncPromptLayout();
    });
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [syncPromptLayout]);

  const syncSelection = (element: HTMLTextAreaElement) => {
    const start = element.selectionStart;
    const end = element.selectionEnd;
    setSelection((current) =>
      current !== null && current.start === start && current.end === end ? current : { start, end },
    );
  };

  const stripTokenFromDraft = (match: SlashTokenMatch | null, chosenName: string) => {
    const target = match ?? findSlashToken(draft.text);
    if (target === null) return null;
    return removeSlashToken(draft.text, target, chosenName);
  };

  const clearComposerErrors = () => {
    if (localError !== null) setLocalError(null);
    props.onClearComposerError?.();
  };
  const runLocal = (
    command: LocalCommand,
    match: SlashTokenMatch | null = tokenMatch,
    argument: string | null = null,
  ) => {
    if (props.replacing) return;
    if (command === 'compact' && argument !== null && !props.compactSupportsInstructions) {
      setLocalError(composerCopy.compact.instructionsUnsupported(harnessName));
      setMenuNav(null);
      setDismissedToken(null);
      textarea.current?.focus();
      return;
    }
    clearComposerErrors();
    if (command === 'compact' && argument !== null) {
      pendingCaretRef.current = 0;
      setSelection({ start: 0, end: 0 });
      onDraft((current) => ({ ...current, text: '' }));
    } else {
      const stripped = stripTokenFromDraft(match, composerCopy.slash[command].name);
      if (stripped !== null) {
        pendingCaretRef.current = stripped.caret;
        setSelection({ start: stripped.caret, end: stripped.caret });
        onDraft((current) => ({ ...current, text: stripped.text }));
      }
    }
    props.onLocalCommand(command, argument);
    setMenuNav(null);
    setDismissedToken(null);
    if (command !== 'resume' && command !== 'model' && command !== 'delete') {
      textarea.current?.focus();
    }
  };
  const addSkill = (skill: string) => {
    const stripped = stripTokenFromDraft(tokenMatch, skill);
    if (stripped !== null) {
      pendingCaretRef.current = stripped.caret;
      setSelection({ start: stripped.caret, end: stripped.caret });
    }
    onDraft((current) => ({
      ...current,
      text: stripped === null ? current.text : stripped.text,
      skills: current.skills.includes(skill) ? current.skills : [...current.skills, skill],
    }));
    setMenuNav(null);
    setDismissedToken(null);
    textarea.current?.focus();
  };
  const applySlashOption = (option: SlashOption) => {
    if (option.local !== null) runLocal(option.local);
    else addSkill(option.name);
  };
  const send = (queue: boolean) => {
    if (blockedReason !== null || isDraftEmpty(draft)) return;
    if (props.onSwarmBoard !== undefined && isSwarmBoardCommand(draft)) {
      clearComposerErrors();
      onDraft((current) => ({ ...current, text: '', skills: [] }));
      setSelection(null);
      setMenuNav(null);
      setDismissedToken(null);
      props.onSwarmBoard();
      return;
    }
    const leadingLocal = matchLeadingLocalCommand({
      text: draft.text,
      planSupported: props.planSupported,
      resumeSupported: props.resumeSupported,
      compactSupported: props.compactSupported,
      localCommands: composerCopy.slash,
    });
    if (leadingLocal !== null) {
      runLocal(leadingLocal.command, leadingLocal.match, leadingLocal.argument ?? null);
      return;
    }
    clearComposerErrors();
    const trimmed = draft.text.trim();
    const chosen = sendMode({
      waiting: props.waiting,
      busy: props.busy,
      supportsSteer: props.supportsSteer,
      queueHeld: queue,
    });
    props.onSend({
      text: trimmed,
      skills: draft.skills,
      ...deliveryFor(chosen, props.supportsSteer),
    });
    setSelection(null);
    setMenuNav(null);
    setDismissedToken(null);
  };
  const addFiles = (files: readonly File[]) => {
    const images = files.filter((file) => file.type.startsWith('image/'));
    if (images.length === 0 || !props.supportsImages) return false;
    props.onAddFiles(images);
    return true;
  };

  return (
    <div ref={wrapRef} className="deck-wrap">
      {props.popover ??
        (slashOpen ? (
          <div className="slash-pop open" role="listbox">
            {options.map((option, index) => {
              const isActive = index === resolvedActiveIndex;
              const showHeader = index === 0 || option.kind !== options[index - 1]?.kind;
              const segments = highlightIndices(option.name.slice(1), option.matchIndices);
              return (
                <Fragment key={option.name}>
                  {showHeader ? (
                    <div
                      className={`slash-section ${option.kind === 'command' ? 'commands' : 'skills'}`}
                      role="presentation"
                    >
                      {option.kind === 'command'
                        ? composerCopy.slashSections.commands
                        : composerCopy.slashSections.skills}
                    </div>
                  ) : null}
                  <button
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    id={`${listboxId}-opt-${index}`}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-active={isActive ? 'true' : undefined}
                    className={`slash-opt ${option.kind === 'command' ? 'is-cmd' : 'is-skill'}`}
                    onMouseEnter={() => {
                      if (tokenKey !== null) setMenuNav({ tokenKey, index, explicit: false });
                    }}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => applySlashOption(option)}
                  >
                    <span className="slash-name">
                      <span
                        className={
                          option.kind === 'command' ? 'slash-sigil-cmd' : 'slash-sigil-skill'
                        }
                      >
                        /
                      </span>
                      {segments.map((segment, segmentIndex) =>
                        segment.matched ? (
                          <mark key={segmentIndex} className="slash-match">
                            {segment.text}
                          </mark>
                        ) : (
                          <Fragment key={segmentIndex}>{segment.text}</Fragment>
                        ),
                      )}
                    </span>
                    <small>{option.description}</small>
                  </button>
                </Fragment>
              );
            })}
          </div>
        ) : null)}

      {props.liveStatus}
      {props.peek}
      {props.strip}
      <div
        className="deck-outer"
        onDragOver={(event) => {
          if (props.supportsImages && event.dataTransfer.types.includes('Files'))
            event.preventDefault();
        }}
        onDrop={(event) => {
          if (addFiles([...event.dataTransfer.files])) event.preventDefault();
        }}
      >
        <div className="deck-aura" aria-hidden />
        <div className="deck-box">
          <div className="worker-glow-ring ring-drift" aria-hidden />
          <div
            key={props.sweep}
            className={`worker-glow-ring ring-sweep ${props.sweep > 0 ? 'fire' : ''}`}
            aria-hidden
          />
          {props.shelf}
          {(localError ?? props.composerError ?? null) !== null ? (
            <div className="composer-error" role="alert">
              {localError ?? props.composerError}
            </div>
          ) : (props.composerNote ?? null) !== null ? (
            <div className="composer-note" role="status">
              {props.composerNote}
            </div>
          ) : null}
          {draft.attachments.length > 0 ? (
            <div className="image-row">
              {draft.attachments.map((attachment) => (
                <AttachmentChip
                  key={attachment.localId}
                  attachment={attachment}
                  src={
                    attachment.localPreviewUrl ??
                    (attachment.ref ? assetUrl(attachment.ref.previewUrl) : null)
                  }
                  onRemove={() => props.onRemoveAttachment(attachment.localId)}
                />
              ))}
            </div>
          ) : null}
          <div className="input-line">
            <span className="prompt-chev">❯</span>
            <div ref={fieldRef} className="prompt-field">
              {draft.skills.length > 0 ? (
                <div ref={chipsRef} className="skill-chips">
                  {draft.skills.map((skill) => (
                    <span key={skill} className="skill-chip">
                      {skill}
                    </span>
                  ))}
                </div>
              ) : null}
              <textarea
                ref={textarea}
                className="prompt-ta"
                role="combobox"
                aria-expanded={slashOpen}
                aria-autocomplete="list"
                aria-activedescendant={
                  slashOpen && resolvedActiveIndex !== null
                    ? `${listboxId}-opt-${resolvedActiveIndex}`
                    : undefined
                }
                rows={1}
                value={draft.text}
                placeholder={placeholder}
                onChange={(event) => {
                  const text = event.target.value;
                  const start = event.target.selectionStart;
                  const end = event.target.selectionEnd;
                  setSelection({ start, end });
                  clearComposerErrors();
                  const nextMatch = start === end ? findSlashToken(text, start) : null;
                  const nextKey =
                    nextMatch === null ? null : `${nextMatch.start}:${nextMatch.token}`;
                  if (dismissedToken !== null && nextKey !== dismissedToken) {
                    setDismissedToken(null);
                  }
                  onDraft((current) => ({ ...current, text }));
                }}
                onSelect={(event) => syncSelection(event.currentTarget)}
                onFocus={(event) => syncSelection(event.currentTarget)}
                onPaste={(event) => {
                  if (addFiles([...event.clipboardData.files])) event.preventDefault();
                }}
                onKeyDown={(event) => {
                  if (event.defaultPrevented) return;
                  const action = resolveComposerKeyAction({
                    key: event.key,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                    ctrlKey: event.ctrlKey,
                    altKey: event.altKey,
                    repeat: event.repeat,
                    isComposing: event.nativeEvent.isComposing,
                    slashOpen,
                    options,
                    activeIndex: resolvedActiveIndex,
                    explicitNavigation,
                    isBareToken:
                      tokenMatch !== null &&
                      draft.text.slice(0, tokenMatch.start).trim() === '' &&
                      draft.text.slice(tokenMatch.end).trim() === '',
                    skillCount: draft.skills.length,
                    selectionStart: event.currentTarget.selectionStart,
                    selectionEnd: event.currentTarget.selectionEnd,
                    canCycleEffort: props.onCycleEffort !== undefined && !props.replacing,
                  });
                  switch (action.type) {
                    case 'move':
                      event.preventDefault();
                      if (tokenKey !== null) {
                        const next = moveIndex(resolvedActiveIndex, action.delta, options.length);
                        setMenuNav({ tokenKey, index: next ?? 0, explicit: true });
                      }
                      return;
                    case 'dismiss':
                      event.preventDefault();
                      event.stopPropagation();
                      setDismissedToken(tokenKey);
                      return;
                    case 'select':
                      event.preventDefault();
                      applySlashOption(action.option);
                      return;
                    case 'removeLastSkill':
                      event.preventDefault();
                      onDraft((current) => ({
                        ...current,
                        skills: current.skills.slice(0, -1),
                      }));
                      return;
                    case 'cycleEffort':
                      event.preventDefault();
                      props.onCycleEffort?.(action.delta);
                      return;
                    case 'consume':
                      event.preventDefault();
                      return;
                    case 'send':
                      event.preventDefault();
                      send(action.queue);
                      return;
                    case 'noop':
                      return;
                  }
                }}
              />
            </div>
            <Tooltip label={tip} side="top">
              <button
                type="button"
                className="send-icon-btn"
                data-mode={buttonMode}
                data-blocked={blockedReason !== null ? 'true' : undefined}
                aria-label={composerCopy.send[buttonMode].label}
                onClick={(event) => {
                  if (buttonMode === 'stop') {
                    props.onInterrupt?.();
                    return;
                  }
                  send(event.metaKey || event.ctrlKey || modHeld);
                }}
              >
                {sendIcons[buttonMode]}
              </button>
            </Tooltip>
          </div>
          {props.controls}
        </div>
      </div>
    </div>
  );
}

function AttachmentChip({
  attachment,
  src,
  onRemove,
}: {
  readonly attachment: DraftAttachment;
  readonly src: string | null;
  readonly onRemove: () => void;
}) {
  const copy = composerCopy.image;
  const [previewFailed, setPreviewFailed] = useState(false);
  const sub =
    attachment.status === 'uploading'
      ? copy.uploading
      : attachment.status === 'too-large'
        ? copy.tooLarge(formatBytes(attachment.byteSize))
        : attachment.status === 'invalid'
          ? copy.invalid
          : attachment.status === 'failed'
            ? copy.failed
            : formatBytes(attachment.byteSize);
  const status = attachment.status === 'failed' ? 'invalid' : attachment.status;
  return (
    <span className="image-chip" data-status={status}>
      {src !== null && !previewFailed ? (
        // A preview that will not load says nothing about the upload (a blip, an expired cookie),
        // so it only falls back to the empty frame; the runtime decides on send.
        <img src={src} alt="" onError={() => setPreviewFailed(true)} />
      ) : (
        <span className="image-thumb-empty" aria-hidden />
      )}
      <span className="image-meta">
        <span className="image-name">{attachment.filename}</span>
        <span className="image-sub">{sub}</span>
      </span>
      <button type="button" aria-label={copy.remove(attachment.filename)} onClick={onRemove}>
        ×
      </button>
    </span>
  );
}
