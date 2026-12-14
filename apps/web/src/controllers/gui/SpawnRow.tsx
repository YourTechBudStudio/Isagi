import type { SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy as copy } from '../../copy/index.js';
import { spawnKindClass, spawnStatusLine } from './spawn-presentation.js';

/**
 * An intercepted spawn in the transcript (sub-agent, dynamic workflow, background shell or named
 * markdown artifact), drawn as one row that opens its view in the right sidebar. A spawn the
 * runtime has not reported yet draws nothing.
 */
export function SpawnRow({
  spawn,
  selected,
  onOpen,
}: {
  readonly spawn: SpawnRecordWire | undefined;
  readonly selected: boolean;
  readonly onOpen: (spawnId: string) => void;
}) {
  if (spawn === undefined) return null;
  const running = spawn.status === 'running';
  const status = spawnStatusLine(spawn);
  return (
    <div className="spawn-list">
      <div className="spawn-row" data-spawn-kind={spawn.kind}>
        <span
          className={`g-dot ${running ? 'run' : spawn.status === 'failed' ? 'note-warn' : 'ok'}`}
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
          <span className="spawn-open">›</span>
        </button>
      </div>
    </div>
  );
}
