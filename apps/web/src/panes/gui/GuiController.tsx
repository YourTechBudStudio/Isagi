import { useAtom, useAtomValue } from '@effect/atom-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { AgentSessionMetadata, SurfaceDetail, SurfacePane } from '@isagi/shared/contracts';

import { PaneActionCluster } from '../../components/PaneActionCluster.js';
import { chatScreenCopy, composerCopy, swarmWorkingCopy } from '../../copy/index.js';
import { promotedArtifactPane } from '../../lib/browser/promoted-artifact.js';
import { replacementBlock } from '../../lib/chat/activity.js';
import { dismissedChecklistKeyAtom } from '../../lib/chat/checklist-dismiss.js';
import {
  paneScreenAttention,
  paneScreenFor,
  type GuiPaneScreenKind,
} from '../../lib/chat/lifecycle.js';
import type { ChatState } from '../../lib/chat/reducer.js';
import {
  composerStatus,
  dockedChecklist,
  isChatEmpty,
  transcriptItems,
} from '../../lib/chat/transcript.js';
import { useChatVerbosity } from '../../lib/client-settings/queries.js';
import {
  interactionOrigin,
  setPaneInteraction,
  useInteractionSwitchPending,
} from '../../lib/fluidcast/commits.js';
import { harnessLabel } from '../../lib/harness-labels.js';
import { useAppRun, useRegistry } from '../../lib/state/registry.js';
import { activatePane, usePaneFocusTarget } from '../../lib/workspace/activation.js';
import { attentionForPane, attentionSourcesAtom } from '../../lib/workspace/attention.js';
import { cachedWorkspaceData } from '../../lib/workspace/queries.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { paneToolIconId } from '../../lib/workspace/surface-presentation.js';
import type { AttentionState } from '../../lib/workspace/types.js';
import { useAgentPaneLeadingActions } from '../chrome/agentPaneActions.js';
import { PaneFrame } from '../chrome/PaneFrame.js';
import { usePaneChromeActions } from '../chrome/usePaneChromeActions.js';
import { usePaneMenu } from '../chrome/usePaneMenu.js';
import { ChatEmptyStage } from './ChatEmptyStage.js';
import { effortScale } from './composer-logic.js';
import { ComposerControls, type FooterPopover } from './ComposerControls.js';
import { GlowingDeck } from './GlowingDeck.js';
import { GuiPaneScreen } from './GuiPaneScreen.js';
import { GuiPeek } from './GuiPeek.js';
import { InteractionShelf } from './InteractionShelf.js';
import {
  initialSweepTracker,
  nextSweep,
  toolStarts,
  type SweepSample,
  type SweepTracker,
} from './live-sweep.js';
import { LiveStatusBar } from './LiveStatusBar.js';
import { MarkdownLinkMenu, type MarkdownLinkMenuHandle } from './MarkdownLinkMenu.js';
import { OverviewPopover } from './OverviewPopover.js';
import { clampInlineSidebarWidth, guiPaneLayout } from './pane-layout.js';
import { PlanReader } from './PlanReader.js';
import { PlanStrip } from './PlanStrip.js';
import { QueueStrip } from './QueueStrip.js';
import { ResumeSessionPopover } from './ResumeSessionPopover.js';
import { RewindStrip } from './RewindStrip.js';
import { RightSidebar } from './RightSidebar.js';
import { buildModeOption, focusPaneKeyboardHome } from './shelf-model.js';
import { useSidebarResize } from './sidebar-resize.js';
import { SpawnRow } from './SpawnRow.js';
import { SwarmRow } from './SwarmRow.js';
import { TodoStrip } from './TodoStrip.js';
import { TranscriptStream, type TranscriptArtifacts } from './TranscriptStream.js';
import { useEffortCycling } from './useEffortCycling.js';
import { useEmptyStageMotion } from './useEmptyStageMotion.js';
import { activeArtifactKey, activeSpawnId, useGuiActivity } from './useGuiActivity.js';
import { useGuiArtifacts, type OpenArtifact } from './useGuiArtifacts.js';
import { useGuiRewind } from './useGuiRewind.js';
import { useGuiSession } from './useGuiSession.js';
import { useInteractionAnswer } from './useInteractionAnswer.js';
import { usePeek } from './usePeek.js';
import { useStickToBottom } from './useStickToBottom.js';

