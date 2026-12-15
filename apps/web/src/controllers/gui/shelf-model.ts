import type { ApprovalModeId, HarnessCapabilitiesWire } from '@isagi/shared/contracts';

import { interactionShelfCopy as copy } from '../../copy/index.js';
import type { PlanDocumentView } from '../../lib/chat/plan-document.js';

/** A build mode a plan can be approved into, as the harness names and colours it. */
export interface BuildModeOption {
  readonly id: ApprovalModeId;
  readonly label: string;
  readonly tone: 'safe' | 'caution' | 'danger';
}

/** The label and tone a build mode shows, from the harness's own mode list. */
export function buildModeOption(
  capabilities: HarnessCapabilitiesWire,
  id: ApprovalModeId,
): BuildModeOption {
  const mode = capabilities.approvalModes.find((candidate) => candidate.id === id);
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

/** Move focus to the pane's active keyboard home: a waiting shelf, else the composer, else the pane. */
export function focusPaneKeyboardHome(pane: HTMLElement): void {
  (shelfKeyboardHome(pane) ?? composerIn(pane) ?? pane).focus({ preventScroll: true });
}
