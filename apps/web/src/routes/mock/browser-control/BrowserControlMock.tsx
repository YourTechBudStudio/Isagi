/**
 * THROWAWAY MOCK for story #151, presentation only. Dev-only route: /mock/browser-control.
 * Remove this folder and its route in `App.tsx` when the design is settled.
 *
 * Real: AddressBar, BrowserView, DeviceStage, DeviceControls, ToolButton, PaneActionCluster, menus, tokens.
 * Invented: the web page, control state, and everything under the phase headings. Copy is placeholder.
 *
 * Phase 1 (settled): the pane while an agent is in control. Lit edge, blocked clicks offer Take control on the page,
 * Release control in the toolbar, no separate "quiet" state.
 * Phase 2 (settled): an agent asks for control. A card over the page, and the edge lights up cyan. No toast: leaving the
 * browser's surface releases your control, so you are always looking at the browser when a request can arrive.
 * Phase 3: the agent's cursor.
 */
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Ellipsis,
  Hand,
  RotateCw,
  Smartphone,
  SquareCode,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';

import {
  PointContextMenu,
  type ContextMenuItem,
  type ContextMenuPoint,
} from '../../../components/ContextMenu.js';
import { PaneActionCluster } from '../../../components/PaneActionCluster.js';
import { ToolIconTile } from '../../../components/ToolIcons.js';
import { browserCopy } from '../../../copy/index.js';
import { addressParts } from '../../../lib/browser/address.js';
import type { BrowserStreamStateMessage } from '../../../lib/browser/stream-client.js';
import { EASE_EXPO, surfaceTransition, uiTransition } from '../../../lib/motion.js';
import { AddressBar } from '../../../panes/browser/AddressBar.js';
import { BrowserView } from '../../../panes/browser/BrowserView.js';
import { DeviceControls } from '../../../panes/browser/DeviceControls.js';
import { DeviceStage } from '../../../panes/browser/DeviceStage.js';
import { ToolButton } from '../../../panes/browser/ToolButton.js';
import { useBrowserDevice } from '../../../panes/browser/useBrowserDevice.js';
import { FakePage, PAGE_URL, type AgentPointer, type PageSize } from './fake-page.js';

type Scene = 'human' | 'unclaimed' | 'starting' | 'working';
type Width = 'full' | '480' | '320';
type Place = 'browser' | 'elsewhere';

/* ── The mock page: scene switcher, one browser pane, one stand-in neighbour ─────────────────────────── */

