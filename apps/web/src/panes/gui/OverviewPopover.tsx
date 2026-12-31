import { Layers, Users } from 'lucide-react';
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'motion/react';
import { useEffect, useId, useState } from 'react';

import type {
  ArtifactDescriptorWire,
  ModelCapabilityWire,
  SpawnKindWire,
  SpawnRecordWire,
} from '@isagi/shared/contracts';

import {
  artifactCopy,
  activityCopy as copy,
  formatRelativeAge,
  swarmCopy,
} from '../../copy/index.js';
import {
  runningCount,
  spawnGroups,
  spawnLastActivityAt,
  type SpawnGroup,
} from '../../lib/chat/activity.js';
import { surfaceTransition, uiTransition } from '../../lib/motion.js';
import { artifactTone } from './artifact-model.js';
import { ArtifactIcon } from './artifact-presentation.js';
import { JobTime } from './JobTime.js';
import { spawnKindIcon, spawnStatusLine } from './spawn-presentation.js';
import { swarmCounts, type SwarmStatus, type SwarmView, swarmTitle } from './swarm-model.js';

/**
 * The pane's top-right activity switcher: a flat Layers trigger (pulsing while anything runs) that
 * opens a small accordion of the session's spawns, one section per kind, empty sections left out.
 * Within each section, running spawns lead (newest started first) followed by finished spawns
 * (most recently active first). Once a section exceeds five items, finished spawns tuck into a
 * collapsible `Finished` sub-group while all running items stay visible. Picking a row opens it in
 * the right sidebar. Above them, the artifacts opened in this native session (the runtime's list,
 * oldest first), shown only once one has been opened.
 *
 * Rows share one pane-scoped `LayoutGroup` with `layout="position"` and stable `layoutId`s on
 * `surfaceTransition` (no `AnimatePresence` exit on `layoutId` rows, matching `Rail.tsx`), so a
 * spawn that finishes while `Finished` is open travels across the boundary as a single element,
 * while siblings smoothly close gaps without scaling their size.
 */
export function OverviewPopover({
  open,
  spawns,
  activeId,
  models,
  artifacts,
  activeArtifactKey,
  swarm = null,
  swarmActive = false,
  onToggle,
  onOpenSpawn,
  onOpenArtifact,
  onOpenSwarm,
}: {
  readonly open: boolean;
  readonly spawns: readonly SpawnRecordWire[];
  readonly activeId: string | null;
  readonly models?: readonly ModelCapabilityWire[] | undefined;
  /** `ChatSession.openedArtifacts`: deduplicated and reset per native session by the runtime. */
  readonly artifacts: readonly ArtifactDescriptorWire[];
  readonly activeArtifactKey: string | null;
  /** The session's swarm; its agents are not repeated under Sub-agents. */
  readonly swarm?: SwarmView | null | undefined;
  readonly swarmActive?: boolean | undefined;
  readonly onToggle: (open: boolean) => void;
  readonly onOpenSpawn: (spawnId: string) => void;
  readonly onOpenArtifact: (artifact: ArtifactDescriptorWire) => void;
  readonly onOpenSwarm?: (() => void) | undefined;
}) {
  const layoutScope = useId();
  const reducedMotion = useReducedMotion() ?? false;
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<SpawnKindWire>>(
    () => new Set(),
  );
  const [expandedFinished, setExpandedFinished] = useState<ReadonlySet<SpawnKindWire>>(
    () => new Set(),
  );
  const [artifactsOpen, setArtifactsOpen] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [open]);
  const [swarmOpen, setSwarmOpen] = useState(true);
  const active = runningCount(spawns) + (swarm?.status === 'live' ? 1 : 0);
  const total = spawns.length + artifacts.length + (swarm === null ? 0 : 1);
  const groups = spawnGroups(spawns);
  const toggleGroup = (kind: SpawnKindWire) =>
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  const toggleFinished = (kind: SpawnKindWire) =>
    setExpandedFinished((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });

  return (
    <>
      <button
        type="button"
        className={`ov-trigger ${open ? 'hidden' : ''}`}
        aria-expanded={open}
        aria-label={copy.overview.open(active, total)}
        title={copy.overview.open(active, total)}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(!open);
        }}
      >
        <Layers size={15} strokeWidth={1.8} />
        {total > 0 ? <span className={`ov-dot ${active > 0 ? '' : 'done'}`} /> : null}
      </button>
      {open ? (
        <div className="ov-pop" role="region" aria-label={copy.overview.label}>
          <div className="ov-head">
            <span>{copy.overview.title}</span>
            <button
              type="button"
              className="ov-head-close"
              title={copy.overview.hide}
              aria-label={copy.overview.hide}
              onClick={() => onToggle(false)}
            >
              ×
            </button>
          </div>
          {artifacts.length > 0 ? (
            <OverviewArtifacts
              artifacts={artifacts}
              isOpen={artifactsOpen}
              activeKey={activeArtifactKey}
              onToggle={() => setArtifactsOpen((current) => !current)}
              onOpen={onOpenArtifact}
            />
          ) : null}
          {swarm !== null ? (
            <OverviewSwarm
              swarm={swarm}
              isOpen={swarmOpen}
              active={swarmActive}
              onToggle={() => setSwarmOpen((current) => !current)}
              onOpen={() => onOpenSwarm?.()}
            />
          ) : null}
          {groups.length === 0 ? (
            artifacts.length === 0 && swarm === null ? (
              <div className="ov-empty">{copy.overview.empty}</div>
            ) : null
          ) : (
            <LayoutGroup id={layoutScope}>
              {groups.map((group) => (
                <OverviewSection
                  key={group.kind}
                  group={group}
                  isOpen={!collapsedGroups.has(group.kind)}
                  isFinishedOpen={expandedFinished.has(group.kind)}
                  activeId={activeId}
                  models={models}
                  nowMs={nowMs}
                  layoutScope={layoutScope}
                  reducedMotion={reducedMotion}
                  onToggleGroup={() => toggleGroup(group.kind)}
                  onToggleFinished={() => toggleFinished(group.kind)}
                  onOpenSpawn={onOpenSpawn}
                />
              ))}
            </LayoutGroup>
          )}
        </div>
      ) : null}
    </>
  );
}

