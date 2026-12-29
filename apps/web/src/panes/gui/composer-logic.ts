/**
 * The composer's decisions, apart from its markup: which send the button makes, what reaches the
 * wire for it, where an effort sits on a model's scale, and how kept work reads in one line.
 */
import type {
  HarnessCapabilitiesWire,
  PromptDeliveryModeWire,
  SessionSettingsWire,
} from '@isagi/shared/contracts';

import { chatScreenCopy } from '../../copy/index.js';
import { moveIndex } from '../../lib/keyboard-selection.js';

export type SendMode = 'send' | 'steer' | 'queue' | 'skip';

/** The composer's primary action button: `stop` when busy with an empty draft, else a send mode. */
export type ComposerActionMode = SendMode | 'stop';

/** A pending approval, question or plan the user is being asked about. */
export type WaitingKind = 'approval' | 'question' | 'plan';

/**
 * The send button's mode. A pending prompt makes it Skip & send; a busy agent takes a steer (or a
 * queued message, holding ⌘/Ctrl, or always when the harness cannot steer); an idle one a send.
 */
export function sendMode(input: {
  readonly waiting: WaitingKind | null;
  readonly busy: boolean;
  readonly supportsSteer: boolean;
  readonly queueHeld: boolean;
}): SendMode {
  if (input.waiting !== null && input.waiting !== 'plan') return 'skip';
  if (input.busy) return input.queueHeld || !input.supportsSteer ? 'queue' : 'steer';
  return 'send';
}

export function composerActionMode(input: {
  readonly waiting: WaitingKind | null;
  readonly busy: boolean;
  readonly supportsSteer: boolean;
  readonly supportsInterrupt: boolean;
  readonly draftEmpty: boolean;
  readonly queueHeld: boolean;
}): ComposerActionMode {
  if (
    input.busy &&
    input.waiting === null &&
    input.supportsInterrupt &&
    input.draftEmpty &&
    !input.queueHeld
  ) {
    return 'stop';
  }
  return sendMode(input);
}

/** The wire delivery for a mode; Skip lands in the turn it interrupts, so it steers when it can. */
export function deliveryFor(
  mode: SendMode,
  supportsSteer: boolean,
): { readonly delivery: PromptDeliveryModeWire; readonly skipActivePrompt: boolean } {
  switch (mode) {
    case 'send':
      return { delivery: 'send', skipActivePrompt: false };
    case 'steer':
      return { delivery: 'steer', skipActivePrompt: false };
    case 'queue':
      return { delivery: 'queue', skipActivePrompt: false };
    case 'skip':
      return { delivery: supportsSteer ? 'steer' : 'queue', skipActivePrompt: true };
  }
}

export type EffortBarLevel = 'low' | 'medium' | 'high' | 'max';

export interface EffortScale {
  readonly model: HarnessCapabilitiesWire['models'][number] | null;
  readonly efforts: readonly string[];
  readonly effort: string | null;
}

/** Resolves the active model, its supported effort scale, and the effective effort in force. */
export function effortScale(
  capabilities: HarnessCapabilitiesWire,
  settings: SessionSettingsWire,
): EffortScale {
  const model = capabilities.models.find((candidate) => candidate.id === settings.model) ?? null;
  const efforts = model?.supportedEfforts ?? [];
  const effort = settings.effort ?? model?.defaultEffort ?? null;
  return { model, efforts, effort };
}

/**
 * The three reasoning bars: how far up a model's own effort scale the pick sits.
 * Scales of four or more levels reserve `'max'` (all bars, violet) for the top rung and map the
 * remaining levels across `'low'` → `'high'` so the second-highest level still fills all three.
 */
export function effortBars(effort: string | null, efforts: readonly string[]): EffortBarLevel {
  if (effort === null || efforts.length === 0) return 'medium';
  const index = efforts.indexOf(effort);
  if (index < 0) return 'medium';
  const hasMaxTier = efforts.length >= 4;
  if (hasMaxTier && index === efforts.length - 1) return 'max';
  const topRegularIndex = hasMaxTier ? efforts.length - 2 : efforts.length - 1;
  const position = topRegularIndex === 0 ? 1 : index / topRegularIndex;
  return position < 0.34 ? 'low' : position < 0.67 ? 'medium' : 'high';
}

/**
 * Steps one rung higher (`delta: 1`) or lower (`delta: -1`) on a model's effort scale, wrapping
 * around at either end. Returns `null` when the model has fewer than two effort levels.
 */
export function cycleEffort(
  effort: string | null,
  efforts: readonly string[],
  delta: 1 | -1,
): string | null {
  if (efforts.length < 2) return null;
  const index = effort === null ? -1 : efforts.indexOf(effort);
  const next = moveIndex(index < 0 ? null : index, delta, efforts.length);
  return next === null ? null : (efforts[next] ?? null);
}

/** One line of kept work: the first line of text, quoted and clipped, then its image count. */
export function keptPreview(skills: readonly string[], text: string, images: number): string {
  const line = [...skills, text].join(' ').split('\n')[0]?.trim() ?? '';
  const clipped = line.length > 72 ? `${line.slice(0, 72)}…` : line;
  const media = images > 0 ? chatScreenCopy.kept.images(images) : '';
  return [clipped && `“${clipped}”`, media].filter(Boolean).join(' · ');
}

// Must match `.gui-pane .prompt-ta` line-height (24px) and `.skill-chips` row pitch in `gui.css`.
const PROMPT_LINE_HEIGHT = 24;
const SKILL_TEXT_GAP = 6;
const MIN_INLINE_TEXT_WIDTH = 48;

/**
 * Computes the first-line `text-indent` and `padding-top` for `.prompt-ta` so typed text starts
 * immediately to the right of the last selected skill chip and wraps to the left edge below it.
 */
export function computeSkillTextOffset(input: {
  readonly fieldWidth: number;
  readonly lastChipLeft: number;
  readonly lastChipTop: number;
  readonly lastChipWidth: number;
}): { readonly textIndent: number; readonly paddingTop: number } {
  const rowTop = Math.max(
    0,
    Math.floor(input.lastChipTop / PROMPT_LINE_HEIGHT) * PROMPT_LINE_HEIGHT,
  );
  const chipRight = Math.ceil(input.lastChipLeft + input.lastChipWidth) + SKILL_TEXT_GAP;
  if (input.fieldWidth > 0 && input.fieldWidth - chipRight < MIN_INLINE_TEXT_WIDTH) {
    return { textIndent: 0, paddingTop: rowTop + PROMPT_LINE_HEIGHT };
  }
  return { textIndent: chipRight, paddingTop: rowTop };
}
