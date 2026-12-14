// Throwaway GUI chat pane for /__mock/chat (Issue #108), wrapped in the real PaneFrame so the header,
// focus border and tool tile are the app's own. Inside: the Editorial Terminal stream, the Glowing Deck,
// the top-right Overview, and the Right Sidebar (inline and resizable when wide, scrim sheet when the
// pane is 540px or narrower, measured rather than toggled).
import { Mic, SquareTerminal } from 'lucide-react';
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { PaneFrame } from '../../routes/workspace/PaneFrame.js';
import { OverviewCard, OverviewTrigger, SidebarContent } from './Activity.js';
import { Composer, type SendRequest } from './Composer.js';
import { replyBlocks, SPAWN_ITEMS, type SpawnMessage, toolSteps } from './fixtures.js';
import { InteractionShelf, type PlanDecision } from './InteractionShelf.js';
import {
  type Draft,
  type OutboxItem,
  type PaneScreen,
  PaneStateScreen,
  RestartMarker,
} from './lifecycle.js';
import { MockPaneActionCluster } from './MockPaneActionCluster.js';
import { type HarnessModes, LIFECYCLE_STATUS, type Lifecycle, useApprovalModes } from './modes.js';
import { PlanReader, PlanStrip } from './PlanReader.js';
import type { useChatScenario } from './scenario.js';
import {
  Reply,
  SpawnRows,
  ThinkingLine,
  ToolRun,
  TranscriptExtras,
  UserBand,
} from './Transcript.js';

type Scenario = ReturnType<typeof useChatScenario>;
type PaneOutbox = OutboxItem & { readonly tag: 'steered' | 'queued' | null };

