import type { AtomRegistry } from 'effect/reactivity';

import type {
  ComposerOptionId,
  ComposerOptionTone,
  HarnessCapabilitiesWire,
} from '@isagi/shared/contracts';

import { interactionShelfCopy as copy } from '../../copy/index.js';
import type { PlanDocumentView } from '../../lib/chat/plan-document.js';
import { focusProgrammatically } from '../../lib/workspace/activation.js';

/** A build mode a plan can be approved into, as the harness names and colours it. */
export interface BuildModeOption {
  readonly id: ComposerOptionId;
  readonly label: string;
  readonly tone: ComposerOptionTone;
}

/**
 * The label and tone a build mode shows: the first option with its id across the harness's option
 * groups, in their declared order, else the bare id.
 */
export function buildModeOption(
  capabilities: HarnessCapabilitiesWire,
  id: ComposerOptionId,
): BuildModeOption {
  const mode = capabilities.optionGroups
    .flatMap((group) => group.options)
    .find((candidate) => candidate.id === id);
  return { id, label: mode?.label ?? id, tone: mode?.tone ?? 'caution' };
}

/** A plan's one-line shape: sections, steps, files and reading time. */
export function planMeta(view: PlanDocumentView): string {
  return copy.plan.meta(view.sections.length, view.steps, view.files.length, view.readMinutes);
}

/** The composer's textarea in a pane, if it is drawn. */
export function composerIn(pane: HTMLElement | null): HTMLTextAreaElement | null {
  return pane?.querySelector<HTMLTextAreaElement>('.prompt-ta') ?? null;
}

/**
 * Where the pane's keyboard belongs while a request waits: the live, expanded shelf, unless the
 * composer holds a draft. The pane's focus target asks this first, so a focus restore after the
 * request arrived lands on the shelf instead of the empty composer, where a digit would be text.
 */
export function shelfKeyboardHome(pane: HTMLElement): HTMLElement | null {
  const composer = composerIn(pane);
  if (composer !== null && composer.value.trim() !== '') return null;
  return pane.querySelector<HTMLElement>('[data-shelf-keys]');
}

/**
 * Move focus to the pane's active keyboard home: a waiting shelf, else the composer, else the pane.
 * On a phone, programmatic focus onto the composer is suppressed without substituting the pane shell.
 */
export function focusPaneKeyboardHome(
  pane: HTMLElement,
  registry: AtomRegistry.AtomRegistry,
): void {
  const target = shelfKeyboardHome(pane) ?? composerIn(pane) ?? pane;
  focusProgrammatically(registry, target, { preventScroll: true });
}