export function BrowserControlMock() {
  const [scene, setSceneState] = useState<Scene>('working');
  const [place, setPlace] = useState<Place>('browser');
  const [requested, setRequested] = useState(false);
  const [pageSize, setPageSize] = useState<PageSize>('pane');
  const [darkPage, setDarkPage] = useState(false);
  const [width, setWidth] = useState<Width>('full');
  const [light, setLight] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
  }, [light]);

  // A request only exists while you hold control, so any change of control ends it.
  const setScene = useCallback((next: Scene) => {
    setSceneState(next);
    setRequested(false);
  }, []);
  // Letting go while an agent is asking hands control straight to it.
  const letGo = () => setScene(requested ? 'working' : 'unclaimed');
  const go = (next: Place) => {
    setPlace(next);
    if (next === 'elsewhere' && scene === 'human') letGo();
  };
  const agentAsks = () => {
    if (requested) setRequested(false);
    else if (scene === 'human') setRequested(true);
    else setScene('working');
  };
  const agentHolds = scene === 'working' || scene === 'starting';

  return (
    <div className="flex h-screen flex-col bg-canvas text-fg">
      <header className="flex flex-none flex-wrap items-center gap-x-5 gap-y-2 border-b border-line/20 px-4 py-2.5">
        <button
          type="button"
          onClick={agentAsks}
          disabled={agentHolds}
          className="h-7 w-40 rounded-sm border border-waiting/35 bg-waiting/12 text-[12px] font-medium text-fg enabled:hover:bg-waiting/20 disabled:opacity-40"
        >
          {requested ? 'Agent gives up' : 'Agent asks for control'}
        </button>
        <Pick
          label="Who has control"
          value={scene}
          onPick={setScene}
          options={[
            ...(place === 'browser' ? [['human', 'You'] as const] : []),
            ['unclaimed', 'Nobody'],
            ['starting', 'Agent, starting'],
            ['working', 'Agent, working'],
          ]}
        />
        <Pick
          label="You are looking at"
          value={place}
          onPick={go}
          options={[
            ['browser', 'The browser'],
            ['elsewhere', 'Another surface'],
          ]}
        />
        <Pick
          label="Agent sets page size"
          value={pageSize}
          onPick={setPageSize}
          options={[
            ['pane', 'No'],
            ['desktop', '1280 × 720'],
            ['tall', '1280 × 2400'],
          ]}
        />
        <Pick
          label="Page"
          value={darkPage ? 'dark' : 'light'}
          onPick={(next) => setDarkPage(next === 'dark')}
          options={[
            ['light', 'Light'],
            ['dark', 'Dark'],
          ]}
        />
        <Pick
          label="Pane width"
          value={width}
          onPick={setWidth}
          options={[
            ['full', 'Wide'],
            ['480', '480'],
            ['320', '320'],
          ]}
        />
        <Pick
          label="Theme"
          value={light ? 'light' : 'dark'}
          onPick={(next) => setLight(next === 'light')}
          options={[
            ['dark', 'Dark'],
            ['light', 'Light'],
          ]}
        />
      </header>
      <main className="flex min-h-0 flex-1 gap-2 p-4">
        <div
          data-mock-pane
          className={`min-h-0 min-w-0 flex-none ${place === 'browser' ? 'flex' : 'hidden'}`}
          style={{ width: width === 'full' ? '68%' : `${width}px` }}
        >
          <MockBrowserPane
            scene={scene}
            width={width}
            requested={requested}
            pageSize={pageSize}
            darkPage={darkPage}
            onAllow={() => setScene('working')}
            onKeep={() => setScene('human')}
            onRelease={letGo}
            onScene={setScene}
          />
        </div>
        <Neighbour />
      </main>
    </div>
  );
}

function Pick<T extends string>({
  label,
  value,
  options,
  onPick,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly (readonly [T, string])[];
  readonly onPick: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex items-center gap-2">
      <span className="text-[11.5px] text-fg-subtle">{label}</span>
      <span className="flex rounded-sm border border-line/25 bg-scrim/30 p-0.5">
        {options.map(([id, name]) => (
          <button
            key={id}
            type="button"
            aria-pressed={id === value}
            onClick={() => onPick(id)}
            className="rounded-sm px-2 py-0.5 text-[11.5px] text-fg-muted hover:text-fg aria-pressed:bg-blue/15 aria-pressed:text-fg"
          >
            {name}
          </button>
        ))}
      </span>
    </div>
  );
}

/** Where you would be working while the agent drives, to judge how much the pane pulls at you. */
function Neighbour() {
  return (
    <section className="min-w-0 flex-1 overflow-hidden rounded-md border border-line/20 bg-terminal-surface p-4 font-mono text-[12px] leading-relaxed text-fg-muted">
      <p className="text-fg-subtle"># stand-in for the pane you are working in</p>
      <p>$ pnpm test orders</p>
      <p className="text-green">✓ packs an order</p>
      <p className="text-green">✓ unpacks an order</p>
      <p>$ ▍</p>
    </section>
  );
}

/* ── Phase 1: the pane while an agent is in control ──────────────────────────────────────────────────── */

const toolbarCopy = browserCopy.toolbar;
const noop = () => {};
const smallButton =
  'h-6 flex-none rounded-sm border px-2.5 text-[11.5px] font-medium whitespace-nowrap transition duration-micro ease-expo';

