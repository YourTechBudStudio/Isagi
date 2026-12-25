import type { ModelCapabilityWire, SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy as copy } from '../../copy/index.js';
import { JobTime } from './JobTime.js';
import { spawnKindClass, spawnStatusDotClass, spawnStatusLine } from './spawn-presentation.js';

/**
 * An intercepted spawn in the transcript (sub-agent, dynamic workflow or background shell), drawn
 * as one row that opens its view in the right sidebar. A spawn the runtime has not reported yet
 * draws nothing.
 */
export function SpawnRow({
  spawn,
  selected,
  onOpen,
  models,
}: {
  readonly spawn: SpawnRecordWire | undefined;
  readonly selected: boolean;
  readonly onOpen: (spawnId: string) => void;
  readonly models?: readonly ModelCapabilityWire[] | undefined;
}) {
  if (spawn === undefined) return null;
  const dotClass = spawnStatusDotClass(spawn.status);
  const statusLabel = copy.status[spawn.status];
  const status = spawnStatusLine(spawn, models);
  return (
    <div className="spawn-list">
      <div className="spawn-row" data-spawn-kind={spawn.kind} data-status={spawn.status}>
        <span
          className={dotClass === '' ? 'g-dot' : `g-dot ${dotClass}`}
          role="img"
          aria-label={statusLabel}
          title={statusLabel}
        >
          ⏺
        </span>
        <button
          type="button"
          className={`spawn-btn ${selected ? 'selected' : ''}`}
          aria-pressed={selected}
          onClick={() => onOpen(spawn.id)}
        >
          <span className={`spawn-kind ${spawnKindClass[spawn.kind]}`}>
            {copy.kind[spawn.kind]}
          </span>
          <span className="spawn-title" title={spawn.title}>
            {spawn.title}
          </span>
          <span className="spawn-status" title={status}>
            {status}
          </span>
          <JobTime stretches={spawn.stretches} />
          <span className="spawn-open">›</span>
        </button>
      </div>
    </div>
  );
}
