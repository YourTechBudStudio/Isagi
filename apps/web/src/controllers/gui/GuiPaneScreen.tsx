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

import { chatScreenCopy } from '../../copy/index.js';
import { isDraftEmpty, type ChatDraft } from '../../lib/chat/draft-store.js';
import type { GuiPaneScreenKind } from '../../lib/chat/lifecycle.js';
import type { OutboxItem } from '../../lib/chat/outbox.js';
import { PanePrompt, type PanePromptAction } from '../../routes/workspace/PanePrompt.js';
import { keptPreview } from './composer-logic.js';

/**
 * The one standard surface a Chat UI pane shows while it cannot talk to its agent: starting,
 * relaunching, reconnecting, faulted, and a failed switch to voice. A connection or process state is
 * never drawn inside the chat, where it would read as the agent's own output, so the transcript and
 * composer are replaced by the app's `PanePrompt`, the same pattern as the terminal's detached and
 * Fluidcast failure panes. Waiting states never use the error icon. Below it, the "Kept for you" card
 * shows the draft and any unsent message, so what the user typed visibly survives the screen.
 */
export interface GuiPaneScreenProps {
  readonly screen: GuiPaneScreenKind;
  readonly harnessName: string;
  readonly draft: ChatDraft;
  readonly outbox: readonly OutboxItem[];
  /** Reconnecting: which try this is, and when the next one runs (`null` while one is in flight). */
  readonly attempt?: number | undefined;
  readonly retryAt?: number | null;
  /** Faulted, or the failed voice switch: the code and detail the runtime gave. */
  readonly diagnostic?: { readonly code: string; readonly detail: string } | null;
  /** A refusal of the last action on this screen, shown under its buttons. */
  readonly error?: string | null;
  readonly pending?: 'reconnect' | 'terminal' | 'voice' | 'chat' | null;
  readonly disabled?: boolean;
  readonly onReconnect?: (() => void) | undefined;
  readonly onSwitchToTerminal?: (() => void) | undefined;
  readonly onRetryNow?: (() => void) | undefined;
  readonly onRetryVoice?: (() => void) | undefined;
  readonly onBackToChat?: (() => void) | undefined;
  readonly onKeepAsDraft?: ((id: string) => void) | undefined;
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

/** Seconds since mount, ticking while shown; under 0.4s it says nothing, so a fast start is calm. */
function useElapsedSeconds(): number {
  const [started] = useState(() => Date.now());
  const [now, setNow] = useState(started);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, []);
  return (now - started) / 1000;
}

function useSecondsUntil(at: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [at]);
  return at === null ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
}

export function GuiPaneScreen(props: GuiPaneScreenProps) {
  return (
    <div className="pane-screen" data-screen={props.screen}>
      <div className="pane-screen-prompt">
        <ScreenPrompt {...props} />
      </div>
      <KeptForYou
        screen={props.screen}
        harnessName={props.harnessName}
        draft={props.draft}
        outbox={props.outbox}
        onKeepAsDraft={props.onKeepAsDraft}
      />
    </div>
  );
}

function ScreenPrompt(props: GuiPaneScreenProps) {
  const { screen, harnessName, pending = null, disabled = false } = props;
  switch (screen) {
    case 'starting':
    case 'relaunching':
      return <StartingPrompt harnessName={harnessName} relaunching={screen === 'relaunching'} />;
    case 'reconnecting':
      return (
        <ReconnectingPrompt
          harnessName={harnessName}
          attempt={props.attempt ?? 1}
          retryAt={props.retryAt ?? null}
          onRetryNow={props.onRetryNow}
        />
      );
    case 'faulted': {
      const copy = chatScreenCopy.faulted;
      return (
        <PanePrompt
          icon={TriangleAlert}
          iconClassName="text-error"
          title={copy.title(harnessName)}
          body={copy.body}
          diagnostic={{
            code: props.diagnostic?.code ?? copy.unknownCode,
            detail: props.diagnostic?.detail || null,
          }}
          error={props.error ?? null}
          actions={
            [
              {
                label: copy.reconnect,
                icon: RotateCw,
                variant: 'secondary',
                disabled: disabled || pending !== null,
                pending: pending === 'reconnect',
                onClick: () => props.onReconnect?.(),
              },
              {
                label: copy.switchToTerminal,
                icon: SquareTerminal,
                variant: 'ghost',
                disabled: disabled || pending !== null,
                pending: pending === 'terminal',
                onClick: () => props.onSwitchToTerminal?.(),
              },
            ] satisfies PanePromptAction[]
          }
        />
      );
    }
    case 'voice': {
      const copy = chatScreenCopy.voice;
      return (
        <PanePrompt
          icon={TriangleAlert}
          iconClassName="text-error"
          title={copy.title}
          body={copy.body(harnessName)}
          diagnostic={
            props.diagnostic
              ? { code: props.diagnostic.code, detail: props.diagnostic.detail || null }
              : null
          }
          error={props.error ?? null}
          actions={
            [
              {
                label: copy.retryVoice,
                icon: Mic,
                variant: 'secondary',
                disabled: disabled || pending !== null,
                pending: pending === 'voice',
                onClick: () => props.onRetryVoice?.(),
              },
              {
                label: copy.backToChat,
                icon: MessageSquare,
                variant: 'ghost',
                disabled: disabled || pending !== null,
                pending: pending === 'chat',
                onClick: () => props.onBackToChat?.(),
              },
            ] satisfies PanePromptAction[]
          }
        />
      );
    }
  }
}

