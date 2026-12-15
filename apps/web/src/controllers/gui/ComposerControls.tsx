import { ClipboardList } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import type {
  ApprovalModeId,
  HarnessCapabilitiesWire,
  SessionContextUsageWire,
  SessionSettingsWire,
} from '@isagi/shared/contracts';

import { Kbd } from '../../components/Kbd.js';
import { composerControlsCopy } from '../../copy/index.js';
import { formatCost, formatTokens } from '../../lib/chat/format.js';
import { effortBars } from './composer-logic.js';

const RING_CIRCUMFERENCE = 43.98;

export interface ComposerControlsProps {
  readonly harnessName: string;
  readonly capabilities: HarnessCapabilitiesWire;
  readonly settings: SessionSettingsWire;
  readonly context: SessionContextUsageWire | null;
  readonly sessionCostUsd: number | null;
  readonly cacheHitRate: number | null;
  readonly busy: boolean;
  /** The pane is locked or switching interface: the pills show but do not open. */
  readonly disabled: boolean;
  readonly onModel: (model: string) => void;
  readonly onEffort: (effort: string) => void;
  readonly onApprovalMode: (mode: ApprovalModeId) => void;
  readonly onPlan: (plan: boolean) => void;
}

type FooterPopover = 'model' | 'mode' | 'context' | null;

/** `high` → `High`; effort ids are the harness's own words. */
const effortLabel = (effort: string) => effort.charAt(0).toUpperCase() + effort.slice(1);

/** Counts real changes of `value` after mount; 0 on page load, so nothing animates then. */
function useChangeCount(value: unknown): number {
  const [count, setCount] = useState(0);
  const previous = useRef(value);
  useEffect(() => {
    if (Object.is(previous.current, value)) return;
    previous.current = value;
    setCount((current) => current + 1);
  }, [value]);
  return count;
}

/**
 * The deck footer: Model · Reasoning, Approval Mode, Plan, and the Context Ring. Every list here is
 * the harness's own report (`capabilities`), never a table in the client; what is in force is
 * `settings`. A pick goes to the runtime, and the pills move when `SettingsChanged` says so, so a
 * refused pick never shows as taken.
 */
