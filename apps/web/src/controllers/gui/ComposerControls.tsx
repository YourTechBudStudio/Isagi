import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import type {
  ComposerOptionGroupWire,
  ComposerOptionId,
  ComposerOptionKey,
  HarnessCapabilitiesWire,
  SessionContextUsageWire,
  SessionSettingsWire,
} from '@isagi/shared/contracts';

import { Kbd } from '../../components/Kbd.js';
import { composerControlsCopy } from '../../copy/index.js';
import { formatCost, formatTokens } from '../../lib/chat/format.js';
import { effortBars, effortScale } from './composer-logic.js';

const RING_CIRCUMFERENCE = 43.98;

/** The open footer popover; an option picker's is keyed by its group. */
export type FooterPopover = 'model' | 'context' | `option:${ComposerOptionKey}` | null;

export interface ComposerControlsProps {
  readonly harnessName: string;
  readonly capabilities: HarnessCapabilitiesWire;
  readonly settings: SessionSettingsWire;
  readonly context: SessionContextUsageWire | null;
  readonly sessionCostUsd: number | null;
  readonly cacheHitRate: number | null;
  readonly busy: boolean;
  /** Agents in the swarm still work, which holds a relaunch even while the chat is idle. */
  readonly swarmWorking?: boolean | undefined;
  /** The pane is locked or switching interface: the pills show but do not open. */
  readonly disabled: boolean;
  /** Which footer popover is open, owned by the pane controller so `/model` and pills share one state. */
  readonly open: FooterPopover;
  readonly onOpenChange: (popover: FooterPopover) => void;
  /** Called when a popover closes via keyboard (Escape) or picking an option, to restore composer focus. */
  readonly onPopoverDismissToComposer?: (() => void) | undefined;
  readonly onModel: (model: string) => void;
  readonly onEffort: (effort: string) => void;
  readonly onOption: (key: ComposerOptionKey, id: ComposerOptionId) => void;
}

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
 * The deck footer: Model · Reasoning, one picker per option group the harness declares (in its
 * order, none when it declares none) and the Context Ring. Every list here is the
 * harness's own report (`capabilities`), never a table in the client; what is in force is
 * `settings`. A pick goes to the runtime, and the pills move when `SettingsChanged` says so, so a
 * refused pick never shows as taken.
 */
