import { Layers } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { ModelCapabilityWire, SpawnKindWire, SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy as copy, formatRelativeAge } from '../../copy/index.js';
import { runningCount, spawnGroups, spawnLastActivityAt } from '../../lib/chat/activity.js';
import { spawnKindIcon, spawnStatusLine } from './spawn-presentation.js';

/**
 * The pane's top-right activity switcher: a flat Layers trigger (pulsing while anything runs) that
 * opens a small accordion of the session's spawns, one section per kind, empty sections left out.
 * Picking a row opens it in the right sidebar.
 */
export function OverviewPopover({
  open,
  spawns,
  activeId,
  models,
  onToggle,
  onOpenSpawn,
}: {
  readonly open: boolean;
  readonly spawns: readonly SpawnRecordWire[];
  readonly activeId: string | null;
  readonly models?: readonly ModelCapabilityWire[] | undefined;
  readonly onToggle: (open: boolean) => void;
  readonly onOpenSpawn: (spawnId: string) => void;
}) {
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<SpawnKindWire>>(
    () => new Set(),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [open]);
  const active = runningCount(spawns);
  const groups = spawnGroups(spawns);
  const toggleGroup = (kind: SpawnKindWire) =>
    setCollapsedGroups((current) => {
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
        aria-label={copy.overview.open(active, spawns.length)}
        title={copy.overview.open(active, spawns.length)}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(!open);
        }}
      >
        <Layers size={15} strokeWidth={1.8} />
        {spawns.length > 0 ? <span className={`ov-dot ${active > 0 ? '' : 'done'}`} /> : null}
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
          {groups.length === 0 ? (
            <div className="ov-empty">{copy.overview.empty}</div>
          ) : (
            groups.map((group) => {
              const isOpen = !collapsedGroups.has(group.kind);
              return (
                <div key={group.kind} className="ov-group" data-open={isOpen}>
                  <button
                    type="button"
                    className="ov-sec"
                    aria-expanded={isOpen}
                    onClick={() => toggleGroup(group.kind)}
                  >
                    <span className="ov-sec-title">{copy.overview.groups[group.kind]}</span>
                    <span className="ov-sec-count">{group.spawns.length}</span>
                    <span className="ov-sec-caret">▸</span>
                  </button>
                  <div className="ov-group-wrap">
                    <div className="ov-group-inner">
                      {group.spawns.map((spawn) => {
                        const age =
                          spawn.status === 'running'
                            ? ''
                            : formatRelativeAge(spawnLastActivityAt(spawn), nowMs);
                        return (
                          <button
                            key={spawn.id}
                            type="button"
                            className={`ov-row ${activeId === spawn.id ? 'active' : ''}`}
                            tabIndex={isOpen ? undefined : -1}
                            onClick={() => onOpenSpawn(spawn.id)}
                          >
                            <span className="ov-row-ic">{spawnKindIcon[spawn.kind]}</span>
                            <span className="ov-row-meta">
                              <span className="ov-row-head">
                                <span className="ov-row-title">{spawn.title}</span>
                                {age !== '' ? <span className="ov-row-age">{age}</span> : null}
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
                        );
                      })}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </>
  );
}