export type GuiAgentSession = AgentSessionMetadata & {
  readonly interaction: Extract<AgentSessionMetadata['interaction'], { readonly mode: 'gui' }>;
};

function useLiveSweep(agentSessionId: number, chat: ChatState): number {
  const session = chat.session;
  const count = useMemo(() => toolStarts(chat), [chat]);
  const sample: SweepSample = {
    sessionId: agentSessionId,
    loaded: session !== null,
    busy: session?.busy === true,
    waiting: session !== null && session.activeInteraction !== null,
    count,
  };
  const [tracker, setTracker] = useState<SweepTracker>(() => initialSweepTracker(sample));
  const next = nextSweep(tracker, sample);
  if (next !== tracker) setTracker(next);
  return next.sweep;
}

function usePaneWidth(element: React.RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const update = (next: number) => {
      const rounded = Math.round(next);
      setWidth((current) => (current === rounded ? current : rounded));
    };
    update(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [element]);
  return width;
}

/** True when the user has an active non-collapsed text selection inside `shell`. */
function hasSelectionIn(shell: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return (
    (selection.anchorNode !== null && shell.contains(selection.anchorNode)) ||
    (selection.focusNode !== null && shell.contains(selection.focusNode))
  );
}

/**
 * Routes pane activation and non-dragging primary clicks on the pane shell to its keyboard home
 * (waiting shelf, else composer, else shell), leaving interactive descendants, active text
 * selections, and skipped overlays (`PlanReader`) undisturbed.
 */
function usePaneClickFocus(
  shellRef: React.RefObject<HTMLElement | null>,
  options: { readonly skip: boolean },
): () => void {
  const pointerDownRef = useRef(false);
  const skipRef = useRef(options.skip);
  useLayoutEffect(() => {
    skipRef.current = options.skip;
  }, [options.skip]);

  const focusKeyboardHome = useCallback((shell: HTMLElement) => {
    if (skipRef.current || hasSelectionIn(shell)) return;
    const active = document.activeElement;
    if (active !== null && active !== shell && shell.contains(active)) return;
    focusPaneKeyboardHome(shell);
  }, []);

  const focusShell = useCallback(() => {
    const shell = shellRef.current;
    if (!shell || pointerDownRef.current) return;
    focusKeyboardHome(shell);
  }, [focusKeyboardHome, shellRef]);

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const onPointerDown = () => {
      pointerDownRef.current = true;
    };
    const clearPointer = () => {
      pointerDownRef.current = false;
    };
    const onClick = (event: MouseEvent) => {
      pointerDownRef.current = false;
      if (event.button !== 0) return;
      focusKeyboardHome(shell);
    };
    shell.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', clearPointer, true);
    window.addEventListener('pointercancel', clearPointer, true);
    window.addEventListener('blur', clearPointer);
    shell.addEventListener('click', onClick);
    return () => {
      shell.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', clearPointer, true);
      window.removeEventListener('pointercancel', clearPointer, true);
      window.removeEventListener('blur', clearPointer);
      shell.removeEventListener('click', onClick);
    };
  }, [focusKeyboardHome, shellRef]);

  return focusShell;
}

/**
 * An agent pane in the Chat UI: the hosted SDK session drawn as the Editorial Terminal transcript
 * over the Glowing Deck composer. While the pane cannot talk to its agent, one `GuiPaneScreen`
 * replaces both, and the pane header says why; while live, the header is the runtime's own
 * attention. Never mounts a terminal.
 */
