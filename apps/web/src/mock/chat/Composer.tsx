// Throwaway Glowing Deck composer for /__mock/chat (Issue #108): exterior Fluidcast glow, stacked
// `/skill` chips with `/` autocomplete, the icon-only Send / Steer / Queue / Skip button (hold ⌘/Ctrl
// to flip Steer → Queue), and the footer's Model · Reasoning, Approval Mode and Context Ring popovers.
import { ArrowUp, ClipboardList, CornerDownRight, ListPlus, SkipForward } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { Kbd } from '../../components/Kbd.js';
import { Tooltip } from '../../components/Tooltip.js';
import { type Attachment, attachmentFromFile, fakeScreenshot, formatBytes } from './attachments.js';
import { ContextBreakdown, ContextRing } from './ContextViews.js';
import {
  CONTEXT,
  type EffortLevel,
  MODELS,
  SKILLS,
  SLASH_COMMANDS,
  type SlashCommandName,
} from './fixtures.js';
import type { Draft } from './lifecycle.js';
import {
  type ApprovalModes,
  applyHint,
  type HarnessModes,
  type ModeId,
  pendingHint,
} from './modes.js';
import type { Attention, Wait } from './scenario.js';

type SendMode = 'send' | 'steer' | 'queue' | 'skip';

const SEND_BUTTON: Record<
  SendMode,
  { readonly icon: ReactNode; readonly tip: string; readonly label: string }