export function ChatPane({
  scenario,
  sidebarRequest,
  harness,
  bypassRefused,
  planRequest,
  lifecycle,
  onLifecycle,
  supportsSteer,
  pasteRequest,
  voiceFailRequest,
  dropRequest,
}: {
  readonly scenario: Scenario;
  readonly harness: HarnessModes;
  readonly bypassRefused: boolean;
  /** Bumped by the page's "Plan approval" control. */
  readonly planRequest: number;
  readonly lifecycle: Lifecycle;
  readonly onLifecycle: (lifecycle: Lifecycle) => void;
  readonly supportsSteer: boolean;
  readonly pasteRequest: { readonly large: boolean; readonly nonce: number } | null;
  readonly voiceFailRequest: number;
  /** Bumped by the page's "Drop mid-send": a message goes out and the connection drops before it lands. */
  readonly dropRequest: number;
  /** Bumped by the page's "Workflow" control to open the workflow item, as the spec's toolbar does. */
  readonly sidebarRequest: { readonly id: string; readonly nonce: number } | null;
}) {
  const { state, dispatch, resolveWait, clear } = scenario;
  const modes = useApprovalModes({
    harness,
    attention: state.attention,
    bypassRefused,
    onNotice: (notice) => dispatch({ type: 'appendNote', tone: notice.tone, text: notice.text }),
  });
  const { enterPlan } = modes;
  const [voiceFailed, setVoiceFailed] = useState(false);
  useEffect(() => {
    if (voiceFailRequest > 0) setVoiceFailed(true);
  }, [voiceFailRequest]);
  // The restart marker stays once shown: it is part of this conversation's history.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (lifecycle !== 'opening' && lifecycle !== 'restored') return;
    const timer = window.setTimeout(() => {
      if (lifecycle === 'restored') setRestored(true);
      onLifecycle('live');
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [lifecycle, onLifecycle]);
  const recover = useCallback(() => onLifecycle('live'), [onLifecycle]);

  // The draft lives here, not in the composer, so a pane screen can hide the chat without losing it.
  const [draft, setDraft] = useState<Draft>({ text: '', skills: [], images: [] });
  const [draftEpoch, setDraftEpoch] = useState(0);
  // A send is ours until the runtime answers `{ acceptedAt }`; if the connection goes first it stays
  // unsent and goes again, with the same id, once the pane is live.
  const [outbox, setOutbox] = useState<readonly PaneOutbox[]>([]);
  const live = lifecycle === 'live' && !voiceFailed;
  useEffect(() => {
    if (!live) {
      setOutbox((items) =>
        items.some((item) => item.status === 'sending')
          ? items.map((item) => ({ ...item, status: 'unsent' }))
          : items,
      );
      return;
    }
    if (outbox.length === 0) return;
    if (outbox.some((item) => item.status === 'unsent'))
      setOutbox((items) => items.map((item) => ({ ...item, status: 'sending' })));
    const timer = window.setTimeout(() => {
      for (const item of outbox)
        dispatch({
          type: 'appendBand',
          tag: item.tag,
          skills: item.skills,
          text: item.text,
          images: item.images.map((image) => image.url),
        });
      setOutbox([]);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [live, outbox, dispatch]);
  useEffect(() => {
    if (dropRequest === 0) return;
    setOutbox((items) => [
      ...items,
      {
        id: `msg-${dropRequest}`,
        text: 'Also check whether the Codex worker survives the same swap.',
        skills: [],
        images: [],
        status: 'sending',
        tag: null,
      },
    ]);
    const timer = window.setTimeout(() => onLifecycle('reconnecting'), 120);
    return () => window.clearTimeout(timer);
  }, [dropRequest, onLifecycle]);
  const keepAsDraft = (id: string) => {
    const item = outbox.find((candidate) => candidate.id === id);
    if (!item) return;
    setOutbox((items) => items.filter((candidate) => candidate.id !== id));
    setDraft((current) => ({
      text: [item.text, current.text].filter(Boolean).join('\n'),
      skills: [...new Set([...item.skills, ...current.skills])],
      images: [...item.images, ...current.images],
    }));
    setDraftEpoch((epoch) => epoch + 1);
  };
  const screen: PaneScreen | null = voiceFailed
    ? 'voice'
    : lifecycle === 'opening'
      ? 'opening'
      : lifecycle === 'restored'
        ? 'relaunching'
        : lifecycle === 'faulted'
          ? 'faulted'
          : lifecycle === 'reconnecting'
            ? 'reconnecting'
            : null;
  useEffect(() => {
    if (planRequest === 0) return;
    clear();
    enterPlan();
    dispatch({ type: 'openPlan' });
  }, [planRequest, clear, dispatch, enterPlan]);

  // Build in the mode that was active before Plan, or hand edits over; Keep planning sends it back.
  const effectiveMode = harness.modes.find((mode) => mode.id === modes.state.effective);
  const planChoices = [
    ...(effectiveMode ? [effectiveMode] : []),
    ...harness.modes.filter(
      (mode) =>
        mode.id === 'auto-edit' && mode.id !== effectiveMode?.id && !modes.state.refused[mode.id],
    ),
  ];
  const [planReader, setPlanReader] = useState<{ readonly at: string | null } | null>(null);
  // Each plan the agent proposes in this session is a new version; the approved one stays docked.
  const [planVersion, setPlanVersion] = useState(0);
  const [approvedPlan, setApprovedPlan] = useState<{
    readonly modeLabel: string;
    readonly version: number;
  } | null>(null);
  useEffect(() => {
    if (planRequest > 0) setPlanVersion((version) => version + 1);
  }, [planRequest]);
  const onPlanDecision = (decision: PlanDecision) => {
    setPlanReader(null);
    if ('keep' in decision) {
      if (decision.keep)
        dispatch({ type: 'appendBand', tag: null, skills: [], text: decision.keep });
      resolveWait(`Sent back for revision · ${harness.name} is revising the plan`);
      return;
    }
    modes.approvePlan(decision.build.id);
    setApprovedPlan({ modeLabel: decision.build.label, version: planVersion });
    resolveWait(`Plan approved · building in ${decision.build.label}`);
  };
  const sectionRef = useRef<HTMLElement>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(true);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sideWidth, setSideWidth] = useState(440);
  const [resizing, setResizing] = useState(false);
  const [replies, setReplies] = useState<Readonly<Record<string, readonly SpawnMessage[]>>>({});
  const [toast, setToast] = useState<{ readonly text: string; readonly nonce: number } | null>(
    null,
  );
  const [fluidcast, setFluidcast] = useState(false);

  const spawned = SPAWN_ITEMS.slice(0, state.spawnCount);
  const activeItem = SPAWN_ITEMS.find((item) => item.id === activeId) ?? null;

  useLayoutEffect(() => {
    const element = splitRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width <= 540);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (narrow) setOverviewOpen(false);
  }, [narrow]);

  const openItem = useCallback(
    (id: string) => {
      setActiveId(id);
      if (narrow) setOverviewOpen(false);
    },
    [narrow],
  );

  useEffect(() => {
    if (sidebarRequest) openItem(sidebarRequest.id);
  }, [sidebarRequest, openItem]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setPlanReader(null);
      setOverviewOpen(false);
      setActiveId(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [
    state.toolRun?.revealed,
    state.reply?.revealed,
    state.extras.length,
    state.spawnCount,
    restored,
    lifecycle,
  ]);

  useEffect(() => {
    if (!resizing) return;
    const onMove = (event: PointerEvent) => {
      const rect = splitRef.current?.getBoundingClientRect();
      if (rect) setSideWidth(Math.max(300, Math.min(640, rect.right - event.clientX)));
    };
    const onUp = () => setResizing(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [resizing]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const showToast = (text: string) => setToast({ text, nonce: Date.now() });

  const onSend = (request: SendRequest) => {
    if (request.delivery === 'skip' && state.wait?.kind === 'plan') {
      onPlanDecision({ keep: request.text });
      return;
    }
    if (request.delivery === 'skip') {
      clear();
      dispatch({ type: 'skipWait' });
    }
    setOutbox((items) => [
      ...items,
      {
        id: `msg-${Date.now()}`,
        text: request.text,
        skills: request.skills,
        images: request.images,
        status: 'sending',
        tag:
          request.delivery === 'steer' || request.delivery === 'skip'
            ? 'steered'
            : request.delivery === 'queue'
              ? 'queued'
              : null,
      },
    ]);
  };

  const steps = state.toolRun
    ? toolSteps(state.toolRun.withError).slice(0, state.toolRun.revealed)
    : [];

  return (
    <PaneFrame
      sectionRef={sectionRef}
      title={harness.title}
      tool={harness.id}
      attention={
        screen === 'voice' || screen === 'faulted'
          ? 'error'
          : screen === 'opening' || screen === 'relaunching'
            ? 'working'
            : screen === 'reconnecting'
              ? 'waiting'
              : state.attention
      }
      statusLabel={
        screen === 'voice'
          ? `Voice failed · ${harness.name} still running`
          : screen === null
            ? state.statusLabel
            : LIFECYCLE_STATUS[screen]
      }
      errored={screen === 'voice' || screen === 'faulted'}
      focused
      locked={false}
      onFocus={() => undefined}
      withPaneMenu={(node) => node}
      cluster={null}
    >
      <div
        ref={splitRef}
        className={`pane-split ${resizing ? 'resizing' : ''}`}
        data-side={activeItem ? 'open' : 'closed'}
        data-narrow={narrow}
      >
        <div className="chat-body">
          {screen ? null : (
            <>
              <OverviewTrigger
                open={overviewOpen}
                items={spawned}
                onToggle={() => setOverviewOpen((open) => !open)}
              />
              <OverviewCard
                open={overviewOpen}
                items={spawned}
                activeId={activeId}
                onOpenItem={openItem}
                onClose={() => setOverviewOpen(false)}
              />
            </>
          )}

          {screen ? (
            <PaneStateScreen
              key={screen}
              screen={screen}
              harnessName={harness.name}
              draft={draft}
              outbox={outbox}
              onReconnect={() => onLifecycle('opening')}
              onRecovered={recover}
              onTerminal={() => showToast('Switched pane to TUI · resumed the same conversation')}
              onRetryVoice={() => {
                setVoiceFailed(false);
                setFluidcast(true);
                showToast('Fluidcast voice attached · same SDK worker (zero restart)');
              }}
              onBackToChat={() => setVoiceFailed(false)}
              onKeepAsDraft={keepAsDraft}
            />
          ) : null}
          <div ref={scrollRef} className="chat-scroll" hidden={screen !== null}>
            <div className="measure">
              <UserBand skills={['/brainstorming', '/design-system']}>
                Audit how controller handoff works in agent sessions and why switching to Fluidcast
                currently restarts the process.
              </UserBand>
              {state.toolRun ? (
                <ToolRun
                  steps={steps}
                  settled={state.toolRun.settled}
                  withError={state.toolRun.withError}
                />
              ) : null}
              <SpawnRows items={spawned} activeId={activeId} onOpen={openItem} />
              <ThinkingLine since={state.thinkingSince} />
              {state.reply ? (
                <Reply
                  blocks={replyBlocks(state.reply.withError)}
                  revealed={state.reply.revealed}
                  done={state.reply.done}
                />
              ) : null}
              {restored ? <RestartMarker harnessName={harness.name} /> : null}
              <TranscriptExtras extras={state.extras} />
              {outbox.map((item) => (
                <div key={item.id} className="band-pending">
                  <UserBand
                    tag={item.tag}
                    skills={item.skills}
                    images={item.images.map((image) => image.url)}
                  >
                    {item.text}
                  </UserBand>
                  <span className="band-sending">sending…</span>
                </div>
              ))}
            </div>
          </div>

          {screen === null ? (
            <Composer
              key={draftEpoch}
              initialDraft={draft}
              onDraftChange={setDraft}
              supportsSteer={supportsSteer}
              pasteRequest={pasteRequest}
              attention={state.attention}
              wait={state.wait}
              sweep={state.sweep}
              shelf={
                <InteractionShelf
                  wait={state.wait}
                  onUpdate={(wait) => dispatch({ type: 'updateWait', wait })}
                  onResolve={resolveWait}
                  planChoices={planChoices}
                  onPlanDecision={onPlanDecision}
                  onOpenPlan={(at) => setPlanReader({ at })}
                />
              }
              onSend={onSend}
              strip={
                approvedPlan && state.wait?.kind !== 'plan' ? (
                  <PlanStrip
                    harnessName={harness.name}
                    modeLabel={approvedPlan.modeLabel}
                    version={approvedPlan.version}
                    working={state.attention === 'working'}
                    onOpen={() => setPlanReader({ at: null })}
                  />
                ) : null
              }
              onCommand={(command) =>
                command === '/plan'
                  ? modes.setPlan(!(modes.state.planPending ?? modes.state.plan))
                  : dispatch({ type: 'appendCommand', command })
              }
              harness={harness}
              modes={modes}
            />
          ) : null}

          <PlanReader
            approved={state.wait?.kind === 'plan' ? null : approvedPlan}
            open={planReader !== null && (state.wait?.kind === 'plan' || approvedPlan !== null)}
            startAt={planReader?.at ?? null}
            harnessName={harness.name}
            choices={planChoices}
            onDecision={onPlanDecision}
            onClose={() => setPlanReader(null)}
          />

          <div key={toast?.nonce} className={`pa-toast ${toast ? 'show' : ''}`}>
            {toast?.text}
          </div>
          {screen ? null : (
            <MockPaneActionCluster
              leadingActions={[
                {
                  label: 'Switch to terminal (saves default)',
                  icon: <SquareTerminal size={13} />,
                  pressed: false,
                  onClick: () => showToast('Switched pane to TUI · saved in config.yaml'),
                },
                {
                  label: fluidcast ? 'Back to Chat UI' : 'Switch to Fluidcast',
                  icon: <Mic size={13} />,
                  pressed: fluidcast,
                  onClick: () => {
                    showToast(
                      fluidcast
                        ? 'Returned to Chat UI controller'
                        : 'Fluidcast voice attached · same SDK worker (zero restart)',
                    );
                    setFluidcast((value) => !value);
                  },
                },
              ]}
            />
          )}
        </div>

        <div className="side-scrim" onClick={() => setActiveId(null)} />
        <div
          className="split-resizer"
          title="Drag to resize"
          onPointerDown={() => setResizing(true)}
        />
        <aside
          className="side-panel"
          aria-label="Activity sidebar"
          style={{ '--side-w': `${sideWidth}px` } as CSSProperties}
        >
          <SidebarContent
            harnessId={harness.id}
            key={activeId ?? 'none'}
            item={activeItem}
            extraMessages={activeId ? (replies[activeId] ?? []) : []}
            onReply={(text) =>
              activeId &&
              setReplies((current) => ({
                ...current,
                [activeId]: [...(current[activeId] ?? []), { who: 'user', text }],
              }))
            }
            onClose={() => setActiveId(null)}
          />
        </aside>
      </div>
    </PaneFrame>
  );
}