export function GuiController({
  pane,
  surface,
  agentSession,
  focused,
  onFocus,
}: {
  readonly pane: SurfacePane;
  readonly surface: SurfaceDetail;
  readonly agentSession: GuiAgentSession;
  readonly focused: boolean;
  readonly onFocus: () => void;
}) {
  const shellRef = useRef<HTMLElement>(null);
  const run = useAppRun();
  const chrome = usePaneChromeActions({
    worktreeId: surface.worktreeId,
    surfaceId: surface.id,
    paneId: pane.id,
  });
  const withPaneMenu = usePaneMenu(chrome, true);
  const leadingActions = useAgentPaneLeadingActions(pane.id, agentSession.interaction, chrome);
  const switchPending = useInteractionSwitchPending(pane.id);
  const verbosity = useChatVerbosity();
  const selectPaneAttention = useCallback(
    (sourcesByKey: Parameters<typeof attentionForPane>[0]) =>
      attentionForPane(sourcesByKey, pane.id),
    [pane.id],
  );
  const runtimeAttention = useAtomValue(attentionSourcesAtom, selectPaneAttention);

  const { interaction } = agentSession;
  const session = useGuiSession(agentSession.id, {
    executionState: interaction.executionState,
    executionId: interaction.executionId,
    fault: interaction.fault,
  });
  const splitRef = useRef<HTMLDivElement>(null);
  const paneWidth = usePaneWidth(splitRef);
  const layout = guiPaneLayout(paneWidth);
  const { scroll, onScroll } = useStickToBottom(session.chat.revision, session.outbox.length);
  const sweep = useLiveSweep(agentSession.id, session.chat);
  const [screenError, setScreenError] = useState<string | null>(null);
  const [screenPending, setScreenPending] = useState<'reconnect' | 'terminal' | null>(null);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [openControlPopover, setOpenControlPopover] = useState<FooterPopover>(null);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [composerNote, setComposerNote] = useState<string | null>(null);
  const [slashOpen, setSlashOpen] = useState(false);

  useEffect(() => {
    setResumeOpen(false);
    setOpenControlPopover(null);
    setComposerError(null);
    setComposerNote(null);
  }, [agentSession.id, interaction.executionId]);

  useEffect(() => {
    if (session.lifecycle.phase !== 'live' && session.lifecycle.phase !== 'resetting') {
      setResumeOpen(false);
      setOpenControlPopover(null);
    }
  }, [session.lifecycle.phase]);

  const harnessName = harnessLabel(agentSession.harness);
  const screen = paneScreenFor(session.lifecycle);
  const chatSession = session.chat.session;
  const swarmWorking = chatSession?.swarm?.working === true;
  useEffect(() => {
    if (!swarmWorking) setComposerNote((note) => (note === swarmWorkingCopy ? null : note));
  }, [swarmWorking]);
  const transcript = useMemo(() => transcriptItems(session.chat), [session.chat]);
  const [dismissedChecklistKey, setDismissedChecklistKey] = useAtom(
    dismissedChecklistKeyAtom(agentSession.id),
  );
  const shownChecklist = useMemo(
    () => dockedChecklist(session.chat, dismissedChecklistKey),
    [session.chat, dismissedChecklistKey],
  );
  const answer = useInteractionAnswer(
    chatSession?.activeInteraction?.requestId ?? null,
    session.respond,
  );
  const peek = usePeek({
    run: session.chat.compactionRun,
    covered: (chatSession?.activeInteraction ?? null) !== null || resumeOpen || slashOpen,
    sessionKey: `${agentSession.id}:${interaction.executionId ?? ''}`,
  });
  // A stream goes live on a snapshot, which already carries any compaction still running. One that
  // started and ended while the stream was down has nothing left to report.
  const { setStarting } = peek;
  useEffect(() => {
    if (session.lifecycle.phase === 'live') setStarting(false);
  }, [session.lifecycle.phase, setStarting]);
  const activity = useGuiActivity({
    answer,
    chatSession,
    narrow: layout.narrow,
    overviewFits: layout.overviewFits,
    focused,
    paneRef: shellRef,
    peekDismissible: peek.dismissible,
    popoverOpen: resumeOpen || slashOpen || openControlPopover !== null,
    onDismissPeek: peek.dismiss,
    onInterrupt: session.interrupt,
  });
  const registry = useRegistry();
  const { openArtifact } = activity;
  const showArtifact = useCallback<OpenArtifact>(
    (artifact, fragment) => {
      const promoted = promotedArtifactPane(
        cachedWorkspaceData(registry),
        surface.worktreeId,
        artifact.key,
      );
      if (promoted === null) openArtifact(artifact, fragment);
      else activatePane(registry, promoted);
    },
    [registry, surface.worktreeId, openArtifact],
  );
  const artifacts = useGuiArtifacts({
    agentSessionId: agentSession.id,
    transcript,
    onOpen: showArtifact,
  });
  const activeArtifact = activeArtifactKey(activity.activeTarget);
  const transcriptArtifacts = useMemo<TranscriptArtifacts>(
    () => ({ byReply: artifacts.byReply, activeKey: activeArtifact, onOpen: artifacts.open }),
    [artifacts.byReply, artifacts.open, activeArtifact],
  );
  const rewind = useGuiRewind({
    agentSessionId: agentSession.id,
    executionId: interaction.executionId,
    chatSession,
    transcript,
    focused,
    paneRef: shellRef,
    blockedByOverlay:
      resumeOpen ||
      openControlPopover !== null ||
      peek.visible ||
      activity.overviewOpen ||
      activity.reader.open ||
      chatSession?.activeInteraction !== null,
    onRestoreDraft: session.updateDraft,
    onFocusComposer: activity.focusComposer,
    onSwarmBlocked: () => setComposerNote(swarmWorkingCopy),
  });
  const focusShell = usePaneClickFocus(shellRef, { skip: activity.reader.open });
  usePaneFocusTarget({ surfaceId: surface.id, paneId: pane.id, priority: 100, focus: focusShell });
  const sidebar = useSidebarResize(splitRef);
  const sidebarWidth = clampInlineSidebarWidth(sidebar.width, paneWidth);
  const linkMenuRef = useRef<MarkdownLinkMenuHandle>(null);
  const onLinkContextMenuCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    linkMenuRef.current?.openFromEvent(event);
  }, []);
  // A snapshot must land before the chat draws; until then, a quiet screen of the right kind.
  const shown: GuiPaneScreenKind | 'blank' | null =
    screen === null && chatSession === null ? 'blank' : screen;
  const liveChatMounted = shown === null && chatSession !== null;
  const isEmpty =
    liveChatMounted &&
    isChatEmpty({
      session: chatSession,
      transcriptLength: transcript.length,
      checklist: shownChecklist?.steps ?? null,
      outboxLength: session.outbox.length,
    });
  const emptyMotion = useEmptyStageMotion(isEmpty, liveChatMounted);
  const attention: AttentionState =
    shown === null || shown === 'blank' ? runtimeAttention : paneScreenAttention(shown);
  const statusLabel =
    shown === 'starting'
      ? chatScreenCopy.starting.status
      : shown === 'relaunching'
        ? chatScreenCopy.relaunching.status
        : shown === 'reconnecting'
          ? chatScreenCopy.reconnecting.status
          : shown === 'faulted'
            ? session.lifecycle.phase === 'faulted' &&
              session.lifecycle.code === 'gui_stream_malformed'
              ? chatScreenCopy.faulted.malformed.status
              : chatScreenCopy.faulted.status
            : '';

  const switchToTerminal = () => {
    setScreenPending('terminal');
    setScreenError(null);
    run(
      setPaneInteraction({
        surfaceId: surface.id,
        paneId: pane.id,
        agentSessionId: agentSession.id,
        mode: 'terminal',
        from: interactionOrigin(agentSession),
      }),
    )
      .catch((error: unknown) => setScreenError(formatRuntimeError(error)))
      .finally(() => setScreenPending(null));
  };
  const reconnect = () => {
    setScreenError(null);
    session.reconnect();
  };
  useEffect(() => {
    if (session.lifecycle.phase !== 'faulted') setScreenPending(null);
  }, [session.lifecycle.phase]);

  const scale =
    chatSession !== null ? effortScale(chatSession.capabilities, chatSession.settings) : null;
  const supportedEfforts = scale?.efforts ?? [];
  const currentEffort = scale?.effort ?? null;
  const canCycleEffort = !chrome.locked && !switchPending && supportedEfforts.length >= 2;
  const effortCycling = useEffortCycling({
    efforts: supportedEfforts,
    effort: currentEffort,
    resetKey: `${agentSession.id}:${interaction.executionId ?? ''}:${chatSession?.settings.model ?? ''}`,
    onEffort: (effort) => session.updateSettings({ effort }),
  });

  const approvedPlan =
    chatSession !== null &&
    chatSession.approvedPlan !== null &&
    chatSession.activeInteraction?.kind !== 'plan'
      ? chatSession.approvedPlan
      : null;
  const queuedPrompts = chatSession?.queuedPrompts ?? [];
  const hasBottomStrip = shownChecklist !== null || rewind.active || queuedPrompts.length > 0;
  const dockTier: 0 | 1 | 2 =
    approvedPlan !== null && hasBottomStrip ? 2 : approvedPlan !== null || hasBottomStrip ? 1 : 0;
  const liveTurnStatus = chatSession !== null ? composerStatus(chatSession, transcript) : null;
  const peekShowsCompaction = peek.visible && peek.panel?.kind === 'compact';
  const compactionActive =
    session.chat.compactionRun !== null && session.chat.compactionRun.phase !== 'finished';
  const compact = (instructions: string | null) => {
    setComposerError(null);
    setComposerNote(null);
    peek.setStarting(true);
    void session.compact(instructions).then((result) => {
      if (result.ok) {
        // A queued one waits in the queue strip; a started one opens the panel itself.
        if (result.queued) peek.closeView();
        return;
      }
      peek.setStarting(false);
      if (result.reason === 'empty_session') {
        peek.closeView();
        setComposerNote(composerCopy.compact.emptySession);
        return;
      }
      if (instructions !== null) {
        const restoreText = `/compact ${instructions}`;
        session.updateDraft((current) =>
          current.text.trim() === '' ? { ...current, text: restoreText } : current,
        );
      }
      setComposerError(
        result.reason === 'instructions_unsupported'
          ? composerCopy.compact.instructionsUnsupported(harnessName)
          : result.reason === 'unsupported'
            ? composerCopy.compact.unsupported(harnessName)
            : result.diagnostic,
      );
    });
  };
  const deckStrip =
    chatSession !== null && dockTier > 0 ? (
      <div className="deck-strip-stack">
        {approvedPlan !== null ? (
          <PlanStrip
            key={approvedPlan.version}
            harnessName={harnessName}
            title={approvedPlan.title}
            modeLabel={buildModeOption(chatSession.capabilities, approvedPlan.buildMode).label}
            version={approvedPlan.version}
            session={chatSession}
            tiered={hasBottomStrip}
            onOpen={activity.openApprovedPlan}
          />
        ) : null}
        {shownChecklist !== null ? (
          <TodoStrip
            steps={shownChecklist.steps}
            busy={chatSession.busy}
            onDismiss={() => {
              setDismissedChecklistKey(shownChecklist.key);
              activity.focusComposer();
            }}
          />
        ) : null}
        {rewind.active ? (
          <RewindStrip
            harnessName={harnessName}
            supportsFiles={rewind.supportsFiles}
            turnIndex={rewind.targetIndex}
            totalTurns={rewind.totalTargets}
            preview={rewind.preview}
            pending={rewind.pending}
            error={rewind.error}
            onCancel={rewind.cancel}
            onRewindConversation={() => rewind.confirm(false)}
            onRewindWithCode={() => rewind.confirm(true)}
            onRetryPreview={rewind.retryPreview}
          />
        ) : null}
        {queuedPrompts.length > 0 ? (
          <QueueStrip
            items={queuedPrompts}
            paused={!chatSession.busy && chatSession.activeInteraction === null}
            onUpdate={session.updateQueuedPrompt}
            onDelete={session.deleteQueuedPrompt}
            onSendNext={session.sendNextQueuedPrompt}
          />
        ) : null}
      </div>
    ) : null;

  const rootData = {
    'data-verbosity': verbosity,
    'data-narrow': layout.narrow ? 'true' : 'false',
    'data-side-overlay': layout.sidebarOverlay ? 'true' : 'false',
    'data-state': attention === 'working' || attention === 'waiting' ? attention : 'idle',
  } as const;

  return (
    <PaneFrame
      sectionRef={shellRef}
      title={pane.title}
      tool={paneToolIconId(pane.session)}
      attention={attention}
      statusLabel={statusLabel}
      focused={focused}
      errored={shown === 'faulted'}
      locked={chrome.locked}
      onFocus={onFocus}
      withPaneMenu={withPaneMenu}
      rootClassName="gui-pane"
      rootData={rootData}
      cluster={
        <PaneActionCluster
          onSplitRight={chrome.onSplitRight}
          onSplitDown={chrome.onSplitDown}
          onDelete={() => chrome.onDelete('pane')}
          disabled={chrome.locked}
          deletePending={chrome.clusterDeletePending}
          leadingActions={leadingActions}
        />
      }
    >
      {withPaneMenu(
        <div
          ref={splitRef}
          className={`pane-split ${sidebar.resizing ? 'resizing' : ''}`}
          data-side={
            activity.activeTarget !== null && chatSession !== null && shown === null
              ? 'open'
              : 'closed'
          }
          onContextMenuCapture={onLinkContextMenuCapture}
        >
          <div
            className="chat-body"
            data-empty={isEmpty ? 'true' : 'false'}
            data-docking={emptyMotion.docking ? 'true' : undefined}
          >
            {shown === 'blank' ? null : shown !== null ? (
              <GuiPaneScreen
                key={shown}
                screen={shown}
                harnessName={harnessName}
                draft={session.draft}
                outbox={session.outbox}
                attempt={
                  session.lifecycle.phase === 'reconnecting' ? session.lifecycle.attempt : undefined
                }
                retryAt={
                  session.lifecycle.phase === 'reconnecting' ? session.lifecycle.retryAt : null
                }
                diagnostic={
                  session.lifecycle.phase === 'faulted'
                    ? { code: session.lifecycle.code, detail: session.lifecycle.diagnostic }
                    : null
                }
                error={screenError}
                pending={screenPending}
                disabled={chrome.locked || switchPending}
                onReconnect={reconnect}
                onSwitchToTerminal={switchToTerminal}
                onRetryNow={session.retryNow}
                onKeepAsDraft={session.keepAsDraft}
              />
            ) : chatSession !== null ? (
              <>
                <OverviewPopover
                  open={activity.overviewOpen}
                  spawns={chatSession.spawns}
                  activeId={activeSpawnId(activity.activeTarget)}
                  models={chatSession.capabilities.models}
                  artifacts={chatSession.openedArtifacts}
                  activeArtifactKey={activeArtifact}
                  swarm={chatSession.swarm}
                  swarmActive={activity.activeTarget?.kind === 'swarm'}
                  onOpenSwarm={() => activity.openSwarm(null)}
                  onToggle={activity.setOverviewOpen}
                  onOpenSpawn={activity.openSpawn}
                  onOpenArtifact={artifacts.open}
                />
                {emptyMotion.showEmptyStage ? (
                  <ChatEmptyStage
                    harnessName={harnessName}
                    tool={paneToolIconId(pane.session)}
                    seed={agentSession.id}
                    visible={isEmpty}
                  />
                ) : null}
                <div ref={scroll} className="chat-scroll" onScroll={onScroll}>
                  <div className="measure">
                    <TranscriptStream
                      state={session.chat}
                      items={transcript}
                      harnessName={harnessName}
                      outbox={session.outbox}
                      onKeepAsDraft={session.keepAsDraft}
                      canRewind={rewind.supported}
                      rewindTargetPromptId={rewind.targetPromptId}
                      rewindFirstRemovedPromptId={
                        rewind.preview.status === 'ready'
                          ? rewind.preview.firstRemovedPromptId
                          : null
                      }
                      onRewindSelect={rewind.openAt}
                      artifacts={transcriptArtifacts}
                      shownCompactionId={peek.shownResultId}
                      onRetryCompact={!compactionActive && !peek.starting ? compact : undefined}
                      renderSpawn={(spawnId) => (
                        <SpawnRow
                          spawn={chatSession.spawns.find((spawn) => spawn.id === spawnId)}
                          selected={activeSpawnId(activity.activeTarget) === spawnId}
                          models={chatSession.capabilities.models}
                          onOpen={activity.openSpawn}
                        />
                      )}
                      renderSwarm={() =>
                        chatSession.swarm === null ? null : (
                          <SwarmRow
                            swarm={chatSession.swarm}
                            selected={
                              activity.activeTarget?.kind === 'swarm' &&
                              activity.activeTarget.agentId === null
                            }
                            activeAgentId={
                              activity.activeTarget?.kind === 'swarm'
                                ? activity.activeTarget.agentId
                                : null
                            }
                            onOpen={() => activity.openSwarm(null)}
                            onOpenAgent={activity.openSwarm}
                          />
                        )
                      }
                    />
                    {session.lifecycle.phase === 'resetting' ? (
                      <div className="gutter note-row" role="status">
                        <span className="g-dot" />
                        <span className="note-text">
                          {session.lifecycle.intent === 'resume'
                            ? composerCopy.send.resuming
                            : composerCopy.send.resetting}
                        </span>
                      </div>
                    ) : null}
                    {session.controlError !== null ? (
                      <div className="gutter note-row" role="alert">
                        <span className="g-dot note-warn">!</span>
                        <span className="note-text note-warn">{session.controlError}</span>
                      </div>
                    ) : null}
                  </div>
                </div>
                <GlowingDeck
                  harnessName={harnessName}
                  skills={chatSession.capabilities.skills}
                  supportsSteer={chatSession.capabilities.supportsSteer}
                  supportsInterrupt={chatSession.capabilities.supportsInterrupt}
                  supportsImages={chatSession.capabilities.supportsImages}
                  planSupported={chatSession.capabilities.plan.supported}
                  resumeSupported={chatSession.capabilities.supportsResume === true}
                  compactSupported={chatSession.capabilities.compact?.supported === true}
                  compactSupportsInstructions={
                    chatSession.capabilities.compact?.supportsInstructions === true
                  }
                  composerError={composerError}
                  composerNote={composerNote}
                  onClearComposerError={() => {
                    setComposerError(null);
                    setComposerNote(null);
                  }}
                  onSwarmBoard={
                    agentSession.harness === 'antigravity'
                      ? () => {
                          if (chatSession.swarm !== null) activity.openSwarm(null);
                          else setComposerNote(composerCopy.swarmBoard.noSwarm);
                        }
                      : undefined
                  }
                  busy={chatSession.busy}
                  replacing={
                    session.lifecycle.phase === 'resetting' ? session.lifecycle.intent : undefined
                  }
                  waiting={chatSession.activeInteraction?.kind ?? null}
                  plan={chatSession.settings.pendingPlan ?? chatSession.settings.plan}
                  draft={session.draft}
                  onDraft={session.updateDraft}
                  onSend={session.send}
                  onInterrupt={session.interrupt}
                  onCycleEffort={canCycleEffort ? effortCycling.cycle : undefined}
                  onLocalCommand={(command, argument) => {
                    if (command === 'new' || command === 'clear') {
                      session.reset();
                    } else if (command === 'compact') {
                      peek.closeView();
                      // It is already running, so asking again only brings its panel back.
                      if (argument || !compactionActive) compact(argument ?? null);
                    } else if (command === 'model') {
                      if (!chrome.locked && !switchPending) {
                        setResumeOpen(false);
                        setOpenControlPopover('model');
                      }
                    } else if (command === 'delete') {
                      if (!chrome.locked) chrome.onDelete('pane');
                    } else if (command === 'plan') {
                      const settings = chatSession.settings;
                      session.updateSettings({ plan: !(settings.pendingPlan ?? settings.plan) });
                    } else if (command === 'resume') {
                      setOpenControlPopover(null);
                      setResumeOpen(true);
                    } else peek.toggle(command);
                  }}
                  popover={
                    resumeOpen ? (
                      <ResumeSessionPopover
                        harnessName={harnessName}
                        block={replacementBlock(chatSession)}
                        loadSessions={session.listResumableSessions}
                        onResume={(token) =>
                          session.resumeSession(token, interactionOrigin(agentSession))
                        }
                        onClose={() => {
                          setResumeOpen(false);
                          activity.focusComposer();
                        }}
                      />
                    ) : null
                  }
                  onAddFiles={session.addFiles}
                  onRemoveAttachment={session.removeAttachment}
                  sweep={sweep}
                  onSlashOpenChange={setSlashOpen}
                  peek={
                    <GuiPeek
                      peek={peek}
                      chat={session.chat}
                      harness={agentSession.harness}
                      harnessName={harnessName}
                      hasConversation={chatSession.history.length > 0}
                      escInterrupts={activity.escInterrupts}
                      onCompact={() => compact(null)}
                      onKeep={(snapshot) => {
                        session.keepSnapshot(snapshot);
                        peek.dismiss();
                      }}
                      onFocusComposer={activity.focusComposer}
                    />
                  }
                  shelf={
                    <InteractionShelf
                      interaction={chatSession.activeInteraction}
                      moreRequests={chatSession.waitingInteractions}
                      capabilities={chatSession.capabilities}
                      paneRef={shellRef}
                      focused={focused && !activity.reader.open}
                      answer={answer}
                      onOpenPlan={activity.openPlan}
                      onRequestChanges={activity.focusComposer}
                    />
                  }
                  liveStatus={
                    <LiveStatusBar
                      status={peekShowsCompaction && compactionActive ? null : liveTurnStatus}
                      dockTier={dockTier}
                      supportsInterrupt={chatSession.capabilities.supportsInterrupt}
                    />
                  }
                  strip={deckStrip}
                  controls={
                    <ComposerControls
                      harnessName={harnessName}
                      capabilities={chatSession.capabilities}
                      settings={chatSession.settings}
                      context={chatSession.context}
                      sessionCostUsd={chatSession.sessionCostUsd}
                      cacheHitRate={chatSession.cacheHitRate}
                      busy={chatSession.busy}
                      swarmWorking={swarmWorking}
                      disabled={chrome.locked || switchPending}
                      open={openControlPopover}
                      onOpenChange={setOpenControlPopover}
                      onPopoverDismissToComposer={activity.focusComposer}
                      onModel={(model) => {
                        effortCycling.reset();
                        void session.updateSettings({ model });
                      }}
                      onEffort={(effort) => {
                        effortCycling.reset();
                        void session.updateSettings({ effort });
                      }}
                      onOption={(key, id) => {
                        void session.updateSettings({ options: { [key]: id } });
                      }}
                    />
                  }
                />
                <PlanReader
                  open={activity.reader.open}
                  plan={activity.reader.plan}
                  startAt={activity.reader.at}
                  harnessName={harnessName}
                  focused={focused}
                  mode={activity.reader.mode}
                  onClose={activity.closePlan}
                />
              </>
            ) : null}
          </div>
          {chatSession !== null && shown === null ? (
            <RightSidebar
              worktreeId={surface.worktreeId}
              target={activity.activeTarget}
              chat={session.chat}
              session={chatSession}
              harnessName={harnessName}
              width={sidebarWidth}
              resize={sidebar.handlers}
              onClose={activity.closeSidebar}
              messageSpawn={session.messageSpawn}
              stopSpawn={session.stopSpawn}
              onOpenSwarmAgent={activity.openSwarm}
              stopSwarm={session.stopSwarm}
              readAgentTranscript={session.readAgentTranscript}
              readArtifact={artifacts.read}
            />
          ) : null}
        </div>,
      )}
      <MarkdownLinkMenu
        ref={linkMenuRef}
        worktreeId={surface.worktreeId}
        byReply={artifacts.byReply}
      />
    </PaneFrame>
  );
}
