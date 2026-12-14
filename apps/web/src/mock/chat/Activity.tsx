// Throwaway Overview card, Right Sidebar and Dynamic Workflow Visualizer for /__mock/chat (Issue #108).
// The Overview is the switcher (no tab rail in the sidebar); the sidebar renders by spawn kind.
import { Eraser, FileText, Layers, Square, SquareTerminal, User, Workflow } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import {
  SPAWN_GROUPS,
  type SpawnGroup,
  type SpawnItem,
  type SpawnKind,
  type SpawnMessage,
  WORKFLOW_PHASES,
  type WorkflowAgent,
} from './fixtures.js';
import type { HarnessId } from './modes.js';
import { UserBand } from './Transcript.js';

const KIND_ICON: Record<SpawnKind, ReactNode> = {
  agent: <User size={13} strokeWidth={2} />,
  wf: <Workflow size={13} strokeWidth={2} />,
  shell: <SquareTerminal size={13} strokeWidth={2} />,
  file: <FileText size={13} strokeWidth={2} />,
};

export function OverviewTrigger({
  open,
  items,
  onToggle,
}: {
  readonly open: boolean;
  readonly items: readonly SpawnItem[];
  readonly onToggle: () => void;
}) {
  const active = items.filter((item) => item.running).length;
  const title = items.length
    ? active
      ? `Open Overview (${active} active · ${items.length} total)`
      : `Open Overview (${items.length} items)`
    : 'Open Overview';
  return (
    <button
      type="button"
      className={`ov-trigger ${open ? 'hidden' : ''}`}
      aria-expanded={open}
      title={title}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <Layers size={15} strokeWidth={1.8} />
      <span className={`ov-dot ${active ? '' : 'done'}`} />
    </button>
  );
}

export function OverviewCard({
  open,
  items,
  activeId,
  onOpenItem,
  onClose,
}: {
  readonly open: boolean;
  readonly items: readonly SpawnItem[];
  readonly activeId: string | null;
  readonly onOpenItem: (id: string) => void;
  readonly onClose: () => void;
}) {
  const [openGroups, setOpenGroups] = useState<ReadonlySet<SpawnGroup>>(new Set(['Sub-agents']));
  if (!open) return null;
  const toggleGroup = (group: SpawnGroup) =>
    setOpenGroups((current) => {
      const next = new Set(current);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  const groups = SPAWN_GROUPS.map(
    (group) => [group, items.filter((item) => item.group === group)] as const,
  ).filter(([, list]) => list.length > 0);
  return (
    <div className="ov-pop open" role="region" aria-label="Pane activity overview">
      <div className="ov-head">
        <span>Overview</span>
        <button type="button" className="ov-head-close" title="Hide overview" onClick={onClose}>
          ×
        </button>
      </div>
      {groups.length === 0 ? (
        <div
          style={{
            padding: 8,
            fontFamily: 'var(--font-mono)',
            fontSize: 11,
            color: 'var(--color-fg-subtle)',
          }}
        >
          No background activity yet…
        </div>
      ) : (
        groups.map(([group, list]) => (
          <div key={group} className="ov-group" data-open={openGroups.has(group)}>
            <button type="button" className="ov-sec" onClick={() => toggleGroup(group)}>
              <span className="ov-sec-title">{group}</span>
              <span className="ov-sec-count">{list.length}</span>
              <span className="ov-sec-caret">▸</span>
            </button>
            <div className="ov-group-wrap">
              <div className="ov-group-inner">
                {list.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`ov-row ${activeId === item.id ? 'active' : ''}`}
                    onClick={() => onOpenItem(item.id)}
                  >
                    <span className="ov-row-ic">{KIND_ICON[item.kind]}</span>
                    <span className="ov-row-meta">
                      <span className="ov-row-title">{item.title}</span>
                      <span className="ov-row-sub">{item.status}</span>
                    </span>
                    <span className={`ov-state-dot ${item.running ? 'run' : ''}`} />
                  </button>
                ))}
              </div>
            </div>
          </div>
        ))
      )}
    </div>
  );
}

