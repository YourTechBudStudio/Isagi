// Throwaway GUI pane lifecycle screens for /__mock/chat (Issue #108). Rule: a connection or process state
// is never drawn inside the chat, where it would read as the agent's own output. While the pane can't talk
// to its agent, the chat (transcript and composer) is replaced by one standard pane screen built on the
// app's PanePrompt, the same pattern as the terminal's detached and the Fluidcast failure panes. Waiting
// states (starting, reconnecting) never use the error icon. Whatever the user had typed, and any message
// sent but not yet accepted, is kept on the screen and comes back with the chat.
import {
  CircleDashed,
  MessageSquare,
  Mic,
  PencilLine,
  RotateCw,
  SendHorizontal,
  SquareTerminal,
  TriangleAlert,
  WifiOff,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import { PanePrompt, type PanePromptAction } from '../../routes/workspace/PanePrompt.js';
import type { Attachment } from './attachments.js';

export type { Lifecycle } from './modes.js';

export type PaneScreen = 'opening' | 'relaunching' | 'reconnecting' | 'faulted' | 'voice';

export interface Draft {
  readonly text: string;
  readonly skills: readonly string[];
  readonly images: readonly Attachment[];
}

export interface OutboxItem {
  readonly id: string;
  readonly text: string;
  readonly skills: readonly string[];
  readonly images: readonly Attachment[];
  /** sending: posted, waiting for `{ acceptedAt }`. unsent: the connection went first; resent with the same id. */
  readonly status: 'sending' | 'unsent';
}

function BreathingCircle({
  size,
  className,
}: {
  readonly size?: number;
  readonly className?: string;
}) {
  return <CircleDashed size={size ?? 18} className={`${className ?? ''} pane-breathe`} />;
}

function useElapsed(): number {
  const [started] = useState(() => performance.now());
  const [now, setNow] = useState(started);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 100);
    return () => window.clearInterval(timer);
  }, []);
  return (now - started) / 1000;
}