> = {
  send: {
    icon: <ArrowUp size={14} strokeWidth={2.2} />,
    tip: 'Send (↵) · ship it',
    label: 'Send message',
  },
  steer: {
    icon: <CornerDownRight size={14} strokeWidth={2.1} />,
    tip: 'Steer (↵) · nudge mid-flight (hold ⌘/Ctrl to queue)',
    label: 'Steer agent',
  },
  queue: {
    icon: <ListPlus size={14} strokeWidth={2.1} />,
    tip: 'Queue (⌘↵) · get in line behind this turn',
    label: 'Queue message',
  },
  skip: {
    icon: <SkipForward size={14} strokeWidth={2.1} />,
    tip: 'Skip & send (↵) · dismiss the prompt and send this instead',
    label: 'Skip prompt and send',
  },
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

export interface SendRequest {
  readonly text: string;
  readonly skills: readonly string[];
  readonly delivery: SendMode;
  readonly images: readonly Attachment[];
}

/** What the pane's lifecycle lets the composer do right now. */
export type ComposerGate =
  | { readonly kind: 'open' }
  /** Starting the agent: type and pick settings now; a send waits until it is ready. */
  | { readonly kind: 'starting' }
  /** The event stream dropped: nothing can be delivered until it reconnects. */
  | { readonly kind: 'blocked'; readonly reason: string };

// A remounted composer must not replay a paste it already handled.
const handledPastes = new Set<number>();

export function Composer({
  attention,
  wait,
  sweep,
  shelf,
  strip,
  onSend,
  onCommand,
  harness,
  modes,
  supportsSteer = true,
  pasteRequest = null,
  gate = { kind: 'open' },
  initialDraft = null,
  onDraftChange,
}: {
  /** The pane keeps the draft, so it survives the composer unmounting behind a pane screen. */
  readonly initialDraft?: Draft | null;
  readonly onDraftChange?: (draft: Draft) => void;
  readonly supportsSteer?: boolean;
  /** Bumped by the page's paste controls. */
  readonly pasteRequest?: { readonly large: boolean; readonly nonce: number } | null;
  readonly gate?: ComposerGate;
  readonly attention: Attention;
  readonly wait: Wait | null;
  readonly sweep: number;
  readonly shelf: ReactNode;
  /** Docked above the deck, e.g. the approved plan for this session. */
  readonly strip?: ReactNode;
  readonly onSend: (request: SendRequest) => void;
  readonly onCommand: (command: SlashCommandName) => void;
  readonly harness: HarnessModes;
  readonly modes: ApprovalModes;
}) {
  const [text, setText] = useState(initialDraft?.text ?? '');
  const [skills, setSkills] = useState<readonly string[]>(initialDraft?.skills ?? []);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const modHeld = useModifierHeld();
  const [images, setImages] = useState<readonly Attachment[]>(initialDraft?.images ?? []);
  const draftSink = useRef(onDraftChange);
  draftSink.current = onDraftChange;
  useEffect(() => draftSink.current?.({ text, skills, images }), [text, skills, images]);

  const addImages = (added: readonly Attachment[]) => {
    if (added.length === 0) return;
    setImages((current) => [...current, ...added]);
    // Uploads finish on their own; failed ones stay until removed.
    for (const image of added)
      if (image.status === 'uploading')
        window.setTimeout(
          () =>
            setImages((current) =>
              current.map((item) => (item.id === image.id ? { ...item, status: 'ready' } : item)),
            ),
          900,
        );
  };
  useEffect(() => {
    if (!pasteRequest || handledPastes.has(pasteRequest.nonce)) return;
    handledPastes.add(pasteRequest.nonce);
    addImages([fakeScreenshot(pasteRequest.large)]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pasteRequest]);
  const badImage = images.find(
    (image) => image.status === 'too-large' || image.status === 'invalid',
  );
  const uploading = images.some((image) => image.status === 'uploading');

  const queueOnly = attention === 'working' && !supportsSteer;
  const mode: SendMode = wait
    ? 'skip'
    : attention === 'working'
      ? modHeld || queueOnly
        ? 'queue'
        : 'steer'
      : 'send';
  const sendBlocked =
    gate.kind === 'blocked'
      ? gate.reason
      : badImage
        ? `Remove ${badImage.name} to send`
        : uploading
          ? 'Waiting for the image to upload'
          : null;
  const tip =
    sendBlocked ??
    (gate.kind === 'starting'
      ? `Sends once ${harness.name} is ready`
      : queueOnly
        ? `Queue (↵) · ${harness.name} can't take a message mid-turn, so this waits for the turn to end`
        : SEND_BUTTON[mode].tip);
  const placeholder = wait
    ? wait.kind === 'approval'
      ? 'Type to skip the approval and send something else…'
      : wait.kind === 'plan'
        ? 'Type what to change and the plan goes back for revision…'
        : 'Type to skip these questions and send something else…'
    : gate.kind === 'blocked'
      ? 'Reconnecting; you can keep typing…'
      : gate.kind === 'starting'
        ? `${harness.name} is starting; type now and it sends when ready…`
        : attention === 'working'
          ? modHeld || queueOnly
            ? 'Queued for after this turn finishes…'
            : 'Nudge mid-flight, or hold ⌘/Ctrl to queue…'
          : modes.state.plan
            ? `Plan with ${harness.name}; nothing runs until you approve…`
            : `Ask ${harness.name}, or type / to stack skills…`;
  const slashOpen = text.startsWith('/') || text.endsWith('/');

  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(110, element.scrollHeight)}px`;
  }, [text]);

  const runCommand = (command: SlashCommandName) => {
    setText('');
    onCommand(command);
    textarea.current?.focus();
  };
  const addSkill = (skill: string) => {
    setSkills((current) => (current.includes(skill) ? current : [...current, skill]));
    setText((current) => current.replace(/\/\S*$/, '').trimStart());
    textarea.current?.focus();
  };
  const send = (queue: boolean) => {
    const trimmed = text.trim();
    if (sendBlocked) return;
    if (!trimmed && skills.length === 0 && images.length === 0) return;
    const command = SLASH_COMMANDS.find((candidate) => candidate.name === trimmed);
    if (command && skills.length === 0 && !wait) {
      runCommand(command.name);
      return;
    }
    const delivery: SendMode = wait
      ? 'skip'
      : attention === 'working'
        ? queue || queueOnly
          ? 'queue'
          : 'steer'
        : 'send';
    onSend({ text: trimmed, skills, delivery, images });
    setText('');
    setSkills([]);
    setImages([]);
  };

  return (
    <div className="deck-wrap">
      {slashOpen ? (
        <div className="slash-pop open">
          {SLASH_COMMANDS.map((command) => (
            <button
              key={command.name}
              type="button"
              className="slash-opt"
              onClick={() => runCommand(command.name)}
            >
              <span>{command.name}</span>
              <small>{command.desc}</small>
            </button>
          ))}
          {SKILLS.map((skill) => (
            <button
              key={skill.name}
              type="button"
              className="slash-opt"
              onClick={() => addSkill(skill.name)}
            >
              <span>{skill.name}</span>
              <small>{skill.desc}</small>
            </button>
          ))}
        </div>
      ) : null}

      {strip}
      <div
        className="deck-outer"
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => {
          const files = [...event.dataTransfer.files].filter((file) =>
            file.type.startsWith('image/'),
          );
          if (files.length === 0) return;
          event.preventDefault();
          addImages(files.map(attachmentFromFile));
        }}
      >
        <div className="deck-aura" aria-hidden />
        <div className="deck-box">
          <div className="worker-glow-ring ring-drift" aria-hidden />
          <div
            key={sweep}
            className={`worker-glow-ring ring-sweep ${sweep > 0 ? 'fire' : ''}`}
            aria-hidden
          />
          {shelf}
          {images.length > 0 ? (
            <div className="image-row">
              {images.map((image) => (
                <span key={image.id} className="image-chip" data-status={image.status}>
                  <img src={image.url} alt="" />
                  <span className="image-meta">
                    <span className="image-name">{image.name}</span>
                    <span className="image-sub">
                      {image.status === 'uploading'
                        ? 'uploading…'
                        : image.status === 'too-large'
                          ? `${formatBytes(image.bytes)} · over the 10 MB limit`
                          : image.status === 'invalid'
                            ? 'not a png, jpeg, webp or gif'
                            : formatBytes(image.bytes)}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${image.name}`}
                    onClick={() =>
                      setImages((current) => current.filter((item) => item.id !== image.id))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {skills.length > 0 ? (
            <div className="chip-row">
              {skills.map((skill) => (
                <span key={skill} className="skill-chip">
                  {skill}{' '}
                  <button
                    type="button"
                    aria-label={`Remove ${skill}`}
                    onClick={() =>
                      setSkills((current) => current.filter((value) => value !== skill))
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
              value={text}
              placeholder={placeholder}
              onChange={(event) => setText(event.target.value)}
              onPaste={(event) => {
                const files = [...event.clipboardData.files].filter((file) =>
                  file.type.startsWith('image/'),
                );
                if (files.length === 0) return;
                event.preventDefault();
                addImages(files.map(attachmentFromFile));
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  send(event.metaKey || event.ctrlKey);
                }
              }}
            />
            <Tooltip label={tip} side="top">
              <button
                type="button"
                className="send-icon-btn"
                data-mode={mode}
                data-blocked={sendBlocked ? 'true' : undefined}
                data-starting={gate.kind === 'starting' ? 'true' : undefined}
                aria-label={SEND_BUTTON[mode].label}
                onClick={(event) => send(event.metaKey || event.ctrlKey || modHeld)}
              >
                {SEND_BUTTON[mode].icon}
              </button>
            </Tooltip>
          </div>
          <ComposerFooter harness={harness} modes={modes} attention={attention} />
        </div>
      </div>
    </div>
  );
}

type FooterPopover = 'model' | 'mode' | 'context' | null;

function ComposerFooter({
  harness,
  modes,
  attention,
}: {
  readonly harness: HarnessModes;
  readonly modes: ApprovalModes;
  readonly attention: Attention;
}) {
  const [open, setOpen] = useState<FooterPopover>(null);
  const [modelId, setModelId] = useState(MODELS[0]?.id ?? '');
  const [effort, setEffort] = useState<EffortLevel>('high');
  const [search, setSearch] = useState('');
  // Bumped on open and on every pick, so the bars and model name replay their entrance; 0 = page load, no motion.
  const [rise, setRise] = useState(0);
  const [rolled, setRolled] = useState(false);
  const [effortRolled, setEffortRolled] = useState(false);
  const footer = useRef<HTMLDivElement>(null);
  const model = MODELS.find((candidate) => candidate.id === modelId) ?? MODELS[0];
  const effortLabel = model?.efforts.find((level) => level.id === effort)?.label ?? effort;

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!footer.current?.contains(event.target as Node)) setOpen(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(null);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggle = (which: Exclude<FooterPopover, null>) => {
    if (which === 'model' && open !== 'model') setRise((count) => count + 1);
    setOpen((current) => (current === which ? null : which));
  };

  return (
    <div ref={footer} className="footer-row">
      <div className="ctrl-wrap">
        <button
          type="button"
          className="ctrl-pill model-pill"
          aria-expanded={open === 'model'}
          onClick={() => toggle('model')}
        >
          <span className="model-name-clip">
            <span key={modelId} className={rolled ? 'model-name roll' : 'model-name'}>
              {model?.label}
            </span>
          </span>
          <span style={{ opacity: 0.4 }}>·</span>
          <span key={rise} className={rise > 0 ? 'bars rise' : 'bars'} data-lvl={effort}>
            <i />
            <i />
            <i />
          </span>
          <span className="model-name-clip">
            <span key={effortLabel} className={effortRolled ? 'model-name roll' : 'model-name'}>
              {effortLabel}
            </span>
          </span>
          <span className="ctrl-chev">▾</span>
        </button>
        {open === 'model' ? (
          <div
            className="ctrl-pop unified open"
            role="dialog"
            aria-label="Model and reasoning selector"
          >
            <div className="uni-grid">
              <div className="uni-col">
                <div className="uni-search">
                  <span style={{ opacity: 0.45, fontSize: 11 }}>⌕</span>
                  <input
                    type="text"
                    placeholder="Search models…"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </div>
                {MODELS.filter((candidate) =>
                  candidate.label.toLowerCase().includes(search.trim().toLowerCase()),
                ).map((candidate, index) => (
                  <button
                    key={candidate.id}
                    type="button"
                    className="ctrl-opt"
                    aria-checked={candidate.id === modelId}
                    onClick={() => {
                      if (candidate.id === modelId) return;
                      setRolled(true);
                      setModelId(candidate.id);
                      setRise((count) => count + 1);
                    }}
                  >
                    <span className="ctrl-opt-meta">
                      <span className="ctrl-opt-name">{candidate.label}</span>
                    </span>
                    <span className="ctrl-opt-check">✓</span>
                    <Kbd>⌘{index + 1}</Kbd>
                  </button>
                ))}
              </div>
              <div className="uni-col">
                <div className="uni-col-head">
                  Reasoning <span>{model?.label.replace(/^Claude\s+/, '')}</span>
                </div>
                {model?.efforts.map((level) => (
                  <button
                    key={level.id}
                    type="button"
                    className="ctrl-opt"
                    aria-checked={level.id === effort}
                    onClick={() => {
                      if (level.id !== effort) setEffortRolled(true);
                      setEffort(level.id);
                      setRise((count) => count + 1);
                      setOpen(null);
                    }}
                  >
                    <span className="ctrl-opt-meta">
                      <span className="ctrl-opt-name">{level.label}</span>
                    </span>
                    <span className="ctrl-opt-check">✓</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <ModePicker
        harness={harness}
        modes={modes}
        attention={attention}
        open={open === 'mode'}
        onToggle={() => toggle('mode')}
        onClose={() => setOpen(null)}
      />
      <PlanChip harness={harness} modes={modes} />

      <div className="ctrl-wrap" style={{ marginLeft: 'auto' }}>
        <button
          type="button"
          className="ctrl-pill ctx-pill"
          aria-expanded={open === 'context'}
          title="Context window usage"
          onClick={() => toggle('context')}
        >
          <ContextRing pct={CONTEXT.pct} />
          <span>{CONTEXT.pct}%</span>
        </button>
        {open === 'context' ? (
          <div className="ctrl-pop right open" role="dialog" aria-label="Context window breakdown">
            <div className="ctrl-pop-head">Context Window</div>
            <ContextBreakdown />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ModePicker({
  harness,
  modes,
  attention,
  open,
  onToggle,
  onClose,
}: {
  readonly harness: HarnessModes;
  readonly modes: ApprovalModes;
  readonly attention: Attention;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onClose: () => void;
}) {
  const { state } = modes;
  const [opened, setOpened] = useState(0);
  const shownId: ModeId = state.pending?.id ?? state.effective;
  const shown = harness.modes.find((option) => option.id === shownId) ?? harness.modes[0];
  const whisper = state.relaunching
    ? 'relaunching…'
    : state.pending
      ? pendingHint(state.pending.apply, attention)
      : null;
  const headerApply = harness.modes.every((option) => option.apply === 'next-turn')
    ? 'next-turn'
    : 'now';

  return (
    <div className="ctrl-wrap">
      <button
        type="button"
        className="ctrl-pill mode-pill"
        aria-expanded={open}
        data-pending={whisper ? 'true' : undefined}
        data-plan={state.plan ? 'true' : undefined}
        title={
          state.plan ? `Plan is on; ${shown?.label} resumes when you approve a plan` : undefined
        }
        onClick={() => {
          if (!open) setOpened((count) => count + 1);
          onToggle();
        }}
      >
        <span
          key={`${opened}:${state.pulse}`}
          className={opened + state.pulse > 0 ? 'mode-dot pop' : 'mode-dot'}
          data-tone={shown?.tone}
        />
        <span className="model-name-clip">
          <span key={shownId} className={state.pulse > 0 ? 'model-name roll' : 'model-name'}>
            {shown?.label}
          </span>
        </span>
        {whisper ? (
          <span key={whisper} className="mode-when">
            · {whisper}
          </span>
        ) : null}
        <span className="ctrl-chev">▾</span>
      </button>
      {open ? (
        <div className="ctrl-pop mode-pop open" role="menu">
          <div className="ctrl-pop-head mode-head">
            Approval Mode{' '}
            <span>
              {harness.name} · {headerApply === 'now' ? 'applies now' : 'applies next turn'}
            </span>
          </div>
          {harness.modes.map((option) => {
            const refused = state.refused[option.id];
            const pending = state.pending?.id === option.id;
            return (
              <button
                key={option.id}
                type="button"
                className="ctrl-opt"
                role="menuitemradio"
                aria-checked={option.id === state.effective}
                aria-disabled={refused ? true : undefined}
                data-pending={pending ? 'true' : undefined}
                onClick={() => {
                  if (refused) return;
                  modes.pick(option.id);
                  onClose();
                }}
              >
                <span className="mode-dot" data-tone={option.tone} />
                <span className="ctrl-opt-meta">
                  <span className="ctrl-opt-name">
                    {option.label}
                    {option.id === harness.harnessDefault ? (
                      <span className="mode-default">default</span>
                    ) : null}
                    {pending && state.pending ? (
                      <span className="mode-pending-tag">pending</span>
                    ) : option.apply !== headerApply ? (
                      <span className="mode-apply-tag">{applyHint(option.apply)}</span>
                    ) : null}
                  </span>
                  <span className={refused ? 'ctrl-opt-desc mode-refused' : 'ctrl-opt-desc'}>
                    {refused ? `Unavailable · ${refused}` : option.desc}
                  </span>
                </span>
                <span className="ctrl-opt-check">✓</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function PlanChip({
  harness,
  modes,
}: {
  readonly harness: HarnessModes;
  readonly modes: ApprovalModes;
}) {
  const { state } = modes;
  const [flips, setFlips] = useState(0);
  const target = state.planPending ?? state.plan;
  return (
    <button
      type="button"
      className="ctrl-pill plan-chip"
      aria-pressed={target}
      data-pending={state.planPending !== null ? 'true' : undefined}
      title={
        harness.planApply === 'next-turn'
          ? 'Plan: research and propose, nothing runs · applies next turn'
          : 'Plan: research and propose, nothing runs (/plan)'
      }
      onClick={() => {
        setFlips((count) => count + 1);
        modes.setPlan(!target);
      }}
    >
      <ClipboardList key={flips} size={12} className={flips > 0 ? 'plan-icon pop' : 'plan-icon'} />
      <span>Plan</span>
      {state.planPending !== null ? <span className="mode-when">· next turn</span> : null}
    </button>
  );
}