export function SidebarContent({
  item,
  extraMessages,
  onReply,
  onClose,
  harnessId,
}: {
  readonly harnessId: HarnessId;
  readonly item: SpawnItem | null;
  readonly extraMessages: readonly SpawnMessage[];
  readonly onReply: (text: string) => void;
  readonly onClose: () => void;
}) {
  const [draft, setDraft] = useState('');
  const send = () => {
    const text = draft.trim();
    if (!text) return;
    onReply(text);
    setDraft('');
  };
  return (
    <div className="side-main">
      <div className="side-head">
        <span className="side-head-title">{item?.title ?? ''}</span>
        <span className="side-head-sub">
          {item ? `${item.kindLabel.toLowerCase()} · ${item.running ? 'live' : 'ready'}` : ''}
        </span>
        <button type="button" className="side-close" title="Close (Esc)" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="side-body">
        {item ? (
          <SidebarBody
            key={item.id}
            item={item}
            extraMessages={extraMessages}
            harnessId={harnessId}
          />
        ) : null}
      </div>
      {item?.canReply ? (
        <div className="side-foot">
          <input
            type="text"
            className="side-input"
            placeholder="Message sub-agent…"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') send();
            }}
          />
          <button type="button" className="send-pill" onClick={send}>
            Send ↵
          </button>
        </div>
      ) : null}
    </div>
  );
}

function SidebarBody({
  item,
  extraMessages,
  harnessId,
}: {
  readonly harnessId: HarnessId;
  readonly item: SpawnItem;
  readonly extraMessages: readonly SpawnMessage[];
}) {
  switch (item.kind) {
    case 'agent':
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {[...(item.messages ?? []), ...extraMessages].map((message, index) =>
            message.who === 'user' ? (
              <div key={index} className="side-band">
                <UserBand skills={[]}>{message.text}</UserBand>
              </div>
            ) : (
              <div key={index} className="gutter">
                <span className={`g-dot ${item.running ? 'run' : 'ok'}`}>⏺</span>
                <div className="md" style={{ fontSize: 13.5 }}>
                  {message.text}
                </div>
              </div>
            ),
          )}
          {item.liveNote ? (
            <div className="think-row">
              <span className="g-dot run">⏺</span>
              <span className="think-text">
                <span className="shimmer">{item.liveNote}</span>
              </span>
            </div>
          ) : null}
        </div>
      );
    case 'wf':
      return harnessId === 'antigravity' ? <AntigravityWorkflow /> : <WorkflowVisualizer />;
    case 'shell':
      return <ShellView log={item.log ?? ''} harnessId={harnessId} />;
    case 'file':
      return (
        <div className="md" style={{ fontSize: 14 }}>
          <h3 style={{ marginTop: 0 }}>Controller Handoff Plan</h3>
          <p>
            Keep <code>sdk</code> worker processes alive across <code>chat ↔ fluidcast</code> swaps
            while routing <code>chat ↔ terminal</code> through immediate native resume.
          </p>
          <ul>
            <li>
              Persist per-harness interface choice in <code>config.yaml</code>.
            </li>
            <li>
              Expose live toggle inside <code>PaneActionCluster</code>.
            </li>
            <li>
              Intercept sub-agent, workflow, and background shell spawns into the overview and right
              sidebar.
            </li>
          </ul>
        </div>
      );
  }
}

type WorkflowView = 'ledger' | 'timeline' | 'script';

function findAgent(agentId: string) {
  for (const phase of WORKFLOW_PHASES) {
    const agent = phase.agents.find((candidate) => candidate.id === agentId);
    if (agent) return { phase, agent };
  }
  return null;
}

function stateColor(agent: WorkflowAgent): string {
  return agent.state === 'run'
    ? 'var(--color-working)'
    : agent.state === 'done'
      ? 'var(--color-green)'
      : 'var(--color-fg-subtle)';
}