function MockBrowserPane({
  scene,
  width,
  requested,
  pageSize,
  darkPage,
  onAllow,
  onKeep,
  onRelease,
  onScene,
}: {
  readonly scene: Scene;
  readonly width: Width;
  /** An agent is asking for control. */
  readonly requested: boolean;
  readonly pageSize: PageSize;
  readonly darkPage: boolean;
  readonly onAllow: () => void;
  readonly onKeep: () => void;
  readonly onRelease: () => void;
  readonly onScene: (scene: Scene) => void;
}) {
  const [page] = useState(() => new FakePage());
  const [live, setLive] = useState<BrowserStreamStateMessage | null>(null);
  const [fit, setFit] = useState(true);
  const [scale, setScale] = useState(1);
  const [menu, setMenu] = useState<ContextMenuPoint | null>(null);
  const [prompt, setPrompt] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const [pointer, setPointer] = useState<AgentPointer | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const pageInputRef = useRef<HTMLTextAreaElement | null>(null);

  const agent = scene === 'starting' || scene === 'working';
  const starting = scene === 'starting';

  const device = useBrowserDevice({ viewport: live?.viewport ?? null, apply: page.setDevice });

  useEffect(() => {
    if (scene !== 'working') return;
    const step = () => page.agentStep(setPointer);
    const timer = window.setInterval(step, 1_600);
    return () => {
      window.clearInterval(timer);
      setPointer(null);
    };
  }, [scene, page]);
  // Works around an app bug this mock turned up: `BrowserView` reads a frame's size in a state updater that can run
  // after `bitmap.close()`, when the size is 0, and then stretches the page. Closing a little later keeps the size.
  useEffect(() => {
    const close = ImageBitmap.prototype.close;
    ImageBitmap.prototype.close = function (this: ImageBitmap) {
      window.setTimeout(() => close.call(this), 500);
    };
    return () => {
      ImageBitmap.prototype.close = close;
    };
  }, []);
  // Only an agent resizes the page, and its size goes when it does.
  useEffect(() => page.setAgentSize(agent ? pageSize : 'pane'), [page, agent, pageSize]);
  useEffect(() => page.setDark(darkPage), [page, darkPage]);
  useEffect(() => setPrompt(null), [scene, width]);

  const take = useCallback(() => onScene('human'), [onScene]);
  const claim = () => {
    if (scene === 'unclaimed') onScene('human');
  };
  const pressPage = (event: PointerEvent<HTMLDivElement>) => {
    if (!agent) {
      claim();
      return;
    }
    if (starting) return;
    const box = event.currentTarget.getBoundingClientRect();
    setPrompt({
      x: Math.min(Math.max(event.clientX - box.left, 100), box.width - 100),
      y: Math.min(event.clientY - box.top, box.height - 60),
    });
  };

  const showRelease = scene === 'human';
  const items: readonly ContextMenuItem[] = [
    ...(showRelease ? [{ label: 'Release control', icon: Hand, onSelect: onRelease }] : []),
    { label: toolbarCopy.copyUrl, icon: Copy, onSelect: noop },
    {
      label: toolbarCopy.deviceSize,
      icon: device.view ? Check : Smartphone,
      disabled: agent,
      onSelect: device.toggle,
    },
    { label: toolbarCopy.devTools, icon: SquareCode, disabled: starting, onSelect: noop },
  ];
  const openMore = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ x: rect.left, y: rect.bottom + 6 });
  };
  return (
    <section
      tabIndex={-1}
      aria-label="Orders"
      className={`@container group relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden rounded-md border bg-elevated/50 outline-none transition-colors duration-ui ease-expo ${
        agent ? 'border-working/45' : requested ? 'border-waiting/50' : 'border-line/20'
      }`}
    >
      <div className="relative z-20 flex-none border-b border-line/15">
        <div className="flex min-h-9 items-center gap-1 py-1 pr-2 pl-3">
          <ToolIconTile tool="browser" />
          <span className="w-1" />
          <span className={agent ? 'hidden items-center gap-1 @[560px]:flex' : 'flex gap-1'}>
            <ToolButton label={toolbarCopy.back} disabled={agent} onClick={noop}>
              <ArrowLeft size={14} />
            </ToolButton>
            <Wide>
              <ToolButton label={toolbarCopy.forward} disabled onClick={noop}>
                <ArrowRight size={14} />
              </ToolButton>
            </Wide>
            <ToolButton
              label={toolbarCopy.reload}
              disabled={agent}
              onClick={() => {
                claim();
                page.reload();
              }}
            >
              <RotateCw size={13} />
            </ToolButton>
          </span>
          {agent ? (
            <>
              <span className="hidden h-6.5 min-w-0 flex-1 items-center rounded-sm border border-line/12 pr-1 pl-2.5 font-mono text-[11.5px] text-fg-subtle @[400px]:flex">
                <span className="min-w-0 flex-1 truncate select-text">
                  <Address url={live?.url ?? PAGE_URL} />
                </span>
                <CopyUrl />
              </span>
              <span className="flex-1 @[400px]:hidden" />
            </>
          ) : (
            <AddressBar
              url={live?.url ?? PAGE_URL}
              inputRef={addressRef}
              onSubmit={() => Promise.resolve(true)}
              onLeave={noop}
              trailing={<CopyUrl />}
            />
          )}
          <Wide>
            <ToolButton
              label={toolbarCopy.deviceSize}
              pressed={device.view !== null}
              disabled={agent}
              onClick={device.toggle}
            >
              <Smartphone size={14} />
            </ToolButton>
          </Wide>
          <Wide>
            <ToolButton label={toolbarCopy.devTools} disabled={starting} onClick={noop}>
              <SquareCode size={14} />
            </ToolButton>
          </Wide>
          {agent ? <AgentStatus starting={starting} /> : null}
          {agent ? <TakeControl disabled={starting} onTake={take} /> : null}
          {showRelease ? (
            <Wide>
              <button
                type="button"
                onClick={onRelease}
                className="h-6 rounded-sm px-2 text-[11.5px] whitespace-nowrap text-fg-subtle transition duration-micro ease-expo hover:bg-tint/8 hover:text-fg"
              >
                Release control
              </button>
            </Wide>
          ) : null}
          <span className="flex flex-none @[560px]:hidden">
            <ToolButton label={toolbarCopy.more} onClick={openMore}>
              <Ellipsis size={14} />
            </ToolButton>
          </span>
          <span aria-hidden className="mx-0.5 h-3.5 w-px flex-none bg-line/30" />
          <PaneActionCluster onSplitRight={noop} onSplitDown={noop} onDelete={noop} />
        </div>
        {device.view ? (
          <div
            inert={agent}
            className={`flex h-8 items-center justify-center border-t border-line/15 px-2 ${agent ? 'opacity-45' : ''}`}
          >
            <DeviceControls
              device={{ ...device, view: device.view }}
              scale={scale}
              fit={fit}
              onToggleFit={() => setFit(!fit)}
            />
          </div>
        ) : null}
        {live?.isLoading ? (
          <span aria-hidden className="command-sweep command-sweep-pinned" />
        ) : null}
      </div>

      <div
        ref={stageRef}
        className="relative flex min-h-0 flex-1 flex-col"
        onPointerDownCapture={pressPage}
      >
        <DeviceStage
          device={device.view}
          fit={fit}
          onResize={device.resize}
          onScaleChange={setScale}
        >
          {(area, overlayHost) => (
            <BrowserView
              targetId="durable:1"
              initialUrl={PAGE_URL}
              interactive={!agent}
              onStateChange={setLive}
              inputRef={pageInputRef}
              pageSize={area}
              overlayHost={overlayHost}
              resolveStreamUrl={page.resolveUrl}
              webSocketFactory={page.connect}
            />
          )}
        </DeviceStage>
        {starting ? (
          <div className="absolute inset-0 z-20 grid place-items-center bg-canvas">
            <p className="text-[12.5px] text-fg-muted">Starting the browser for an agent...</p>
          </div>
        ) : null}
        <AnimatePresence>
          {prompt ? (
            <PagePrompt key="prompt" at={prompt} onTake={take} onClose={() => setPrompt(null)} />
          ) : null}
        </AnimatePresence>
        <AnimatePresence>
          {requested ? <RequestCard key="card" onAllow={onAllow} onKeep={onKeep} /> : null}
        </AnimatePresence>
        {agent ? <EdgeGlow tone="working" /> : requested ? <EdgeGlow tone="waiting" /> : null}
        <AnimatePresence>
          {scene === 'working' && pointer ? (
            <AgentCursor key="cursor" pointer={pointer} stageRef={stageRef} />
          ) : null}
        </AnimatePresence>
      </div>

      <PointContextMenu point={menu} items={items} onClose={() => setMenu(null)} />
    </section>
  );
}