export function ComposerControls(props: ComposerControlsProps) {
  const [open, setOpen] = useState<FooterPopover>(null);
  const footer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open === null) return;
    const onPointer = (event: PointerEvent) => {
      if (!footer.current?.contains(event.target as Node)) setOpen(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(null);
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  useEffect(() => {
    if (props.disabled) setOpen(null);
  }, [props.disabled]);

  const toggle = (which: Exclude<FooterPopover, null>) =>
    setOpen((current) => (current === which ? null : which));

  return (
    <div ref={footer} className="footer-row">
      <ModelPicker
        {...props}
        open={open === 'model'}
        onToggle={() => toggle('model')}
        onClose={() => setOpen(null)}
      />
      {props.capabilities.approvalModes.length > 0 ? (
        <ModePicker
          {...props}
          open={open === 'mode'}
          onToggle={() => toggle('mode')}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {props.capabilities.plan.supported ? <PlanChip {...props} /> : null}
      <ContextPill {...props} open={open === 'context'} onToggle={() => toggle('context')} />
    </div>
  );
}

interface PopoverProps {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onClose: () => void;
}

function ModelPicker({
  capabilities,
  settings,
  disabled,
  onModel,
  onEffort,
  open,
  onToggle,
  onClose,
}: ComposerControlsProps & PopoverProps) {
  const copy = composerControlsCopy.model;
  const [search, setSearch] = useState('');
  const model = capabilities.models.find((candidate) => candidate.id === settings.model) ?? null;
  const efforts = model?.supportedEfforts ?? [];
  const effort = settings.effort ?? model?.defaultEffort ?? null;
  const modelChanges = useChangeCount(settings.model);
  const effortChanges = useChangeCount(effort);
  const [opens, setOpens] = useState(0);
  const rise = opens + modelChanges + effortChanges;
  const query = search.trim().toLowerCase();
  const listed = capabilities.models.filter((candidate) =>
    candidate.displayName.toLowerCase().includes(query),
  );

  return (
    <div className="ctrl-wrap">
      <button
        type="button"
        className="ctrl-pill model-pill"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          if (!open) setOpens((count) => count + 1);
          onToggle();
        }}
      >
        <span className="model-name-clip">
          <span
            key={settings.model ?? ''}
            className={modelChanges > 0 ? 'model-name roll' : 'model-name'}
          >
            {model?.displayName ?? settings.model ?? copy.noModel}
          </span>
        </span>
        {efforts.length > 0 ? (
          <>
            <span style={{ opacity: 0.4 }}>·</span>
            <span
              key={rise}
              className={rise > 0 ? 'bars rise' : 'bars'}
              data-lvl={effortBars(effort, efforts)}
            >
              <i />
              <i />
              <i />
            </span>
            <span className="model-name-clip">
              <span
                key={effort ?? ''}
                className={effortChanges > 0 ? 'model-name roll' : 'model-name'}
              >
                {effort === null ? copy.noEffort : effortLabel(effort)}
              </span>
            </span>
          </>
        ) : null}
        <span className="ctrl-chev">▾</span>
      </button>
      {open ? (
        <div className="ctrl-pop unified open" role="dialog" aria-label={copy.dialogLabel}>
          <div className="uni-grid">
            <div className="uni-col">
              <div className="uni-search">
                <span style={{ opacity: 0.45, fontSize: 11 }} aria-hidden>
                  ⌕
                </span>
                <input
                  type="text"
                  placeholder={copy.search}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              {capabilities.models.length === 0 ? (
                <div className="ctrl-opt-desc">{copy.noModels}</div>
              ) : null}
              {listed.map((candidate, index) => (
                <button
                  key={candidate.id}
                  type="button"
                  className="ctrl-opt"
                  aria-checked={candidate.id === settings.model}
                  onClick={() => {
                    if (candidate.id !== settings.model) onModel(candidate.id);
                  }}
                >
                  <span className="ctrl-opt-meta">
                    <span className="ctrl-opt-name">{candidate.displayName}</span>
                    {candidate.description ? (
                      <span className="ctrl-opt-desc">{candidate.description}</span>
                    ) : null}
                  </span>
                  <span className="ctrl-opt-check">✓</span>
                  {index < 9 ? <Kbd>⌘{index + 1}</Kbd> : null}
                </button>
              ))}
            </div>
            {efforts.length > 0 ? (
              <div className="uni-col">
                <div className="uni-col-head">
                  {copy.reasoning} <span>{model?.displayName}</span>
                </div>
                {efforts.map((level) => (
                  <button
                    key={level}
                    type="button"
                    className="ctrl-opt"
                    aria-checked={level === effort}
                    onClick={() => {
                      if (level !== effort) onEffort(level);
                      onClose();
                    }}
                  >
                    <span className="ctrl-opt-meta">
                      <span className="ctrl-opt-name">{effortLabel(level)}</span>
                    </span>
                    <span className="ctrl-opt-check">✓</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ModePicker({
  harnessName,
  capabilities,
  settings,
  busy,
  disabled,
  onApprovalMode,
  open,
  onToggle,
  onClose,
}: ComposerControlsProps & PopoverProps) {
  const copy = composerControlsCopy.mode;
  const modes = capabilities.approvalModes;
  const effective = settings.effectiveApprovalMode ?? settings.approvalMode;
  const pending = settings.pendingApprovalMode;
  const shownId = pending ?? effective;
  const shown =
    modes.find((option) => option.id === shownId) ??
    modes.find((option) => option.isHarnessDefault) ??
    null;
  const pendingOption =
    pending === null ? null : (modes.find((option) => option.id === pending) ?? null);
  const whisper = pendingOption === null ? null : copy.whisper(pendingOption.applies, busy);
  const headerApplies = modes.every((option) => option.applies === 'next-turn')
    ? 'next-turn'
    : 'now';
  const [opens, setOpens] = useState(0);
  const changes = useChangeCount(shownId);
  const pulse = opens + changes;

  return (
    <div className="ctrl-wrap">
      <button
        type="button"
        className="ctrl-pill mode-pill"
        aria-expanded={open}
        disabled={disabled}
        data-pending={whisper !== null ? 'true' : undefined}
        data-plan={settings.plan ? 'true' : undefined}
        title={settings.plan && shown ? copy.planDims(shown.label) : undefined}
        onClick={() => {
          if (!open) setOpens((count) => count + 1);
          onToggle();
        }}
      >
        <span
          key={pulse}
          className={pulse > 0 ? 'mode-dot pop' : 'mode-dot'}
          data-tone={shown?.tone}
        />
        <span className="model-name-clip">
          <span key={shownId ?? ''} className={changes > 0 ? 'model-name roll' : 'model-name'}>
            {shown?.label ?? copy.harnessDefault}
          </span>
        </span>
        {whisper !== null ? (
          <span key={whisper} className="mode-when">
            · {whisper}
          </span>
        ) : null}
        <span className="ctrl-chev">▾</span>
      </button>
      {open ? (
        <div className="ctrl-pop mode-pop open" role="menu">
          <div className="ctrl-pop-head mode-head">
            {copy.title} <span>{copy.applies(harnessName, headerApplies)}</span>
          </div>
          {modes.map((option) => {
            const isPending = option.id === pending;
            return (
              <button
                key={option.id}
                type="button"
                className="ctrl-opt"
                role="menuitemradio"
                aria-checked={option.id === effective}
                aria-disabled={option.available ? undefined : true}
                data-pending={isPending ? 'true' : undefined}
                onClick={() => {
                  if (!option.available) return;
                  if (option.id !== shownId) onApprovalMode(option.id);
                  onClose();
                }}
              >
                <span className="mode-dot" data-tone={option.tone} />
                <span className="ctrl-opt-meta">
                  <span className="ctrl-opt-name">
                    {option.label}
                    {option.isHarnessDefault ? (
                      <span className="mode-default">{copy.defaultTag}</span>
                    ) : null}
                    {isPending ? (
                      <span className="mode-pending-tag">{copy.pendingTag}</span>
                    ) : option.applies !== headerApplies ? (
                      <span className="mode-apply-tag">{copy.applyTag(option.applies)}</span>
                    ) : null}
                  </span>
                  <span
                    className={option.available ? 'ctrl-opt-desc' : 'ctrl-opt-desc mode-refused'}
                  >
                    {option.available
                      ? option.description
                      : copy.unavailable(option.disabledReason)}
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

function PlanChip({ capabilities, settings, disabled, onPlan }: ComposerControlsProps) {
  const copy = composerControlsCopy.plan;
  const target = settings.pendingPlan ?? settings.plan;
  const flips = useChangeCount(target);
  return (
    <button
      type="button"
      className="ctrl-pill plan-chip"
      aria-pressed={target}
      disabled={disabled}
      data-pending={settings.pendingPlan !== null ? 'true' : undefined}
      title={capabilities.plan.applies === 'next-turn' ? copy.tipNextTurn : copy.tip}
      onClick={() => onPlan(!target)}
    >
      <ClipboardList key={flips} size={12} className={flips > 0 ? 'plan-icon pop' : 'plan-icon'} />
      <span>{copy.label}</span>
      {settings.pendingPlan !== null ? <span className="mode-when">{copy.nextTurn}</span> : null}
    </button>
  );
}

/** The 14px context ring; its popover spins it once in place, then it settles. */
export function ContextRing({ percent }: { readonly percent: number }) {
  const offset = RING_CIRCUMFERENCE * (1 - Math.min(100, Math.max(0, percent)) / 100);
  return (
    <svg className="ctx-ring" viewBox="0 0 18 18" aria-hidden>
      <circle className="track" cx="9" cy="9" r="7" />
      <circle
        className="fill"
        cx="9"
        cy="9"
        r="7"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={offset}
        style={{ ['--ring-offset' as string]: String(offset) }}
      />
    </svg>
  );
}

function FootRow({ label, value }: { readonly label: ReactNode; readonly value: ReactNode }) {
  return (
    <div className="usage-foot">
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}

function ContextPill({
  context,
  sessionCostUsd,
  cacheHitRate,
  open,
  onToggle,
}: ComposerControlsProps & Omit<PopoverProps, 'onClose'>) {
  const copy = composerControlsCopy.context;
  const percent = context === null ? 0 : Math.round(context.percentage);
  const session = [
    sessionCostUsd === null ? null : formatCost(sessionCostUsd),
    cacheHitRate === null ? null : copy.cached(cacheHitRate),
  ].filter((part) => part !== null);
  return (
    <div className="ctrl-wrap" style={{ marginLeft: 'auto' }}>
      <button
        type="button"
        className="ctrl-pill ctx-pill"
        aria-expanded={open}
        title={copy.title}
        onClick={onToggle}
      >
        <ContextRing percent={percent} />
        <span>{context === null ? '—' : `${percent}%`}</span>
      </button>
      {open ? (
        <div className="ctrl-pop right open" role="dialog" aria-label={copy.dialogLabel}>
          <div className="ctrl-pop-head">{copy.head}</div>
          <div className="usage-card">
            {context === null ? (
              <FootRow label={copy.unknown} value="" />
            ) : (
              <>
                <div className="usage-row">
                  <div className="usage-lbl">
                    <span>{copy.used}</span>
                    <strong>
                      {copy.usedValue(
                        formatTokens(context.usedTokens),
                        formatTokens(context.maxTokens),
                        percent,
                      )}
                    </strong>
                  </div>
                  <div className="usage-bar">
                    <i style={{ width: `${Math.min(100, context.percentage)}%` }} />
                  </div>
                </div>
                <FootRow
                  label={copy.breakdown(
                    context.inputTokens === null ? null : formatTokens(context.inputTokens),
                    context.cachedTokens === null ? null : formatTokens(context.cachedTokens),
                  )}
                  value={
                    context.outputTokens === null
                      ? ''
                      : copy.output(formatTokens(context.outputTokens))
                  }
                />
                {context.autoCompactAtPercent !== null ? (
                  <div className="usage-foot" style={{ borderTop: 0, paddingTop: 0 }}>
                    <span>{copy.autoCompact}</span>
                    <span>{context.autoCompactAtPercent}%</span>
                  </div>
                ) : null}
              </>
            )}
            {session.length > 0 ? (
              <FootRow label={copy.session} value={session.join(' · ')} />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