/** Exponential backoff for the pure-read event stream; recovers on the third try in the mock. */
function useRetry(onRecovered: () => void) {
  const [attempt, setAttempt] = useState(1);
  const [left, setLeft] = useState(2);
  useEffect(() => {
    const timer = window.setInterval(() => setLeft((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (left > 0) return;
    if (attempt >= 3) onRecovered();
    else {
      setAttempt((value) => value + 1);
      setLeft(Math.min(8, 2 ** (attempt + 1)));
    }
  }, [left, attempt, onRecovered]);
  return { attempt, left, retryNow: () => setLeft(0) };
}

export function PaneStateScreen({
  screen,
  harnessName,
  draft,
  outbox,
  onReconnect,
  onRecovered,
  onTerminal,
  onRetryVoice,
  onBackToChat,
  onKeepAsDraft,
}: {
  readonly screen: PaneScreen;
  readonly harnessName: string;
  readonly draft: Draft;
  readonly outbox: readonly OutboxItem[];
  readonly onReconnect: () => void;
  readonly onRecovered: () => void;
  readonly onTerminal: () => void;
  readonly onRetryVoice: () => void;
  readonly onBackToChat: () => void;
  readonly onKeepAsDraft: (id: string) => void;
}) {
  return (
    <div className="pane-screen">
      <div className="pane-screen-prompt">
        {screen === 'opening' || screen === 'relaunching' ? (
          <OpeningPrompt harnessName={harnessName} relaunching={screen === 'relaunching'} />
        ) : screen === 'reconnecting' ? (
          <ReconnectingPrompt harnessName={harnessName} onRecovered={onRecovered} />
        ) : (
          <PanePrompt
            icon={TriangleAlert}
            iconClassName="text-error"
            {...(screen === 'faulted'
              ? {
                  title: `${harnessName} stopped unexpectedly`,
                  body: 'The agent process exited while this pane was open. Reconnect starts it again and resumes this conversation.',
                  diagnostic: {
                    code: 'sdk_process_exited',
                    detail: 'exit code 137 (SIGKILL) after 41m 12s',
                  },
                  actions: [
                    {
                      label: 'Reconnect',
                      icon: RotateCw,
                      variant: 'secondary',
                      onClick: onReconnect,
                    },
                    {
                      label: 'Switch to terminal',
                      icon: SquareTerminal,
                      variant: 'ghost',
                      onClick: onTerminal,
                    },
                  ] satisfies PanePromptAction[],
                }
              : {
                  title: "Fluidcast couldn't start",
                  body: `${harnessName} is still running in this pane, and nothing was lost. Back to chat returns to it instantly.`,
                  diagnostic: {
                    code: 'fluidcast_start_failed',
                    detail: 'microphone permission denied',
                  },
                  actions: [
                    {
                      label: 'Retry voice',
                      icon: Mic,
                      variant: 'secondary',
                      onClick: onRetryVoice,
                    },
                    {
                      label: 'Back to chat',
                      icon: MessageSquare,
                      variant: 'ghost',
                      onClick: onBackToChat,
                    },
                  ] satisfies PanePromptAction[],
                })}
          />
        )}
      </div>
      <KeptWork
        harnessName={harnessName}
        screen={screen}
        draft={draft}
        outbox={outbox}
        onKeepAsDraft={onKeepAsDraft}
      />
    </div>
  );
}

function OpeningPrompt({
  harnessName,
  relaunching,
}: {
  readonly harnessName: string;
  readonly relaunching: boolean;
}) {
  const elapsed = useElapsed();
  return (
    <PanePrompt
      icon={BreathingCircle}
      iconClassName="text-working"
      title={relaunching ? `Relaunching ${harnessName}` : `Starting ${harnessName}`}
      body={
        relaunching
          ? 'Isagi restarted, so this pane is picking the conversation up where it left off.'
          : 'Resuming this conversation.'
      }
      diagnostic={elapsed >= 0.4 ? { code: `${elapsed.toFixed(1)}s`, detail: null } : null}
      actions={[]}
    />
  );
}

function ReconnectingPrompt({
  harnessName,
  onRecovered,
}: {
  readonly harnessName: string;
  readonly onRecovered: () => void;
}) {
  const { attempt, left, retryNow } = useRetry(onRecovered);
  return (
    <PanePrompt
      icon={WifiOff}
      iconClassName="text-waiting"
      title={`Reconnecting to ${harnessName}`}
      body={`The connection to the runtime dropped. ${harnessName} keeps working, and everything it does will be here when this reconnects.`}
      diagnostic={{
        code: `attempt ${attempt}`,
        detail: left > 0 ? `retrying in ${left}s` : 'retrying…',
      }}
      actions={[{ label: 'Retry now', icon: RotateCw, variant: 'secondary', onClick: retryNow }]}
    />
  );
}

function preview(text: string, images: number): string {
  const line = text.split('\n')[0]?.trim() ?? '';
  const clipped = line.length > 72 ? `${line.slice(0, 72)}…` : line;
  const media = images > 0 ? `${images} image${images > 1 ? 's' : ''}` : '';
  return [clipped && `“${clipped}”`, media].filter(Boolean).join(' · ');
}

/** Sits where the composer was, so what you typed visibly survives the screen. */
function KeptWork({
  harnessName,
  screen,
  draft,
  outbox,
  onKeepAsDraft,
}: {
  readonly harnessName: string;
  readonly screen: PaneScreen;
  readonly draft: Draft;
  readonly outbox: readonly OutboxItem[];
  readonly onKeepAsDraft: (id: string) => void;
}) {
  const hasDraft =
    draft.text.trim().length > 0 || draft.images.length > 0 || draft.skills.length > 0;
  if (!hasDraft && outbox.length === 0) return null;
  const when =
    screen === 'voice'
      ? 'when you go back to chat'
      : screen === 'faulted'
        ? `once ${harnessName} is back`
        : 'as soon as this reconnects';
  return (
    <div className="kept-card" role="status">
      <div className="kept-head">Kept for you · {when}</div>
      {outbox.map((item) => (
        <div key={item.id} className="kept-row">
          <SendHorizontal size={12} className="kept-icon unsent" />
          <span className="kept-kind">Unsent</span>
          <span className="kept-text">
            {preview([...item.skills, item.text].join(' '), item.images.length)}
          </span>
          <span className="kept-note">sends automatically</span>
          <button type="button" className="kept-btn" onClick={() => onKeepAsDraft(item.id)}>
            Keep as draft
          </button>
        </div>
      ))}
      {hasDraft ? (
        <div className="kept-row">
          <PencilLine size={12} className="kept-icon" />
          <span className="kept-kind">Draft</span>
          <span className="kept-text">
            {preview([...draft.skills, draft.text].join(' '), draft.images.length)}
          </span>
          <span className="kept-note">back in the composer</span>
        </div>
      ) : null}
    </div>
  );
}

/** History, not state: rendered in the transcript after a restart relaunched the pane. */
export function RestartMarker({ harnessName }: { readonly harnessName: string }) {
  return (
    <>
      <div className="gutter" style={{ animation: 'mc-rise-in 200ms var(--ease-expo) both' }}>
        <span className="g-dot note-warn">!</span>
        <span className="note-text note-warn">Turn ended when Isagi quit · session_died</span>
      </div>
      <div className="restart-divider">
        <span>
          Isagi restarted · {harnessName} relaunched and resumed this conversation · 18:02
        </span>
      </div>
    </>
  );
}