function AgentStatus({ starting }: { readonly starting: boolean }) {
  const label = starting ? 'Starting for agent' : 'Agent in control';
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className="flex h-6 flex-none items-center gap-1.5 rounded-full border border-working/25 bg-working/10 px-2 text-[11.5px] whitespace-nowrap text-fg @[560px]:gap-2 @[560px]:px-2.5"
    >
      <span
        aria-hidden
        className="size-1.75 animate-breathe rounded-full bg-working motion-reduce:animate-none"
      />
      <span className="hidden @[560px]:inline">{label}</span>
      <span className="@[560px]:hidden">Agent</span>
    </span>
  );
}

function TakeControl({
  disabled,
  onTake,
}: {
  readonly disabled: boolean;
  readonly onTake: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={disabled ? 'Available once the browser has started' : undefined}
      onClick={onTake}
      className={`${smallButton} border-blue/32 bg-blue/15 text-fg enabled:hover:bg-blue/25 disabled:opacity-45`}
    >
      Take control
    </button>
  );
}

function PagePrompt({
  at,
  onTake,
  onClose,
}: {
  readonly at: { readonly x: number; readonly y: number };
  readonly onTake: () => void;
  readonly onClose: () => void;
}) {
  useEffect(() => {
    const timer = window.setTimeout(onClose, 4_000);
    return () => window.clearTimeout(timer);
  }, [at, onClose]);
  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={uiTransition}
      onPointerDownCapture={(event) => event.stopPropagation()}
      style={{ left: at.x, top: at.y + 12 }}
      className="absolute z-30 -ml-24 flex w-48 items-center justify-between gap-2 rounded-md border border-line/35 bg-overlay py-1.5 pr-1.5 pl-3 text-[12px] text-fg shadow-soft"
    >
      Agent is driving
      <button
        type="button"
        onClick={onTake}
        className="h-6 rounded-sm border border-blue/32 bg-blue/15 px-2 text-[11.5px] font-medium whitespace-nowrap hover:bg-blue/25"
      >
        Take control
      </button>
    </motion.div>
  );
}