function StartingPrompt({
  harnessName,
  relaunching,
}: {
  readonly harnessName: string;
  readonly relaunching: boolean;
}) {
  const elapsed = useElapsedSeconds();
  const copy = relaunching ? chatScreenCopy.relaunching : chatScreenCopy.starting;
  return (
    <PanePrompt
      icon={BreathingCircle}
      iconClassName="text-working"
      title={copy.title(harnessName)}
      body={copy.body}
      diagnostic={elapsed >= 0.4 ? { code: `${elapsed.toFixed(1)}s`, detail: null } : null}
      actions={[]}
    />
  );
}

function ReconnectingPrompt({
  harnessName,
  attempt,
  retryAt,
  onRetryNow,
}: {
  readonly harnessName: string;
  readonly attempt: number;
  readonly retryAt: number | null;
  readonly onRetryNow: (() => void) | undefined;
}) {
  const left = useSecondsUntil(retryAt);
  const copy = chatScreenCopy.reconnecting;
  return (
    <PanePrompt
      icon={WifiOff}
      iconClassName="text-waiting"
      title={copy.title(harnessName)}
      body={copy.body(harnessName)}
      diagnostic={{
        code: copy.attempt(attempt),
        detail: left > 0 ? copy.retryingIn(left) : copy.retrying,
      }}
      actions={[
        {
          label: copy.retryNow,
          icon: RotateCw,
          variant: 'secondary',
          disabled: retryAt === null,
          onClick: () => onRetryNow?.(),
        },
      ]}
    />
  );
}

function KeptForYou({
  screen,
  harnessName,
  draft,
  outbox,
  onKeepAsDraft,
}: {
  readonly screen: GuiPaneScreenKind;
  readonly harnessName: string;
  readonly draft: ChatDraft;
  readonly outbox: readonly OutboxItem[];
  readonly onKeepAsDraft: ((id: string) => void) | undefined;
}) {
  const hasDraft = !isDraftEmpty(draft);
  if (!hasDraft && outbox.length === 0) return null;
  const copy = chatScreenCopy.kept;
  const when =
    screen === 'voice'
      ? copy.whenVoice
      : screen === 'faulted'
        ? copy.whenFaulted(harnessName)
        : copy.whenReconnecting;
  return (
    <div className="kept-card" role="status">
      <div className="kept-head">{copy.head(when)}</div>
      {outbox.map((item) => (
        <div key={item.id} className="kept-row" data-status={item.status}>
          {item.status === 'failed' ? (
            <TriangleAlert size={12} className="kept-icon failed" aria-hidden />
          ) : (
            <SendHorizontal size={12} className="kept-icon unsent" aria-hidden />
          )}
          <span className="kept-kind">{item.status === 'failed' ? copy.failed : copy.unsent}</span>
          <span className="kept-text">
            {keptPreview(
              item.modifiers.map((modifier) => `/${modifier.name}`),
              item.text,
              item.attachments.length,
            )}
          </span>
          <span className="kept-note">
            {item.status === 'failed' ? (item.error ?? '') : copy.sendsAutomatically}
          </span>
          {onKeepAsDraft ? (
            <button type="button" className="kept-btn" onClick={() => onKeepAsDraft(item.id)}>
              {copy.keepAsDraft}
            </button>
          ) : null}
        </div>
      ))}
      {hasDraft ? (
        <div className="kept-row">
          <PencilLine size={12} className="kept-icon" aria-hidden />
          <span className="kept-kind">{copy.draft}</span>
          <span className="kept-text">
            {keptPreview(draft.skills, draft.text, draft.attachments.length)}
          </span>
          <span className="kept-note">{copy.backInComposer}</span>
        </div>
      ) : null}
    </div>
  );
}