export function WorkflowVisualizer() {
  const [view, setView] = useState<WorkflowView>('ledger');
  const [drill, setDrill] = useState<string | null>(null);
  const [openPhases, setOpenPhases] = useState<ReadonlySet<string>>(new Set(['p2']));

  const hit = drill ? findAgent(drill) : null;
  if (hit) {
    const { phase, agent } = hit;
    return (
      <>
        <button type="button" className="wf-back" onClick={() => setDrill(null)}>
          ← Back to Handoff Verification
        </button>
        <div
          style={{
            display: 'flex',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            gap: 8,
            paddingBottom: 8,
            borderBottom: '1px solid color-mix(in srgb, var(--color-line) 14%, transparent)',
          }}
        >
          <strong style={{ fontFamily: 'var(--font-display)', fontSize: 14 }}>{agent.title}</strong>
          <span
            style={{ fontFamily: 'var(--font-mono)', fontSize: 10.5, color: stateColor(agent) }}
          >
            {phase.name} · {agent.dur}
          </span>
        </div>
        <div className="gutter">
          <span
            className={`g-dot ${agent.state === 'run' ? 'run' : agent.state === 'done' ? 'ok' : ''}`}
          >
            {agent.state === 'done' ? '✓' : '⏺'}
          </span>
          <div className="md" style={{ fontSize: 13.5 }}>
            {agent.transcript}
          </div>
        </div>
        {agent.state === 'run' ? (
          <div className="think-row">
            <span className="g-dot run">⏺</span>
            <span className="think-text">
              <span className="shimmer">{agent.action}</span>
            </span>
          </div>
        ) : null}
      </>
    );
  }

  const togglePhase = (id: string) =>
    setOpenPhases((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
      <div className="wf-top">
        <div className="wf-bar-row">
          <div className="wf-meta">
            <span className="ov-state-dot run" />
            <strong>18.4s</strong>
            <span>· 6 agents</span>
          </div>
          <div className="wf-seg-tabs" role="tablist">
            {(['ledger', 'timeline', 'script'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                className="wf-seg-btn"
                aria-pressed={view === tab}
                onClick={() => setView(tab)}
              >
                {tab[0]?.toUpperCase()}
                {tab.slice(1)}
              </button>
            ))}
          </div>
        </div>
        <div className="wf-strip">
          {WORKFLOW_PHASES.map((phase, index) => (
            <div key={phase.id} className="wf-seg">
              <div className="wf-seg-bar">
                <i
                  className={phase.state === 'run' ? 'run' : ''}
                  style={{ width: `${phase.pct}%` }}
                />
              </div>
              <div className="wf-seg-lbl">
                <span>P{index + 1}</span>
                <span>{phase.state === 'done' ? '✓' : phase.state === 'run' ? '2/4' : '○'}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {view === 'ledger'
        ? WORKFLOW_PHASES.map((phase) => (
            <div
              key={phase.id}
              className={`wf-phase ${phase.state}`}
              data-open={openPhases.has(phase.id)}
            >
              <button type="button" className="wf-phase-head" onClick={() => togglePhase(phase.id)}>
                <span className="wf-phase-caret">▸</span>
                {phase.state === 'done' ? (
                  <span style={{ color: 'var(--color-green)' }}>✓</span>
                ) : phase.state === 'run' ? (
                  <span style={{ color: 'var(--color-working)' }}>⏺</span>
                ) : (
                  <span style={{ opacity: 0.5 }}>○</span>
                )}
                <span className="wf-phase-name">{phase.name}</span>
                <span className="wf-phase-badge">{phase.shape}</span>
                <span style={{ marginLeft: 'auto' }}>{phase.dur}</span>
              </button>
              <div className="wf-phase-wrap">
                <div className="wf-phase-inner">
                  <div className="wf-agent-list">
                    {phase.agents.map((agent) => (
                      <button
                        key={agent.id}
                        type="button"
                        className="wf-agent-row"
                        onClick={() => setDrill(agent.id)}
                      >
                        <span
                          className={`ov-state-dot ${agent.state === 'run' ? 'run' : ''}`}
                          style={
                            agent.state === 'queued'
                              ? { background: 'var(--color-line)', opacity: 0.5 }
                              : undefined
                          }
                        />
                        <span className="wf-agent-meta">
                          <span className="wf-agent-title">{agent.title}</span>
                          <span
                            className={`wf-agent-act ${agent.state === 'run' ? 'shimmer' : ''}`}
                          >
                            {agent.action}
                          </span>
                        </span>
                        <span className="wf-agent-dur">{agent.dur}</span>
                        <span style={{ opacity: 0.45, fontSize: 11 }}>›</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          ))
        : null}

      {view === 'timeline' ? (
        <>
          <div className="wf-tl">
            {WORKFLOW_PHASES.flatMap((phase) => phase.agents).map((agent) => (
              <div
                key={agent.id}
                className="wf-tl-row"
                title={`Click to inspect ${agent.title}`}
                role="button"
                tabIndex={0}
                onClick={() => setDrill(agent.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') setDrill(agent.id);
                }}
              >
                <div className="wf-tl-lbl">
                  <strong>{agent.title}</strong>
                  <span>{agent.dur}</span>
                </div>
                <div className="wf-tl-track">
                  <div
                    className={`wf-tl-bar ${agent.state}`}
                    style={{ left: `${agent.startPct}%`, width: `${agent.widthPct}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
          <div
            style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10.5,
              color: 'var(--color-fg-subtle)',
            }}
          >
            Longest pole in Phase 2:{' '}
            <strong style={{ color: 'var(--color-working)', fontWeight: 500 }}>
              Sub-agent Events (15.2s)
            </strong>{' '}
            · click any bar to inspect
          </div>
        </>
      ) : null}

      {view === 'script' ? <WorkflowScript /> : null}
    </>
  );
}

function WorkflowScript() {
  const k = (text: string) => <span className="tok-k">{text}</span>;
  const f = (text: string) => <span className="tok-f">{text}</span>;
  const s = (text: string) => <span className="tok-s">{text}</span>;
  const lines: ReactNode[] = [
    <>
      {k('with')} {f('phase')}({s('"Phase 1 · Context"')}):
    </>,
    <>
      {'    '}adr = {f('agent')}({s('"Inspect ADR 0007"')})
    </>,
    '',
    <>
      {k('with')} {f('phase')}({s('"Phase 2 · Parallel Audit"')}):
    </>,
    <>
      {'    '}audits = {f('parallel')}([
    </>,
    ...['Driver Handoff', 'Config Persistence', 'Sub-agent Events', 'Quota Probes'].map((name) => (
      <>
        {'        '}
        {f('agent')}({s(`"${name}"`)}, ctx=adr),
      </>
    )),
    '    ])',
    '',
    <>
      {k('with')} {f('phase')}({s('"Phase 3 · Synthesize"')}):
    </>,
    <>
      {'    '}
      {f('agent')}({s('"Compile Verification Report"')}, ctx=audits)
    </>,
  ];
  return (
    <pre className="wf-script">
      {lines.map((line, index) => (
        <span key={index} className="wf-code-line">
          {line}
        </span>
      ))}
    </pre>
  );
}

const SHELL_TICKS = [
  '[17:05:20] File change detected. Starting incremental compilation...',
  '[17:05:21] Found 0 errors. Watching for file changes.',
];

/**
 * A background shell: the streamed log, Stop when the harness can stop it (Claude's `stopTask`; Codex and
 * agy can't), and a local Clear that only moves this view's start offset; the runtime keeps every line.
 */
function ShellView({ log, harnessId }: { readonly log: string; readonly harnessId: HarnessId }) {
  const canStop = harnessId === 'claude';
  const [lines, setLines] = useState<readonly string[]>(() => log.split('\n'));
  const [offset, setOffset] = useState(0);
  const [status, setStatus] = useState<'running' | 'stopping' | 'stopped'>('running');
  const [started] = useState(() => Date.now() - 192_000);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (status !== 'running') return;
    let tick = 0;
    const timer = window.setInterval(() => {
      setLines((current) => [...current, SHELL_TICKS[tick % SHELL_TICKS.length] ?? '']);
      tick += 1;
      setNow(Date.now());
    }, 2600);
    return () => window.clearInterval(timer);
  }, [status]);
  useEffect(() => {
    if (status !== 'stopping') return;
    const timer = window.setTimeout(() => {
      setLines((current) => [...current, '', '^C', 'Process exited with signal SIGTERM (143)']);
      setStatus('stopped');
    }, 700);
    return () => window.clearTimeout(timer);
  }, [status]);

  const seconds = Math.round((now - started) / 1000);
  const elapsed = `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  const shown = lines.slice(offset);
  return (
    <div className="shell-view">
      <div className="shell-bar">
        <span className={`ov-state-dot ${status === 'stopped' ? '' : 'run'}`} />
        <span className="shell-status">
          {status === 'running'
            ? `running · ${elapsed}`
            : status === 'stopping'
              ? 'stopping…'
              : 'stopped · exit 143'}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          className="shell-btn"
          disabled={shown.length === 0}
          title="Clear this view; the full log stays in the session"
          onClick={() => setOffset(lines.length)}
        >
          <Eraser size={11} /> Clear
        </button>
        {canStop ? (
          <button
            type="button"
            className="shell-btn danger"
            disabled={status !== 'running'}
            onClick={() => setStatus('stopping')}
          >
            <Square size={10} /> Stop
          </button>
        ) : (
          <span
            className="shell-nostop"
            title={`${harnessId === 'codex' ? 'Codex' : 'Antigravity'} can't stop background commands from outside`}
          >
            no stop
          </span>
        )}
      </div>
      {offset > 0 ? (
        <button type="button" className="shell-cleared" onClick={() => setOffset(0)}>
          {offset} earlier lines hidden · show
        </button>
      ) : null}
      <pre className="shell-log">{shown.join('\n')}</pre>
    </div>
  );
}

/** agy's `run_workflow` carries a Python script and no progress feed, so its view is the Script alone. */
function AntigravityWorkflow() {
  const k = (text: string) => <span className="tok-k">{text}</span>;
  const f = (text: string) => <span className="tok-f">{text}</span>;
  const s = (text: string) => <span className="tok-s">{text}</span>;
  const c = (text: string) => <span className="tok-c">{text}</span>;
  const lines: ReactNode[] = [
    c('# run_workflow · handoff verification'),
    <>
      {k('from')} antigravity.workflow {k('import')} agent, parallel
    </>,
    '',
    <>
      adr = {f('agent')}({s('"Inspect ADR 0007"')})
    </>,
    <>audits = {f('parallel')}([</>,
    ...['Driver Handoff', 'Config Persistence', 'Sub-agent Events', 'Quota Probes'].map((name) => (
      <>
        {'    '}
        {f('agent')}({s(`"${name}"`)}, context=adr),
      </>
    )),
    '])',
    <>
      report = {f('agent')}({s('"Compile Verification Report"')}, context=audits)
    </>,
  ];
  return (
    <>
      <div className="wf-top">
        <div className="wf-bar-row">
          <div className="wf-meta">
            <span className="ov-state-dot run" />
            <strong>running</strong>
            <span>· python · 14 lines</span>
          </div>
        </div>
        <div className="wf-agy-note">
          Antigravity reports the script, not per-agent progress, so there&apos;s no ledger or
          timeline.
        </div>
      </div>
      <pre className="wf-script">
        {lines.map((line, index) => (
          <span key={index} className="wf-code-line">
            {line}
          </span>
        ))}
      </pre>
    </>
  );
}