const GLOW = {
  working:
    'shadow-[inset_0_0_36px_color-mix(in_srgb,var(--color-working)_32%,transparent)] animate-[breathe_3.5s_var(--ease-expo)_infinite] motion-reduce:animate-none',
  // Waiting on you holds steady: only an agent at work breathes.
  waiting: 'shadow-[inset_0_0_30px_color-mix(in_srgb,var(--color-waiting)_26%,transparent)]',
} as const;

function EdgeGlow({ tone }: { readonly tone: keyof typeof GLOW }) {
  return <div aria-hidden className={`pointer-events-none absolute inset-0 z-20 ${GLOW[tone]}`} />;
}

function Address({ url }: { readonly url: string }) {
  const parts = addressParts(url);
  return (
    <>
      {parts.before}
      <span className="text-fg-muted">{parts.emphasis}</span>
      {parts.after}
    </>
  );
}

function CopyUrl() {
  return (
    <Wide>
      <ToolButton label={toolbarCopy.copyUrl} onClick={noop}>
        <Copy size={13} />
      </ToolButton>
    </Wide>
  );
}

function Wide({ children }: { readonly children: ReactNode }) {
  return <span className="hidden flex-none items-center gap-1 @[560px]:flex">{children}</span>;
}

/* ── Phase 2: an agent asks for control ──────────────────────────────────────────────────────────────── */

