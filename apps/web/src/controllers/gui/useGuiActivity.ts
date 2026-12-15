import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import type { SpawnRecordWire } from '@isagi/shared/contracts';

import type { ChatSession } from '../../lib/chat/reducer.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useShortcut } from '../../lib/shortcuts/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import { paneFocusAllowed } from '../../lib/workspace/activation.js';
import type { PlanReaderMode } from './PlanReader.js';
import { buildModeOption, composerIn } from './shelf-model.js';
import type { InteractionAnswer } from './useInteractionAnswer.js';

type PlanReaderOpen = { readonly source: 'review' | 'approved'; readonly at: string | null };

/**
 * Which agent sessions' Overview has opened by itself, in `sessionStorage`: pane view state, kept
 * for the page's lifetime across reloads but not written anywhere the runtime owns. A missing or
 * blocked storage degrades to this page's memory.
 */
const autoOpenedMemory = new Set<number>();
const autoOpenedKey = (agentSessionId: number) =>
  `isagi.gui.overview-auto-opened.${agentSessionId}`;

function overviewAutoOpened(agentSessionId: number): boolean {
  if (autoOpenedMemory.has(agentSessionId)) return true;
  try {
    return globalThis.sessionStorage?.getItem(autoOpenedKey(agentSessionId)) === '1';
  } catch {
    return false;
  }
}

function markOverviewAutoOpened(agentSessionId: number): void {
  autoOpenedMemory.add(agentSessionId);
  try {
    globalThis.sessionStorage?.setItem(autoOpenedKey(agentSessionId), '1');
  } catch {
    // Memory keeps it for this page.
  }
}

export interface GuiActivity {
  readonly overviewOpen: boolean;
  readonly setOverviewOpen: (open: boolean) => void;
  readonly activeSpawn: SpawnRecordWire | null;
  readonly openSpawn: (spawnId: string) => void;
  readonly closeSpawn: () => void;
  readonly reader: {
    readonly open: boolean;
    readonly at: string | null;
    readonly plan: { readonly title: string; readonly markdown: string } | null;
    readonly mode: PlanReaderMode | null;
  };
  readonly openPlan: (at: string | null) => void;
  readonly openApprovedPlan: () => void;
  readonly closePlan: () => void;
  /** `Request changes`: the composer takes the feedback. */
  readonly focusComposer: () => void;
}

/**
 * The pane-local view state around the chat: which spawn the sidebar shows, whether the Overview is
 * open, and the plan reader. None of it is session state, so none of it reaches the runtime; the
 * session only decides what is there to show.
 */
