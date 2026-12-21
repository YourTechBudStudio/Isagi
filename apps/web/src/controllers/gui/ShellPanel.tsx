import { Eraser } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import type { SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import { clearedOutputStart, formatElapsed } from '../../lib/chat/activity.js';
import {
  SidebarErrorBanner,
  SidebarHeader,
  SpawnHeaderSubtitle,
  SpawnStopButton,
} from './sidebar-parts.js';
import { useSpawnStopAction } from './useSpawnStopAction.js';

const copy = activityCopy.sidebar;

export interface ShellPanelProps {
  readonly spawn: SpawnRecordWire;
  readonly harnessName: string;
  readonly onClose: () => void;
  readonly stopSpawn: (spawnId: string) => Promise<void>;
}

/**
 * Right-sidebar panel for a background shell: its streamed log, Stop where the harness can stop
 * it, and a Clear that only moves this view's start while the runtime keeps every line.
 */
export function ShellPanel({ spawn, harnessName, onClose, stopSpawn }: ShellPanelProps) {
  const running = spawn.status === 'running';
  const { error, stopping, stop } = useSpawnStopAction(spawn.id, running, stopSpawn);
  const canStop = spawn.canStop && running;

  const command = spawn.command?.trim() || null;
  const log = spawn.outputTail ?? '';
  const [cleared, setCleared] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const start = useMemo(() => clearedOutputStart(log, cleared), [log, cleared]);
  const shown = log.slice(start);
  const hiddenLines = start === 0 ? 0 : log.slice(0, start).split('\n').length - 1 || 1;

  return (
    <div className="side-main" data-spawn-kind="shell" data-status={spawn.status}>
      <SidebarHeader
        title={spawn.title}
        subtitle={<SpawnHeaderSubtitle kind="shell" running={running} />}
        onClose={onClose}
      />
      <div className="side-body">
        <div className="shell-view">
          <div className="shell-bar">
            <span className={`ov-state-dot ${running ? 'run' : ''}`} />
            <span className="shell-status">
              {running
                ? stopping
                  ? `${copy.stop.toLowerCase()}…`
                  : copy.running(formatElapsed(now - spawn.startedAt))
                : activityCopy.status[spawn.status]}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              className="shell-btn"
              disabled={shown.length === 0}
              title={copy.clearTitle}
              onClick={() => setCleared(log)}
            >
              <Eraser size={11} /> {copy.clear}
            </button>
            {canStop ? (
              <SpawnStopButton stopping={stopping} onStop={stop} />
            ) : running ? (
              <span className="shell-nostop" title={copy.noStopTitle(harnessName)}>
                {copy.noStop}
              </span>
            ) : null}
          </div>
          {command !== null ? (
            <pre className="shell-cmd">
              <span className="shell-cmd-prompt" aria-hidden="true">
                ${' '}
              </span>
              {command}
            </pre>
          ) : null}
          {start > 0 ? (
            <button type="button" className="shell-cleared" onClick={() => setCleared(null)}>
              {copy.hiddenLines(hiddenLines)}
            </button>
          ) : null}
          {shown.length > 0 ? (
            <pre className="shell-log">{shown}</pre>
          ) : start === 0 ? (
            <div className="shell-empty">{running ? copy.noOutputYet : copy.noOutput}</div>
          ) : null}
        </div>
        <SidebarErrorBanner error={error} />
      </div>
    </div>
  );
}