interface Answer {
  readonly onAllow: () => void;
  readonly onKeep: () => void;
}

/** A card over the top of the page, so the page never resizes under your hands. */
function RequestCard(answer: Answer) {
  return (
    <motion.div
      role="region"
      aria-label="Control request"
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -5 }}
      transition={surfaceTransition}
      onPointerDownCapture={(event) => event.stopPropagation()}
      className="absolute inset-x-3 top-3 z-30 mx-auto flex w-fit flex-wrap items-center gap-x-5 gap-y-2 rounded-md border border-waiting/40 bg-overlay py-2 pr-2 pl-3.5 shadow-lift"
    >
      <RequestText />
      <AnswerButtons {...answer} />
    </motion.div>
  );
}

function RequestText() {
  return (
    <span className="flex items-center gap-2.5 text-[12.5px] whitespace-nowrap text-fg">
      <span
        aria-hidden
        className="size-1.75 animate-glow rounded-full bg-waiting motion-reduce:animate-none"
      />
      Agent is requesting control
    </span>
  );
}

function AnswerButtons({ onAllow, onKeep }: Answer) {
  return (
    <span className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={onKeep}
        className={`${smallButton} border-line/40 text-fg-muted hover:border-line/60 hover:text-fg`}
      >
        Keep control
      </button>
      <button
        type="button"
        onClick={onAllow}
        className={`${smallButton} border-blue/32 bg-blue/15 text-fg hover:bg-blue/25`}
      >
        Allow
      </button>
    </span>
  );
}

/* ── Phase 3: the agent's cursor ─────────────────────────────────────────────────────────────────────── */

const GLIDE_S = 0.32;
/** When the glide has all but landed: expo-out covers most of its distance early. */
const LANDS_S = GLIDE_S * 0.55;

/**
 * Drawn over the stream at a fixed size, however far the page itself is scaled down. No accent color: the page underneath
 * can be any color, and the pane already says who is in control. A short, faint wake hints at where a jump came from.
 */
function AgentCursor({
  pointer,
  stageRef,
}: {
  readonly pointer: AgentPointer;
  readonly stageRef: RefObject<HTMLDivElement | null>;
}) {
  const reduced = useReducedMotion() === true;
  const box = useCanvasBox(stageRef);
  const [from, setFrom] = useState<AgentPointer | null>(null);
  const latest = useRef(pointer);
  if (latest.current !== pointer) {
    const previous = latest.current;
    latest.current = pointer;
    setFrom(previous);
  }
  if (!box) return null;
  const at = (point: AgentPointer) => ({
    x: box.left + point.x * box.width,
    y: box.top + point.y * box.height,
  });
  const to = at(pointer);
  const seq = pointer.click?.seq ?? 0;
  return (
    <motion.div
      aria-hidden
      data-agent-cursor
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={uiTransition}
    >
      {!reduced && from ? <Wake key={`wake-${seq}`} from={at(from)} to={to} /> : null}
      {!reduced && pointer.click ? (
        <ClickMark key={`click-${seq}`} button={pointer.click.button} at={to} />
      ) : null}
      <motion.div
        className="absolute top-0 left-0"
        initial={false}
        animate={to}
        transition={reduced ? { duration: 0 } : { duration: GLIDE_S, ease: EASE_EXPO }}
      >
        <motion.div
          // Presses down as it lands, the way a finger would.
          key={seq}
          className="origin-top-left"
          initial={false}
          animate={reduced ? {} : { scale: [1, 1, 0.78, 1] }}
          transition={{ duration: 0.5, times: [0, 0.34, 0.5, 1], ease: 'easeOut' }}
        >
          <InkArrow />
        </motion.div>
      </motion.div>
    </motion.div>
  );
}