const swarmDotState: Readonly<Record<SwarmStatus, 'running' | 'completed' | 'stopped'>> = {
  live: 'running',
  idle: 'stopped',
  finished: 'completed',
  stopped: 'stopped',
};

function OverviewSwarm({
  swarm,
  isOpen,
  active,
  onToggle,
  onOpen,
}: {
  readonly swarm: SwarmView;
  readonly isOpen: boolean;
  readonly active: boolean;
  readonly onToggle: () => void;
  readonly onOpen: () => void;
}) {
  const live = swarm.status === 'live';
  const status = swarmCopy.status[swarm.status];
  const counts = swarmCounts(swarm.members);
  return (
    <div className="ov-group" data-open={isOpen} data-overview-swarm="true">
      <button type="button" className="ov-sec" aria-expanded={isOpen} onClick={onToggle}>
        <span className="ov-sec-title">{swarmCopy.kind}</span>
        {live ? <span className="ov-sec-live">{status}</span> : null}
        <span className="ov-sec-caret">▸</span>
      </button>
      <div className="ov-group-wrap">
        <div className="ov-group-inner">
          <button
            type="button"
            className={`ov-row ${active ? 'active' : ''}`}
            tabIndex={isOpen ? undefined : -1}
            title={swarmTitle(swarm)}
            onClick={onOpen}
          >
            <span className="ov-row-ic">
              <Users size={13} strokeWidth={2} />
            </span>
            <span className="ov-row-meta">
              <span className="ov-row-head">
                <span className="ov-row-title">{swarmTitle(swarm)}</span>
              </span>
              <span className="ov-row-sub">{swarmCopy.summary(counts) || swarmCopy.noAgents}</span>
            </span>
            <span
              className={`ov-state-dot ${live ? 'run' : ''}`}
              data-state={swarmDotState[swarm.status]}
              role="img"
              aria-label={status}
              title={status}
            />
          </button>
        </div>
      </div>
    </div>
  );
}