export function useGuiActivity({
  agentSessionId,
  answer,
  chatSession,
  narrow,
  focused,
  paneRef,
  onInterrupt,
}: {
  readonly agentSessionId: number;
  /** The active interaction's one answer state, shared with the shelf. */
  readonly answer: InteractionAnswer;
  readonly chatSession: ChatSession | null;
  readonly narrow: boolean;
  readonly focused: boolean;
  readonly paneRef: RefObject<HTMLElement | null>;
  readonly onInterrupt: () => void;
}): GuiActivity {
  const spawns = chatSession?.spawns ?? [];
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeSpawn = spawns.find((spawn) => spawn.id === activeId) ?? null;

  // The Overview opens by itself once per agent session: the first time spawns appear live, while
  // there is room and the sidebar is shut. Spawns already there when the first snapshot lands
  // (a reload, a remount, an app restart) are not appearing, and the page remembers an auto-open
  // so a reload mid-session never repeats it.
  const sessionLoaded = chatSession !== null;
  const hadSpawns = useRef<boolean | null>(null);
  useEffect(() => {
    if (!sessionLoaded) return;
    const has = spawns.length > 0;
    if (hadSpawns.current === null) {
      hadSpawns.current = has;
      if (has) markOverviewAutoOpened(agentSessionId);
      return;
    }
    if (!has || hadSpawns.current) return;
    hadSpawns.current = true;
    if (overviewAutoOpened(agentSessionId)) return;
    markOverviewAutoOpened(agentSessionId);
    if (!narrow && activeId === null) setOverviewOpen(true);
  }, [sessionLoaded, spawns.length, narrow, activeId, agentSessionId]);
  useEffect(() => {
    if (narrow) setOverviewOpen(false);
  }, [narrow]);

  // Opening a spawn closes the Overview: narrow, the sheet covers it; wide, the inline sidebar
  // takes the right edge the popover floats over, where it would cover the transcript.
  const openSpawn = useCallback((spawnId: string) => {
    setActiveId(spawnId);
    setOverviewOpen(false);
  }, []);
  const closeSpawn = useCallback(() => setActiveId(null), []);

  const registry = useRegistry();
  const [readerOpen, setReaderOpen] = useState<PlanReaderOpen | null>(null);
  const interaction = chatSession?.activeInteraction ?? null;
  const planInteraction = interaction?.kind === 'plan' ? interaction : null;
  const approvedPlan = chatSession?.approvedPlan ?? null;
  const planRequestId = planInteraction?.requestId ?? null;
  useEffect(() => {
    // A reader opened for review closes once that review is over.
    if (planRequestId === null) {
      setReaderOpen((current) => (current?.source === 'review' ? null : current));
    }
  }, [planRequestId]);
  // A new native session drops the approved plan, and the read-only reader with it.
  useEffect(() => {
    if (approvedPlan === null) {
      setReaderOpen((current) => (current?.source === 'approved' ? null : current));
    }
  }, [approvedPlan]);

  // The reader and the shelf answer through the same state, so one request gets one answer.
  const planAnswer =
    answer.requestId !== null && answer.requestId === planRequestId ? answer : null;

  const reviewing = readerOpen?.source === 'review' && planInteraction !== null;
  const readingApproved =
    readerOpen?.source === 'approved' && approvedPlan !== null && planInteraction === null;
  const capabilities = chatSession?.capabilities ?? null;
  const mode: PlanReaderMode | null =
    reviewing && capabilities !== null
      ? {
          kind: 'review',
          modes: planInteraction.buildModes.map((id) => buildModeOption(capabilities, id)),
          pending: planAnswer?.pending ?? false,
          error: planAnswer?.error ?? null,
          onBuild: (index) => {
            const buildMode = planInteraction.buildModes[index];
            if (buildMode !== undefined) {
              planAnswer?.respond({ kind: 'plan', decision: 'build', buildMode });
            }
          },
          onRevise: (feedback) =>
            planAnswer?.respond({ kind: 'plan', decision: 'revise', feedback }),
        }
      : readingApproved && capabilities !== null
        ? {
            kind: 'approved',
            modeLabel: buildModeOption(capabilities, approvedPlan.buildMode).label,
            version: approvedPlan.version,
          }
        : null;
  const plan = reviewing ? planInteraction.plan : readingApproved ? approvedPlan : null;

  // Escape-to-dismiss for local overlays (sidebar, then Overview) belongs to this component
  // (ADR 0003); interrupting a busy turn is an app shortcut in `lib/shortcuts/keymap.ts`.
  useEffect(() => {
    if (!focused || (activeId === null && !overviewOpen)) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !paneFocusAllowed(registry)) return;
      if (activeId !== null) {
        setActiveId(null);
        event.preventDefault();
      } else if (overviewOpen) {
        setOverviewOpen(false);
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [focused, activeId, overviewOpen, registry]);

  const canInterrupt =
    chatSession !== null &&
    chatSession.busy &&
    chatSession.capabilities.supportsInterrupt &&
    chatSession.activeInteraction === null;
  useShortcut('interrupt-active-chat', {
    enabled: (event) =>
      focused &&
      canInterrupt &&
      activeId === null &&
      !overviewOpen &&
      paneFocusAllowed(registry) &&
      (!isEditableEventTarget(event.target) || event.target === composerIn(paneRef.current)),
    run: () => onInterrupt(),
  });

  const focusComposer = useCallback(() => {
    composerIn(paneRef.current)?.focus();
  }, [paneRef]);

  return {
    overviewOpen,
    setOverviewOpen,
    activeSpawn,
    openSpawn,
    closeSpawn,
    reader: { open: mode !== null && plan !== null, at: readerOpen?.at ?? null, plan, mode },
    openPlan: (at) => setReaderOpen({ source: 'review', at }),
    openApprovedPlan: () => setReaderOpen({ source: 'approved', at: null }),
    closePlan: () => setReaderOpen(null),
    focusComposer,
  };
}