// Neutral ink with a pale rim, the same in both themes: it is read against the page, not against Isagi.
const INK = '#0e0f14';
const RIM = '#ffffff';
/** Mid grey, so it shows on dark pages as well as light ones. */
const WAKE = '#80838c';
const WAKE_PX = 28;

/** A plain swept dart: no tail, softly rounded corners, tip exactly on the point. */
function InkArrow() {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      className="-mt-0.5 -ml-0.5 block overflow-visible"
      style={{ filter: 'drop-shadow(0 3px 5px rgb(0 0 0 / 0.28))' }}
    >
      <path
        d="M3.2 3.2 L19.4 9.3 L12 12 L9.3 19.4 Z"
        fill={INK}
        stroke={RIM}
        strokeWidth="3.6"
        strokeLinejoin="round"
        paintOrder="stroke"
      />
      <path
        d="M3.2 3.2 L19.4 9.3 L12 12 L9.3 19.4 Z"
        fill={INK}
        stroke={INK}
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** A hint of direction behind the cursor as it lands: short and faint, never the whole path. */
function Wake({ from, to }: { readonly from: Point; readonly to: Point }) {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (length < WAKE_PX * 2) return null;
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  return (
    <span
      className="absolute"
      style={{
        left: to.x - WAKE_PX,
        top: to.y - 1,
        width: WAKE_PX,
        height: 2,
        transformOrigin: '100% 50%',
        transform: `rotate(${angle}rad)`,
      }}
    >
      <motion.span
        className="block size-full origin-right"
        style={{
          background: `linear-gradient(to right, transparent, ${WAKE})`,
          clipPath: 'polygon(0 50%, 100% 0, 100% 100%)',
        }}
        initial={{ opacity: 0, scaleX: 1 }}
        animate={{ opacity: [0, 0.3, 0], scaleX: [1, 1, 0] }}
        transition={{ duration: 0.34, delay: 0.06, times: [0, 0.25, 1], ease: 'easeOut' }}
      />
    </span>
  );
}

/** Left: one thin ring. Right: a ring that splits in two, so the count tells them apart, not a color. */
function ClickMark({ button, at }: { readonly button: 'left' | 'right'; readonly at: Point }) {
  const sizes = button === 'left' ? [38] : [30, 54];
  return sizes.map((size, index) => (
    <motion.span
      key={size}
      data-click={button}
      className="absolute rounded-full"
      style={{
        left: at.x - size / 2,
        top: at.y - size / 2,
        width: size,
        height: size,
        border: `1.5px solid ${INK}`,
        boxShadow: `0 0 0 1px ${RIM}, inset 0 0 0 1px ${RIM}`,
      }}
      initial={{ opacity: 0, scale: 0.25 }}
      animate={{ opacity: [0, 0.9, 0], scale: [0.25, 0.8, 1] }}
      transition={{
        duration: 0.6,
        delay: LANDS_S + index * 0.07,
        ease: 'easeOut',
        times: [0, 0.35, 1],
      }}
    />
  ));
}

/** Where the page is drawn inside the stage. The real overlay will sit in the canvas's own box and not need this. */
function useCanvasBox(stageRef: RefObject<HTMLDivElement | null>) {
  const [box, setBox] = useState<{
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  useEffect(() => {
    const stage = stageRef.current;
    const canvas = stage?.querySelector('canvas');
    if (!stage || !canvas) return;
    const read = () => {
      const outer = stage.getBoundingClientRect();
      const inner = canvas.getBoundingClientRect();
      setBox({
        left: inner.left - outer.left,
        top: inner.top - outer.top,
        width: inner.width,
        height: inner.height,
      });
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(stage);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [stageRef]);
  return box;
}