function OverviewArtifacts({
  artifacts,
  isOpen,
  activeKey,
  onToggle,
  onOpen,
}: {
  readonly artifacts: readonly ArtifactDescriptorWire[];
  readonly isOpen: boolean;
  readonly activeKey: string | null;
  readonly onToggle: () => void;
  readonly onOpen: (artifact: ArtifactDescriptorWire) => void;
}) {
  return (
    <div className="ov-group" data-open={isOpen} data-overview-artifacts="true">
      <button type="button" className="ov-sec" aria-expanded={isOpen} onClick={onToggle}>
        <span className="ov-sec-title">{copy.overview.artifacts}</span>
        <span className="ov-sec-count">{artifacts.length}</span>
        <span className="ov-sec-caret">▸</span>
      </button>
      <div className="ov-group-wrap">
        <div className="ov-group-inner">
          {artifacts.map((artifact) => {
            const tone = artifactTone(artifact);
            return (
              <button
                key={artifact.key}
                type="button"
                className={`ov-row ${activeKey === artifact.key ? 'active' : ''}`}
                tabIndex={isOpen ? undefined : -1}
                title={artifact.location}
                onClick={() => onOpen(artifact)}
              >
                <span className="ov-row-ic">
                  <ArtifactIcon artifact={artifact} />
                </span>
                <span className="ov-row-meta">
                  <span className="ov-row-head">
                    <span className="ov-row-title">{artifact.name}</span>
                  </span>
                  <span className="ov-row-sub">{artifact.displayPath}</span>
                </span>
                <span className="art-badge" data-tone={tone}>
                  {artifactCopy.badge[tone]}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function OverviewSection({
  group,
  isOpen,
  isFinishedOpen,
  activeId,
  models,
  nowMs,
  layoutScope,
  reducedMotion,
  onToggleGroup,
  onToggleFinished,
  onOpenSpawn,
}: {
  readonly group: SpawnGroup;
  readonly isOpen: boolean;
  readonly isFinishedOpen: boolean;
  readonly activeId: string | null;
  readonly models?: readonly ModelCapabilityWire[] | undefined;
  readonly nowMs: number;
  readonly layoutScope: string;
  readonly reducedMotion: boolean;
  readonly onToggleGroup: () => void;
  readonly onToggleFinished: () => void;
  readonly onOpenSpawn: (spawnId: string) => void;
}) {
  const totalCount = group.running.length + group.finished.length;
  const topSpawns = group.splitFinished ? group.running : [...group.running, ...group.finished];
  const failedFinishedCount = group.finished.filter((spawn) => spawn.status === 'failed').length;

  return (
    <div className="ov-group" data-open={isOpen}>
      <button type="button" className="ov-sec" aria-expanded={isOpen} onClick={onToggleGroup}>
        <span className="ov-sec-title">{copy.overview.groups[group.kind]}</span>
        <span className="ov-sec-count">{totalCount}</span>
        {group.running.length > 0 ? (
          <span className="ov-sec-live">{copy.overview.live(group.running.length)}</span>
        ) : null}
        <span className="ov-sec-caret">▸</span>
      </button>
      <div className="ov-group-wrap">
        <div className="ov-group-inner">
          {topSpawns.map((spawn) => (
            <OverviewRow
              key={spawn.id}
              spawn={spawn}
              active={activeId === spawn.id}
              focusable={isOpen}
              models={models}
              nowMs={nowMs}
              layoutScope={layoutScope}
              reducedMotion={reducedMotion}
              onOpen={onOpenSpawn}
            />
          ))}
          {group.splitFinished ? (
            <motion.div
              layout={reducedMotion ? false : 'position'}
              transition={surfaceTransition}
              className="ov-subgroup"
              data-open={isFinishedOpen}
            >
              <button
                type="button"
                className="ov-subsec"
                aria-expanded={isFinishedOpen}
                tabIndex={isOpen ? undefined : -1}
                onClick={onToggleFinished}
              >
                <span className="ov-subsec-caret">▸</span>
                <span>{copy.overview.finished}</span>
                {failedFinishedCount > 0 ? (
                  <span className="ov-subsec-failed">
                    {copy.overview.failed(failedFinishedCount)}
                  </span>
                ) : null}
                <span className="ov-subsec-count">{group.finished.length}</span>
              </button>
              <AnimatePresence initial={false}>
                {isFinishedOpen ? (
                  <motion.div
                    key="finished-list"
                    className="ov-subgroup-wrap"
                    initial={reducedMotion ? false : { opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    {...(reducedMotion
                      ? {}
                      : { exit: { opacity: 0, height: 0, transition: uiTransition } })}
                    transition={surfaceTransition}
                  >
                    <div className="ov-subgroup-inner">
                      {group.finished.map((spawn) => (
                        <OverviewRow
                          key={spawn.id}
                          spawn={spawn}
                          active={activeId === spawn.id}
                          focusable={isOpen && isFinishedOpen}
                          models={models}
                          nowMs={nowMs}
                          layoutScope={layoutScope}
                          reducedMotion={reducedMotion}
                          onOpen={onOpenSpawn}
                        />
                      ))}
                    </div>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </motion.div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function OverviewRow({
  spawn,
  active,
  focusable,
  models,
  nowMs,
  layoutScope,
  reducedMotion,
  onOpen,
}: {
  readonly spawn: SpawnRecordWire;
  readonly active: boolean;
  readonly focusable: boolean;
  readonly models?: readonly ModelCapabilityWire[] | undefined;
  readonly nowMs: number;
  readonly layoutScope: string;
  readonly reducedMotion: boolean;
  readonly onOpen: (spawnId: string) => void;
}) {
  // One time per row, since two side by side read as one: how long a running spawn has worked, or how
  // long ago a finished one was last active.
  const lastActivityAt = spawnLastActivityAt(spawn);
  const age = lastActivityAt === null ? '' : formatRelativeAge(lastActivityAt, nowMs);
  return (
    <motion.div
      layout={reducedMotion ? false : 'position'}
      {...(reducedMotion ? {} : { layoutId: `${layoutScope}-spawn-${spawn.id}` })}
      initial={reducedMotion ? false : { opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={surfaceTransition}
    >
      <button
        type="button"
        className={`ov-row ${active ? 'active' : ''}`}
        tabIndex={focusable ? undefined : -1}
        onClick={() => onOpen(spawn.id)}
      >
        <span className="ov-row-ic">{spawnKindIcon[spawn.kind]}</span>
        <span className="ov-row-meta">
          <span className="ov-row-head">
            <span className="ov-row-title">{spawn.title}</span>
            {spawn.status === 'running' ? (
              <JobTime stretches={spawn.stretches} />
            ) : age !== '' ? (
              <span className="ov-row-age">{age}</span>
            ) : null}
          </span>
          <span className="ov-row-sub">{spawnStatusLine(spawn, models)}</span>
        </span>
        <span
          className={`ov-state-dot ${spawn.status === 'running' ? 'run' : ''}`}
          data-state={spawn.status}
          role="img"
          aria-label={copy.status[spawn.status]}
          title={copy.status[spawn.status]}
        />
      </button>
    </motion.div>
  );
}
