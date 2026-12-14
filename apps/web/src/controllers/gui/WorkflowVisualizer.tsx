import { useEffect, useMemo, useState, type ReactNode } from 'react';

import type { LiveSdkEntryWire, SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import {
  agentDurationMs,
  spawnRunView,
  timelineBars,
  workflowPhases,
  workflowTracksAgents,
  type WorkflowAgent,
  type WorkflowPhaseView,
} from '../../lib/chat/activity.js';
import { highlightCode } from '../../lib/chat/markdown.js';
import { formatDuration } from '../../lib/chat/transcript.js';

const copy = activityCopy.workflow;

type DynamicWorkflow = NonNullable<SpawnRecordWire['workflow']>;
type WorkflowTab = DynamicWorkflow['tabs'][number];

const barClass: Readonly<Record<WorkflowAgent['state'], string>> = {
  queued: 'queued',
  running: 'run',
  completed: '',
  failed: 'failed',
};

/** Re-renders once a second while `active`, for running durations. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

const duration = (ms: number | null) => (ms === null ? '' : formatDuration(ms));

/**
 * A dynamic workflow in the sidebar. It draws only the views the harness reports (`workflow.tabs`):
 * Claude's `Ledger | Timeline | Script`, Antigravity's `Script` alone. Ledger rows and Timeline bars
 * drill into one agent's transcript, read when opened. The script is static: no line is ever marked
 * as executing.
 */
export function WorkflowVisualizer({
  spawn,
  workflow,
  harnessName,
  readAgentTranscript,
  renderTranscript,
}: {
  readonly spawn: SpawnRecordWire;
  readonly workflow: DynamicWorkflow;
  readonly harnessName: string;
  readonly readAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Promise<readonly LiveSdkEntryWire[]>;
  readonly renderTranscript: (entries: readonly LiveSdkEntryWire[], running: boolean) => ReactNode;
}) {
  const tabs = workflow.tabs;
  const [view, setView] = useState<WorkflowTab | null>(tabs[0] ?? null);
  const shownView = view !== null && tabs.includes(view) ? view : (tabs[0] ?? null);
  const [drill, setDrill] = useState<WorkflowAgent | null>(null);
  // State and elapsed come from the spawn record, as the row's and the Overview's do.
  const now = useNow(spawn.status === 'running');
  const run = spawnRunView(spawn, now);
  const phases = useMemo(() => workflowPhases(workflow, now), [workflow, now]);

  const drilled =
    drill === null ? null : (workflow.agents.find((agent) => agent.index === drill.index) ?? drill);
  if (drilled !== null && drilled.agentId !== null) {
    return (
      <AgentDrillDown
        spawnId={spawn.id}
        workflowName={workflow.workflowName}
        agent={drilled}
        agentId={drilled.agentId}
        phaseTitle={drilled.phaseTitle}
        now={now}
        readAgentTranscript={readAgentTranscript}
        renderTranscript={renderTranscript}
        onBack={() => setDrill(null)}
      />
    );
  }
  const open = (agent: WorkflowAgent) => {
    if (agent.canDrillDown && agent.agentId !== null) setDrill(agent);
  };

  const progressOnly = !workflowTracksAgents(workflow);
  const meta = [
    run.elapsedMs === null ? null : formatDuration(run.elapsedMs),
    workflow.agents.length > 0 ? copy.agents(workflow.agents.length) : null,
  ].filter((part): part is string => part !== null);
  return (
    <div className="wf" data-workflow-tabs={tabs.join(' ')}>
      <div className="wf-top">
        <div className="wf-bar-row">
          <div className="wf-meta">
            <span className={`ov-state-dot ${run.running ? 'run' : ''}`} />
            <strong>{activityCopy.status[run.status]}</strong>
            {meta.length > 0 ? <span>· {meta.join(' · ')}</span> : null}
          </div>
          {tabs.length > 1 ? (
            <div className="wf-seg-tabs" role="tablist">
              {tabs.map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  className="wf-seg-btn"
                  aria-selected={shownView === tab}
                  aria-pressed={shownView === tab}
                  onClick={() => setView(tab)}
                >
                  {copy.tabs[tab]}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {progressOnly ? (
          <div className="wf-agy-note">{copy.scriptOnly(harnessName)}</div>
        ) : phases.length > 0 ? (
          <PhaseStrip phases={phases} />
        ) : null}
      </div>

      {shownView === 'ledger' ? <Ledger phases={phases} now={now} onOpen={open} /> : null}
      {shownView === 'timeline' ? <Timeline workflow={workflow} now={now} onOpen={open} /> : null}
      {shownView === 'script' ? (
        <WorkflowScript script={workflow.script} language={workflow.scriptLanguage} />
      ) : null}
    </div>
  );
}

function PhaseStrip({ phases }: { readonly phases: readonly WorkflowPhaseView[] }) {
  return (
    <div className="wf-strip">
      {phases.map((phase, position) => {
        const done = phase.agents.filter((agent) => agent.state === 'completed').length;
        const total = phase.agents.length;
        const pct = total === 0 ? 0 : (done / total) * 100;
        return (
          <div key={phase.index} className="wf-seg" title={phase.title}>
            <div className="wf-seg-bar">
              <i
                className={
                  phase.state === 'running' ? 'run' : phase.state === 'failed' ? 'failed' : ''
                }
                style={{ width: `${phase.state === 'running' ? Math.max(pct, 8) : pct}%` }}
              />
            </div>
            <div className="wf-seg-lbl">
              <span>P{position + 1}</span>
              <span>
                {phase.state === 'completed'
                  ? '✓'
                  : phase.state === 'running'
                    ? `${done}/${total}`
                    : phase.state === 'failed'
                      ? '!'
                      : '○'}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function PhaseGlyph({ state }: { readonly state: WorkflowPhaseView['state'] }) {
  if (state === 'completed') return <span className="wf-glyph ok">✓</span>;
  if (state === 'running') return <span className="wf-glyph run">⏺</span>;
  if (state === 'failed') return <span className="wf-glyph failed">!</span>;
  return <span className="wf-glyph queued">○</span>;
}

function Ledger({
  phases,
  now,
  onOpen,
}: {
  readonly phases: readonly WorkflowPhaseView[];
  readonly now: number;
  readonly onOpen: (agent: WorkflowAgent) => void;
}) {
  // Running phases start open; the user's folds win afterwards.
  const [folds, setFolds] = useState<Readonly<Record<number, boolean>>>({});
  if (phases.length === 0) return <div className="wf-empty">{copy.noAgents}</div>;
  return (
    <>
      {phases.map((phase) => {
        const open = folds[phase.index] ?? phase.state !== 'completed';
        return (
          <div
            key={phase.index}
            className={`wf-phase ${phase.state === 'running' ? 'run' : phase.state === 'failed' ? 'failed' : phase.state === 'completed' ? 'done' : ''}`}
            data-open={open}
          >
            <button
              type="button"
              className="wf-phase-head"
              aria-expanded={open}
              onClick={() => setFolds((current) => ({ ...current, [phase.index]: !open }))}
            >
              <span className="wf-phase-caret">▸</span>
              <PhaseGlyph state={phase.state} />
              <span className="wf-phase-name">{phase.title}</span>
              {phase.kind !== null ? <span className="wf-phase-badge">{phase.kind}</span> : null}
              <span className="wf-phase-dur">{duration(phase.durationMs)}</span>
            </button>
            <div className="wf-phase-wrap">
              <div className="wf-phase-inner">
                <div className="wf-agent-list">
                  {phase.agents.map((agent) => (
                    <AgentRow
                      key={agent.index}
                      agent={agent}
                      now={now}
                      onOpen={onOpen}
                      open={open}
                    />
                  ))}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}

function AgentRow({
  agent,
  now,
  open,
  onOpen,
}: {
  readonly agent: WorkflowAgent;
  readonly now: number;
  readonly open: boolean;
  readonly onOpen: (agent: WorkflowAgent) => void;
}) {
  const drillable = agent.canDrillDown && agent.agentId !== null;
  const detail =
    agent.error ??
    (agent.state === 'queued'
      ? copy.queued
      : [agent.model, agent.toolCalls === null ? null : `${agent.toolCalls} tools`]
          .filter((part): part is string => part !== null)
          .join(' · '));
  return (
    <button
      type="button"
      className="wf-agent-row"
      data-state={agent.state}
      disabled={!drillable}
      tabIndex={open ? undefined : -1}
      title={drillable ? copy.inspect(agent.label) : undefined}
      onClick={() => onOpen(agent)}
    >
      <span
        className={`ov-state-dot ${agent.state === 'running' ? 'run' : ''}`}
        data-state={agent.state}
      />
      <span className="wf-agent-meta">
        <span className="wf-agent-title">{agent.label}</span>
        <span className={`wf-agent-act ${agent.state === 'running' ? 'shimmer' : ''}`}>
          {detail}
        </span>
      </span>
      <span className="wf-agent-dur">{duration(agentDurationMs(agent, now))}</span>
      {drillable ? <span className="wf-agent-open">›</span> : null}
    </button>
  );
}

function Timeline({
  workflow,
  now,
  onOpen,
}: {
  readonly workflow: DynamicWorkflow;
  readonly now: number;
  readonly onOpen: (agent: WorkflowAgent) => void;
}) {
  const bars = timelineBars(workflow, now);
  if (bars.length === 0) return <div className="wf-empty">{copy.noAgents}</div>;
  return (
    <div className="wf-tl">
      {bars.map(({ agent, leftPct, widthPct }) => {
        const drillable = agent.canDrillDown && agent.agentId !== null;
        return (
          <button
            key={agent.index}
            type="button"
            className="wf-tl-row"
            disabled={!drillable}
            title={drillable ? copy.inspect(agent.label) : agent.label}
            onClick={() => onOpen(agent)}
          >
            <span className="wf-tl-lbl">
              <strong>{agent.label}</strong>
              <span>{duration(agentDurationMs(agent, now))}</span>
            </span>
            <span className="wf-tl-track">
              <span
                className={`wf-tl-bar ${barClass[agent.state]}`}
                data-state={agent.state}
                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
              />
            </span>
          </button>
        );
      })}
    </div>
  );
}

function WorkflowScript({
  script,
  language,
}: {
  readonly script: string | null;
  readonly language: DynamicWorkflow['scriptLanguage'];
}) {
  const html = useMemo(
    () => (script === null ? null : highlightCode(script, language === 'text' ? null : language)),
    [script, language],
  );
  if (html === null) return <div className="wf-empty">{copy.noScript}</div>;
  return (
    <pre className="wf-script" data-language={language}>
      <code className="hljs wf-code" dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}

function AgentDrillDown({
  spawnId,
  workflowName,
  agent,
  agentId,
  phaseTitle,
  now,
  readAgentTranscript,
  renderTranscript,
  onBack,
}: {
  readonly spawnId: string;
  readonly workflowName: string;
  readonly agent: WorkflowAgent;
  readonly agentId: string;
  readonly phaseTitle: string;
  readonly now: number;
  readonly readAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Promise<readonly LiveSdkEntryWire[]>;
  readonly renderTranscript: (entries: readonly LiveSdkEntryWire[], running: boolean) => ReactNode;
  readonly onBack: () => void;
}) {
  const [read, setRead] = useState<
    | { readonly kind: 'loading' }
    | { readonly kind: 'ready'; readonly entries: readonly LiveSdkEntryWire[] }
    | { readonly kind: 'failed'; readonly message: string }
  >({ kind: 'loading' });
  // Read once per open; a running agent's transcript is as of the click.
  useEffect(() => {
    let cancelled = false;
    setRead({ kind: 'loading' });
    readAgentTranscript(spawnId, agentId).then(
      (entries) => {
        if (!cancelled) setRead({ kind: 'ready', entries });
      },
      (error: unknown) => {
        if (!cancelled) {
          setRead({
            kind: 'failed',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [spawnId, agentId, readAgentTranscript]);

  return (
    <div className="wf-drill">
      <button type="button" className="wf-back" onClick={onBack}>
        {copy.back(workflowName)}
      </button>
      <div className="wf-drill-head">
        <strong>{agent.label}</strong>
        <span data-state={agent.state}>
          {phaseTitle} · {duration(agentDurationMs(agent, now))}
        </span>
      </div>
      {read.kind === 'loading' ? (
        <div className="think-row">
          <span className="g-dot run">⏺</span>
          <span className="think-text">
            <span className="shimmer">{copy.loading}</span>
          </span>
        </div>
      ) : read.kind === 'failed' ? (
        <div className="gutter note-row" role="alert">
          <span className="g-dot note-warn">!</span>
          <span className="note-text note-warn">{copy.readFailed(read.message)}</span>
        </div>
      ) : (
        renderTranscript(read.entries, agent.state === 'running')
      )}
    </div>
  );
}
