// Throwaway review page for Issue #108's Chat UI, served at /__mock/chat. Presentation only: fixtures and a
// scripted replay drive real app chrome, with no runtime connection. Delete src/mock/ and its route in
// App.tsx to remove it.
import { useEffect, useState } from 'react';

import { TooltipDelayProvider } from '../../components/Tooltip.js';
import { ChatPane } from './ChatPane.js';
import { GlobalStatusBar, type QuotaState } from './GlobalStatusBar.js';
import { HARNESS_MODES, type HarnessId, type Lifecycle } from './modes.js';
import { useChatScenario } from './scenario.js';

import './mock-chat.css';

type Verbosity = 'medium' | 'high';
type Layout = 'full' | 'split';
type Theme = 'dark' | 'light';

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  readonly value: T;
  readonly options: readonly (readonly [T, string])[];
  readonly onChange: (value: T) => void;
}) {
  return (
    <div className="mock-grp">
      {options.map(([option, label]) => (
        <button
          key={option}
          type="button"
          className="mock-btn"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function MockChatPage() {
  const scenario = useChatScenario();
  const { state, replayTurn, replayMarkdown, thinkOnly, setAttention, clear, dispatch } = scenario;
  const [verbosity, setVerbosity] = useState<Verbosity>('medium');
  const [harness, setHarness] = useState<HarnessId>('claude');
  const [bypass, setBypass] = useState<'allowed' | 'refused'>('allowed');
  const [planRequest, setPlanRequest] = useState(0);
  const [lifecycle, setLifecycle] = useState<Lifecycle>('live');
  const [steer, setSteer] = useState<'steer' | 'queue-only'>('steer');
  const [quota, setQuota] = useState<QuotaState>('ok');
  const [pasteRequest, setPasteRequest] = useState<{
    readonly large: boolean;
    readonly nonce: number;
  } | null>(null);
  const [voiceFailRequest, setVoiceFailRequest] = useState(0);
  const [dropRequest, setDropRequest] = useState(0);
  const [layout, setLayout] = useState<Layout>('full');
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
  );
  const [sidebarRequest, setSidebarRequest] = useState<{
    readonly id: string;
    readonly nonce: number;
  } | null>(null);

  useEffect(() => {
    const original = document.documentElement.dataset.theme;
    return () => {
      if (original) document.documentElement.dataset.theme = original;
    };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // The spec opens on a full replayed turn.
  useEffect(() => replayTurn(false), [replayTurn]);

  return (
    <TooltipDelayProvider>
      <div
        className="mc fixed inset-0 flex flex-col overflow-hidden bg-canvas font-sans text-fg"
        data-state={state.attention}
        data-verbosity={verbosity}
      >
        <header className="mock-bar">
          <div className="mock-brand">
            <strong>Isagi · Chat UI mock</strong>
            <span>{'// #108 · approved spec + approval modes'}</span>
          </div>
          <button type="button" className="mock-act" onClick={() => replayTurn(false)}>
            ▶ Replay full turn
          </button>
          <button type="button" className="mock-act" onClick={replayMarkdown}>
            ▶ Replay markdown
          </button>
          <button type="button" className="mock-act" onClick={thinkOnly}>
            ◌ Thinking
          </button>
          <button
            type="button"
            className="mock-act cyan"
            onClick={() => {
              clear();
              dispatch({ type: 'openApproval' });
            }}
          >
            ◇ Approval
          </button>
          <button
            type="button"
            className="mock-act cyan"
            onClick={() => {
              clear();
              dispatch({ type: 'openQuestion' });
            }}
          >
            ◇ Question
          </button>
          <button
            type="button"
            className="mock-act blue"
            onClick={() => setSidebarRequest({ id: 'wf-handoff', nonce: Date.now() })}
          >
            ◇ Workflow
          </button>
          <button type="button" className="mock-act err" onClick={() => replayTurn(true)}>
            ▶ Folded error
          </button>
          <button
            type="button"
            className="mock-act cyan"
            onClick={() => setPlanRequest((count) => count + 1)}
          >
            ◇ Plan approval
          </button>
          <Segmented
            value={verbosity}
            onChange={setVerbosity}
            options={[
              ['medium', 'Medium'],
              ['high', 'High'],
            ]}
          />
          <Segmented
            value={layout}
            onChange={setLayout}
            options={[
              ['full', 'Full'],
              ['split', 'Split 540px'],
            ]}
          />
          <Segmented
            value={state.attention === 'idle' ? 'idle' : 'working'}
            onChange={setAttention}
            options={[
              ['idle', 'Idle'],
              ['working', 'Working'],
            ]}
          />
          <Segmented
            value={harness}
            onChange={setHarness}
            options={[
              ['claude', 'Claude'],
              ['codex', 'Codex'],
              ['antigravity', 'Antigravity'],
            ]}
          />
          {harness === 'claude' ? (
            <Segmented
              value={bypass}
              onChange={setBypass}
              options={[
                ['allowed', 'Bypass allowed'],
                ['refused', 'Bypass refused'],
              ]}
            />
          ) : null}
          <span className="flex-1" />
          <span className="mock-row-label">phase 2</span>
          <Segmented
            value={lifecycle}
            onChange={setLifecycle}
            options={[
              ['live', 'Live'],
              ['opening', 'Opening'],
              ['faulted', 'Faulted'],
              ['reconnecting', 'Reconnecting'],
              ['restored', 'After restart'],
            ]}
          />
          <button
            type="button"
            className="mock-act err"
            onClick={() => setVoiceFailRequest((count) => count + 1)}
          >
            ◇ Voice failed
          </button>
          <button
            type="button"
            className="mock-act"
            onClick={() => setDropRequest((count) => count + 1)}
          >
            ◇ Drop mid-send
          </button>
          <button
            type="button"
            className="mock-act blue"
            onClick={() => setPasteRequest({ large: false, nonce: Date.now() })}
          >
            ◇ Paste image
          </button>
          <button
            type="button"
            className="mock-act err"
            onClick={() => setPasteRequest({ large: true, nonce: Date.now() })}
          >
            ◇ Paste 12 MB
          </button>
          <Segmented
            value={steer}
            onChange={setSteer}
            options={[
              ['steer', 'Steer'],
              ['queue-only', 'Queue only'],
            ]}
          />
          <Segmented
            value={quota}
            onChange={setQuota}
            options={[
              ['ok', 'Quota ok'],
              ['loading', 'Loading'],
              ['unavailable', 'Unavailable'],
              ['error', 'Error'],
              ['stale', 'Stale'],
            ]}
          />
          <Segmented
            value={theme}
            onChange={setTheme}
            options={[
              ['dark', 'Macchiato'],
              ['light', 'Latte'],
            ]}
          />
        </header>

        <main className="canvas-atmosphere flex min-h-0 flex-1 justify-center p-3">
          <div
            className="flex min-h-0 min-w-0"
            style={{ width: layout === 'split' ? 540 : '100%', maxWidth: '100%' }}
          >
            <ChatPane
              key={harness}
              scenario={scenario}
              sidebarRequest={sidebarRequest}
              harness={HARNESS_MODES[harness]}
              bypassRefused={bypass === 'refused'}
              planRequest={planRequest}
              lifecycle={lifecycle}
              onLifecycle={setLifecycle}
              supportsSteer={steer === 'steer'}
              pasteRequest={pasteRequest}
              voiceFailRequest={voiceFailRequest}
              dropRequest={dropRequest}
            />
          </div>
        </main>

        <GlobalStatusBar claudeQuota={quota} />
      </div>
    </TooltipDelayProvider>
  );
}