export function ComposerControls(props: ComposerControlsProps) {
  const { open, onOpenChange, onPopoverDismissToComposer } = props;
  const footer = useRef<HTMLDivElement>(null);

  const closeToComposer = useCallback(() => {
    onOpenChange(null);
    onPopoverDismissToComposer?.();
  }, [onOpenChange, onPopoverDismissToComposer]);

  useEffect(() => {
    if (open === null) return;
    const onPointer = (event: PointerEvent) => {
      if (!footer.current?.contains(event.target as Node)) onOpenChange(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeToComposer();
      }
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [closeToComposer, onOpenChange, open]);

  useEffect(() => {
    if (props.disabled && open !== null) onOpenChange(null);
  }, [onOpenChange, open, props.disabled]);

  const toggle = (which: Exclude<FooterPopover, null>) =>
    onOpenChange(open === which ? null : which);

  return (
    <div ref={footer} className="footer-row">
      <ModelPicker
        {...props}
        open={open === 'model'}
        onToggle={() => toggle('model')}
        onClose={closeToComposer}
      />
      {props.capabilities.optionGroups.map((group, index) => (
        <OptionPicker
          key={group.key}
          {...props}
          group={group}
          carriesPlan={index === 0 && props.capabilities.plan.supported}
          open={open === `option:${group.key}`}
          onToggle={() => toggle(`option:${group.key}`)}
          onClose={closeToComposer}
        />
      ))}
      <ContextPill {...props} open={open === 'context'} onToggle={() => toggle('context')} />
    </div>
  );
}

type PickerBaseProps = Omit<
  ComposerControlsProps,
  'open' | 'onOpenChange' | 'onPopoverDismissToComposer'
>;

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
}: PickerBaseProps & PopoverProps) {
  const copy = composerControlsCopy.model;
  const [search, setSearch] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const selectedModelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    setSearch('');
    searchInputRef.current?.focus();
    selectedModelRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  const { model, efforts, effort } = effortScale(capabilities, settings);
  const modelChanges = useChangeCount(settings.model);
  const effortChanges = useChangeCount(effort);
  const rise = modelChanges + effortChanges;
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
        title={efforts.length >= 2 ? copy.effortShortcutTitle : undefined}
        onClick={onToggle}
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
                  ref={searchInputRef}
                  type="text"
                  placeholder={copy.search}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              <div className="uni-list">
                {capabilities.models.length === 0 ? (
                  <div className="ctrl-opt-desc">{copy.noModels}</div>
                ) : null}
                {listed.map((candidate, index) => {
                  const isSelected = candidate.id === settings.model;
                  return (
                    <button
                      key={candidate.id}
                      ref={isSelected ? selectedModelRef : undefined}
                      type="button"
                      className="ctrl-opt"
                      aria-checked={isSelected}
                      onClick={() => {
                        if (!isSelected) onModel(candidate.id);
                      }}
                    >
                      <span className="ctrl-opt-meta">
                        <span className="ctrl-opt-name">{candidate.displayName}</span>
                        {candidate.description ? (
                          <span className="ctrl-opt-desc" title={candidate.description}>
                            {candidate.description}
                          </span>
                        ) : null}
                      </span>
                      <span className="ctrl-opt-check">✓</span>
                      {index < 9 ? <Kbd>⌘{index + 1}</Kbd> : null}
                    </button>
                  );
                })}
              </div>
            </div>
            {efforts.length > 0 ? (
              <div className="uni-col">
                <div className="uni-col-head">
                  {copy.reasoning} <span>{model?.displayName}</span>
                </div>
                <div className="uni-list">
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
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * One harness-declared option group as a pill and popover: its title, option names and tones are
 * the harness's. `carriesPlan` puts Plan's dimming and pending whisper on this pill (the first
 * group, when the harness supports Plan).
 */
function OptionPicker({
  harnessName,
  settings,
  busy,
  swarmWorking,
  disabled,
  onOption,
  group,
  carriesPlan,
  open,
  onToggle,
  onClose,
}: PickerBaseProps &
  PopoverProps & { readonly group: ComposerOptionGroupWire; readonly carriesPlan: boolean }) {
  const copy = composerControlsCopy.mode;
  const options = group.options;
  const effective = settings.effectiveOptions[group.key] ?? settings.options[group.key] ?? null;
  const pending = settings.pendingOptions[group.key] ?? null;
  const shownId = pending ?? effective;
  const shown =
    options.find((option) => option.id === shownId) ??
    options.find((option) => option.isHarnessDefault) ??
    null;
  const pendingOption =
    pending === null ? null : (options.find((option) => option.id === pending) ?? null);
  const pendingPlanChange =
    carriesPlan && settings.pendingPlan !== null && settings.pendingPlan !== settings.plan
      ? settings.pendingPlan
      : null;
  const planOn = carriesPlan && settings.plan;
  const whisperParts = [
    pendingOption === null ? null : copy.whisper(pendingOption.applies, busy, swarmWorking),
    pendingPlanChange === null ? null : copy.planWhisper(pendingPlanChange),
  ].filter((part) => part !== null);
  const whisper = whisperParts.length > 0 ? whisperParts.join(' · ') : null;
  const headerApplies = group.applies;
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
        data-option-group={group.key}
        data-pending={pendingOption !== null ? 'true' : undefined}
        data-plan={planOn ? 'true' : undefined}
        title={planOn && shown ? copy.planDims(shown.label) : undefined}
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
            {group.label} <span>{copy.applies(harnessName, headerApplies)}</span>
          </div>
          {options.map((option) => {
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
                  if (option.id !== shownId) onOption(group.key, option.id);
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
    <div className="ctx-pop-foot">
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
}: PickerBaseProps & Omit<PopoverProps, 'onClose'>) {
  const copy = composerControlsCopy.context;
  const percent =
    context === null || context.percentage === null ? null : Math.round(context.percentage);
  const subOnePercent =
    percent === 0 && context !== null && context.usedTokens !== null && context.usedTokens > 0;
  const percentLabel = percent === null ? '—' : subOnePercent ? '<1%' : `${percent}%`;
  const ringPercent = percent === null ? 0 : subOnePercent ? 1 : percent;
  const autoCompactPercent =
    context !== null && context.autoCompactAtTokens !== null && context.maxTokens > 0
      ? Math.round((context.autoCompactAtTokens / context.maxTokens) * 100)
      : null;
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
        <ContextRing percent={ringPercent} />
        <span>{percentLabel}</span>
      </button>
      {open ? (
        <div className="ctrl-pop right open" role="dialog" aria-label={copy.dialogLabel}>
          <div className="ctrl-pop-head">{copy.head}</div>
          <div className="ctx-pop-card">
            {context === null || context.usedTokens === null || percent === null ? (
              <FootRow label={copy.unknown} value="" />
            ) : (
              <>
                <div className="ctx-pop-row">
                  <div className="ctx-pop-lbl">
                    <span>{copy.used}</span>
                    <strong>
                      {copy.usedValue(
                        `${context.estimated ? '≈' : ''}${formatTokens(context.usedTokens)}`,
                        formatTokens(context.maxTokens),
                        percentLabel,
                      )}
                    </strong>
                  </div>
                  <div className="ctx-pop-bar">
                    <i style={{ width: `${Math.min(100, context.percentage ?? 0)}%` }} />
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
                {autoCompactPercent !== null ? (
                  <div className="ctx-pop-foot" style={{ borderTop: 0, paddingTop: 0 }}>
                    <span>{copy.autoCompact}</span>
                    <span>{autoCompactPercent}%</span>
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
