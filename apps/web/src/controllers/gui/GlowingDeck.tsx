import { ArrowUp, CornerDownRight, ListPlus, SkipForward, Square } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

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
import {
  composerActionMode,
  deliveryFor,
  sendMode,
  type ComposerActionMode,
  type WaitingKind,
} from './composer-logic.js';
import { useRuntimeAssetUrl } from './runtime-assets.js';

/** A client-side command: handled by Isagi, never sent to the agent. */
export type LocalCommand = 'new' | 'clear' | 'usage' | 'context' | 'plan';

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
  readonly busy: boolean;
  /** `POST .../gui/reset` is in flight; blocks new sends until confirmed or refused. */
  readonly resetting?: boolean | undefined;
  /** A pending approval, question or plan: typing skips it, or (for a plan) sends feedback. */
  readonly waiting: WaitingKind | null;
  readonly plan: boolean;
  readonly draft: ChatDraft;
  readonly onDraft: (update: (draft: ChatDraft) => ChatDraft) => void;
  readonly onSend: (send: ComposerSend) => void;
  readonly onInterrupt: () => void;
  readonly onLocalCommand: (command: LocalCommand) => void;
  readonly onAddFiles: (files: readonly File[]) => void;
  readonly onRemoveAttachment: (localId: string) => void;
  /** Bumps once per tool call the agent starts; each bump fires one sweep around the deck. */
  readonly sweep: number;
  /** Phase 5 slot: the approval, question or plan shelf inside the deck. */
  readonly shelf?: ReactNode | undefined;
  /** Phase 5 slot: the approved-plan strip docked on the deck's top edge. */
  readonly strip?: ReactNode | undefined;
  /** The footer: Model · Reasoning, Approval Mode, Plan, Context Ring. */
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

interface SlashOption {
  readonly name: string;
  readonly description: string;
  readonly local: LocalCommand | null;
}

/** The token being typed at the end of the text, if it is a `/` word. */
const slashToken = (text: string): string | null => /(?:^|\s)(\/\S*)$/.exec(text)?.[1] ?? null;

/**
 * The Glowing Deck: the composer inside the exterior Fluidcast glow. It edits the pane's draft (the
 * pane owns it, so a pane screen never loses it), stacks `/skill` chips from the harness's own
 * skills, runs the local `/usage`, `/context` and `/plan` commands, and sends everything else
 * verbatim, so a `/command` the client does not know still reaches the agent.
 */
export function GlowingDeck(props: GlowingDeckProps) {
  const { draft, onDraft, harnessName } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);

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
  const blockedReason = props.resetting
    ? composerCopy.send.resetting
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

  const token = slashToken(draft.text);
  const query = token?.slice(1).toLowerCase() ?? '';
  const options: readonly SlashOption[] =
    token === null
      ? []
      : [
          { ...composerCopy.slash.new, local: 'new' as const },
          { ...composerCopy.slash.clear, local: 'clear' as const },
          { ...composerCopy.slash.usage, local: 'usage' as const },
          { ...composerCopy.slash.context, local: 'context' as const },
          ...(props.planSupported ? [{ ...composerCopy.slash.plan, local: 'plan' as const }] : []),
          ...props.skills.map((skill) => ({
            name: skill.name.startsWith('/') ? skill.name : `/${skill.name}`,
            description: skill.description,
            local: null,
          })),
        ].filter((option) => option.name.slice(1).toLowerCase().startsWith(query));

  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(110, element.scrollHeight)}px`;
  }, [draft.text]);

  const withoutToken = (text: string) => text.replace(/(?:^|\s)\/\S*$/, '').trimStart();
  const runLocal = (command: LocalCommand) => {
    if (props.resetting) return;
    if (command !== 'new' && command !== 'clear') {
      onDraft((current) => ({ ...current, text: withoutToken(current.text) }));
    }
    props.onLocalCommand(command);
    textarea.current?.focus();
  };
  const addSkill = (skill: string) => {
    onDraft((current) => ({
      ...current,
      text: withoutToken(current.text),
      skills: current.skills.includes(skill) ? current.skills : [...current.skills, skill],
    }));
    textarea.current?.focus();
  };
  const send = (queue: boolean) => {
    if (blockedReason !== null || isDraftEmpty(draft)) return;
    const trimmed = draft.text.trim();
    const local = [
      [composerCopy.slash.new.name, 'new'],
      [composerCopy.slash.clear.name, 'clear'],
      [composerCopy.slash.usage.name, 'usage'],
      [composerCopy.slash.context.name, 'context'],
      ...(props.planSupported ? [[composerCopy.slash.plan.name, 'plan']] : []),
    ].find(([name]) => name === trimmed)?.[1] as LocalCommand | undefined;
    if (local !== undefined && draft.skills.length === 0 && draft.attachments.length === 0) {
      runLocal(local);
      return;
    }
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
  };
  const addFiles = (files: readonly File[]) => {
    const images = files.filter((file) => file.type.startsWith('image/'));
    if (images.length === 0 || !props.supportsImages) return false;
    props.onAddFiles(images);
    return true;
  };

  return (
    <div ref={wrapRef} className="deck-wrap">
      {options.length > 0 ? (
        <div className="slash-pop open" role="listbox">
          {options.map((option) => (
            <button
              key={option.name}
              type="button"
              className="slash-opt"
              onClick={() =>
                option.local !== null ? runLocal(option.local) : addSkill(option.name)
              }
            >
              <span>{option.name}</span>
              <small>{option.description}</small>
            </button>
          ))}
        </div>
      ) : null}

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
          {draft.skills.length > 0 ? (
            <div className="chip-row">
              {draft.skills.map((skill) => (
                <span key={skill} className="skill-chip">
                  {skill}{' '}
                  <button
                    type="button"
                    aria-label={composerCopy.removeSkill(skill)}
                    onClick={() =>
                      onDraft((current) => ({
                        ...current,
                        skills: current.skills.filter((value) => value !== skill),
                      }))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          <div className="input-line">
            <span className="prompt-chev">❯</span>
            <textarea
              ref={textarea}
              className="prompt-ta"
              rows={1}
              value={draft.text}
              placeholder={placeholder}
              onChange={(event) => {
                const text = event.target.value;
                onDraft((current) => ({ ...current, text }));
              }}
              onPaste={(event) => {
                if (addFiles([...event.clipboardData.files])) event.preventDefault();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  send(event.metaKey || event.ctrlKey);
                }
              }}
            />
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
