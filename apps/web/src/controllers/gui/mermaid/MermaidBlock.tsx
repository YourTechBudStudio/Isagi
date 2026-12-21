import {
  AlertCircle,
  Check,
  Code2,
  Copy,
  Expand,
  Scan,
  Shrink,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { AnimatePresence, useReducedMotion } from 'motion/react';
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { chatMessageActionsCopy, mermaidDiagramCopy } from '../../../copy/chat.js';
import type { ClipboardCopyState } from '../../../hooks/clipboard-copy.js';
import { useClipboardCopy } from '../../../hooks/useClipboardCopy.js';
import { useDocumentTheme } from '../../../lib/appearance/theme.js';
import type { MermaidBlockSpec } from '../../../lib/chat/markdown.js';
import { MermaidFullView } from './MermaidFullView.js';
import { mountIdOf, type RenderedDiagram, renderMermaid, withMountId } from './render.js';
import { type Readout, type Start, useDiagramView } from './useDiagramView.js';
import { PAD, type Point, type Size, type View, visibleRegion, ZOOM_STEP } from './view.js';

const INLINE_MIN_HEIGHT = 180;
const INLINE_MAX_HEIGHT = 400;
const INLINE_MAX_HEIGHT_NARROW = 320;
const NARROW_PX = 480;
const MAP_BOX: Size = { width: 144, height: 96 };
const MAP_BOX_NARROW: Size = { width: 108, height: 74 };
const HINT_MS = 1300;

const zoomModifier = () =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

function compactErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ?? 'Invalid Mermaid syntax';
}

type RenderState =
  | { readonly kind: 'rendering' }
  | { readonly kind: 'rendered'; readonly diagram: RenderedDiagram }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * Interactive Mermaid block for Isagi Markdown (Floating HUD style).
 *
 * Handles streaming fences (raw source + `.command-sweep`), async lazy-loaded Mermaid rendering,
 * syntax-error fallback (calm amber bar + source), Source ↔ Preview toggle, and full pan/zoom +
 * minimap + full-view modal.
 */
export function MermaidBlock({ spec }: { readonly spec: MermaidBlockSpec }) {
  const theme = useDocumentTheme();
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const [renderState, setRenderState] = useState<RenderState>({ kind: 'rendering' });
  const { state: copyState, copy } = useClipboardCopy();
  const copySource = useCallback(() => copy(spec.source), [copy, spec.source]);

  useEffect(() => {
    if (!spec.complete) return;
    let cancelled = false;
    setRenderState((prev) => (prev.kind === 'rendered' ? prev : { kind: 'rendering' }));
    void renderMermaid(spec.source, theme).then(
      (diagram) => {
        if (!cancelled) setRenderState({ kind: 'rendered', diagram });
      },
      (error: unknown) => {
        if (!cancelled) setRenderState({ kind: 'failed', message: compactErrorMessage(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [spec.source, spec.complete, theme]);

  if (!spec.complete) {
    return (
      <div className="code-block mermaid-block">
        <div className="code-head">
          <span className="mermaid-code-head-left">
            <span>{mermaidDiagramCopy.badge}</span>
            <span className="mermaid-streaming-status">
              <i className="mermaid-streaming-dot" aria-hidden="true" />
              {mermaidDiagramCopy.writing}
            </span>
          </span>
        </div>
        <div className="command-sweep" aria-hidden="true" />
        <pre>
          <code>{spec.source}</code>
        </pre>
      </div>
    );
  }

  if (renderState.kind === 'failed') {
    return (
      <div className="code-block mermaid-block">
        <div className="code-head">
          <span>{mermaidDiagramCopy.badge}</span>
          <CopySourceButton state={copyState} onCopy={copySource} />
        </div>
        <div className="mermaid-error-bar" role="status">
          <strong>{mermaidDiagramCopy.renderFailedLabel}</strong>
          <span>
            <code>{renderState.message}</code> — {mermaidDiagramCopy.renderFailedFallback}
          </span>
        </div>
        <pre>
          <code>{spec.source}</code>
        </pre>
      </div>
    );
  }

  if (mode === 'source') {
    return (
      <div className="code-block mermaid-block">
        <div className="code-head">
          <span>{mermaidDiagramCopy.badge}</span>
          <div className="mermaid-code-head-actions">
            <div className="mermaid-seg" role="group" aria-label={mermaidDiagramCopy.toolbarLabel}>
              <button type="button" aria-pressed="false" onClick={() => setMode('preview')}>
                {mermaidDiagramCopy.preview}
              </button>
              <button type="button" aria-pressed="true" onClick={() => setMode('source')}>
                {mermaidDiagramCopy.source}
              </button>
            </div>
            <CopySourceButton state={copyState} onCopy={copySource} />
          </div>
        </div>
        <pre>
          <code>{spec.source}</code>
        </pre>
      </div>
    );
  }

  if (renderState.kind === 'rendering') {
    return (
      <div
        className="mermaid-card mermaid-block mermaid-card-loading"
        role="status"
        aria-busy="true"
      >
        <div className="command-sweep" aria-hidden="true" />
        <span className="mermaid-hud-badge">{mermaidDiagramCopy.badge}</span>
        <div className="mermaid-loading-body">
          <span className="mermaid-streaming-status">
            <i className="mermaid-streaming-dot" aria-hidden="true" />
            {mermaidDiagramCopy.rendering}
          </span>
        </div>
      </div>
    );
  }

  return (
    <DiagramCanvas
      diagram={renderState.diagram}
      place="inline"
      copyState={copyState}
      onCopySource={copySource}
      onShowSource={() => setMode('source')}
    />
  );
}

function CopySourceButton({
  state,
  onCopy,
}: {
  readonly state: ClipboardCopyState;
  readonly onCopy?: (() => void) | undefined;
}) {
  const label =
    state === 'copied'
      ? chatMessageActionsCopy.copied
      : state === 'failed'
        ? mermaidDiagramCopy.copyFailed
        : mermaidDiagramCopy.copySource;
  return (
    <button
      type="button"
      className="mermaid-icon-btn"
      aria-label={label}
      title={label}
      data-copy-state={state === 'idle' ? undefined : state}
      onClick={onCopy}
    >
      {state === 'copied' ? (
        <Check size={14} strokeWidth={1.8} aria-hidden="true" />
      ) : state === 'failed' ? (
        <AlertCircle size={14} strokeWidth={1.8} aria-hidden="true" />
      ) : (
        <Copy size={14} strokeWidth={1.6} aria-hidden="true" />
      )}
    </button>
  );
}

function ZoomControls({
  readout,
  iconSize,
  showFitLabel,
  onZoomOut,
  onZoomIn,
  onFit,
}: {
  readonly readout: Readout;
  readonly iconSize: number;
  readonly showFitLabel: boolean;
  readonly onZoomOut: () => void;
  readonly onZoomIn: () => void;
  readonly onFit: () => void;
}) {
  return (
    <>
      <button
        type="button"
        className="mermaid-icon-btn"
        aria-label={mermaidDiagramCopy.zoomOut}
        title={mermaidDiagramCopy.zoomOut}
        disabled={readout.atFit}
        onClick={onZoomOut}
      >
        <ZoomOut size={iconSize} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <span className="mermaid-zoom-readout">{readout.percent}%</span>
      <button
        type="button"
        className="mermaid-icon-btn"
        aria-label={mermaidDiagramCopy.zoomIn}
        title={mermaidDiagramCopy.zoomIn}
        disabled={readout.atMax}
        onClick={onZoomIn}
      >
        <ZoomIn size={iconSize} strokeWidth={1.8} aria-hidden="true" />
      </button>
      <span aria-hidden="true" className="mermaid-sep-v" />
      <button
        type="button"
        className="mermaid-icon-btn"
        aria-label={mermaidDiagramCopy.fitAll}
        title={mermaidDiagramCopy.fitAll}
        onClick={onFit}
      >
        <Scan size={iconSize} strokeWidth={1.8} aria-hidden="true" />
        {showFitLabel ? <span>{mermaidDiagramCopy.fitAll}</span> : null}
      </button>
    </>
  );
}

function DiagramMap({
  shown,
  content,
  mapScale,
  mapSvg,
  mapCanvasRef,
  mapRectRef,
  onCentreOn,
}: {
  readonly shown: boolean;
  readonly content: Size;
  readonly mapScale: number;
  readonly mapSvg: string;
  readonly mapCanvasRef: RefObject<HTMLDivElement | null>;
  readonly mapRectRef: RefObject<HTMLDivElement | null>;
  readonly onCentreOn: (point: Point, animate: boolean) => void;
}) {
  const dragRef = useRef(false);
  const toPoint = (event: ReactPointerEvent<HTMLDivElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / mapScale,
      y: (event.clientY - rect.top) / mapScale,
    };
  };

  return (
    <div aria-hidden="true" data-shown={shown || undefined} className="mermaid-map">
      <div
        ref={mapCanvasRef}
        className="mermaid-map-inner"
        style={{ width: content.width * mapScale, height: content.height * mapScale }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture?.(event.pointerId);
          dragRef.current = true;
          onCentreOn(toPoint(event), true);
        }}
        onPointerMove={(event) => {
          if (dragRef.current) onCentreOn(toPoint(event), false);
        }}
        onPointerUp={() => {
          dragRef.current = false;
        }}
        onPointerCancel={() => {
          dragRef.current = false;
        }}
      >
        <div className="mermaid-map-svg" dangerouslySetInnerHTML={{ __html: mapSvg }} />
        <div ref={mapRectRef} className="mermaid-map-rect" />
      </div>
    </div>
  );
}

function DiagramCanvas({
  diagram,
  place,
  start = null,
  copyState = 'idle',
  onCopySource,
  onShowSource,
  onExit,
}: {
  readonly diagram: RenderedDiagram;
  readonly place: 'inline' | 'full';
  readonly start?: Start;
  readonly copyState?: ClipboardCopyState;
  readonly onCopySource?: () => void;
  readonly onShowSource?: () => void;
  readonly onExit?: () => void;
}) {
  const reducedMotion = useReducedMotion() ?? false;
  const mountId = mountIdOf(useId());
  const svg = useMemo(
    () => withMountId(diagram.svg, diagram.renderId, mountId),
    [diagram, mountId],
  );
  const mapSvg = useMemo(
    () => withMountId(diagram.svg, diagram.renderId, `${mountId}-map`),
    [diagram, mountId],
  );
  const content = diagram.size;

  const frameRef = useRef<HTMLDivElement>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  useLayoutEffect(() => {
    const el = frameRef.current;
    if (el === null) return;
    const sync = () => setFrameWidth(el.clientWidth);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const narrow = frameWidth > 0 && frameWidth < NARROW_PX;
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const mapCanvasRef = useRef<HTMLDivElement>(null);
  const mapRectRef = useRef<HTMLDivElement>(null);

  const mapBox = narrow ? MAP_BOX_NARROW : MAP_BOX;
  const mapScale = Math.min(mapBox.width / content.width, mapBox.height / content.height);
  const mapScaleRef = useRef(mapScale);
  mapScaleRef.current = mapScale;

  const [hint, setHint] = useState(false);
  const hintTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(hintTimer.current), []);

  const [full, setFull] = useState<{ readonly start: Start } | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const view = useDiagramView({
    viewport: viewportRef,
    stage: stageRef,
    content,
    start,
    reducedMotion,
    wheel: place === 'inline' ? 'page' : 'zoom',
    onPageWheel: () => {
      setHint(true);
      window.clearTimeout(hintTimer.current);
      hintTimer.current = window.setTimeout(() => setHint(false), HINT_MS);
    },
    onFrame: (current: View, box: Size) => {
      const rect = mapRectRef.current;
      if (rect !== null) {
        const k = mapScaleRef.current;
        const region = visibleRegion(current, content, box);
        rect.style.transform = `translate(${region.x * k}px, ${region.y * k}px)`;
        rect.style.width = `${Math.max(6, region.width * k)}px`;
        rect.style.height = `${Math.max(6, region.height * k)}px`;
      }
      const el = viewportRef.current;
      if (el !== null) {
        el.style.setProperty('--grid-size', `${Math.max(10, 22 * current.scale)}px`);
        el.style.setProperty('--grid-x', `${current.x}px`);
        el.style.setProperty('--grid-y', `${current.y}px`);
      }
    },
  });
  const { readout } = view;

  // Keep SVG at its intrinsic pixel size so `stageRef` handles scaling cleanly.
  useLayoutEffect(() => {
    const el = stageRef.current?.querySelector('svg');
    if (el === null || el === undefined) return;
    el.setAttribute('width', String(content.width));
    el.setAttribute('height', String(content.height));
    el.style.maxWidth = 'none';
  }, [svg, content]);

  useLayoutEffect(() => {
    const el = mapCanvasRef.current?.querySelector('svg');
    if (el === null || el === undefined) return;
    el.setAttribute('width', String(content.width * mapScale));
    el.setAttribute('height', String(content.height * mapScale));
    el.style.maxWidth = 'none';
  }, [mapSvg, content, mapScale]);

  const openFull = useCallback(() => {
    if (place === 'full') {
      onExit?.();
      return;
    }
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFull({ start: view.startHere() });
  }, [place, onExit, view]);

  const closeFull = useCallback(() => {
    setFull(null);
    openerRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (el === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== el || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== 'f' && event.key !== 'F') return;
      event.preventDefault();
      openFull();
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [openFull]);

  const viewportAndMap = (
    <>
      <div
        ref={viewportRef}
        tabIndex={0}
        role="group"
        aria-roledescription="diagram"
        aria-label={mermaidDiagramCopy.viewportAriaLabel(place === 'full')}
        className={`mermaid-viewport mermaid-grid${place === 'inline' ? ' mermaid-viewport-inline' : ''}`}
      >
        <div ref={stageRef} className="mermaid-stage" dangerouslySetInnerHTML={{ __html: svg }} />
      </div>
      <DiagramMap
        shown={readout.overflow}
        content={content}
        mapScale={mapScale}
        mapSvg={mapSvg}
        mapCanvasRef={mapCanvasRef}
        mapRectRef={mapRectRef}
        onCentreOn={view.centreOn}
      />
    </>
  );

  if (place === 'full') {
    return (
      <div ref={frameRef} className="mermaid-full-body">
        <div className="mermaid-full-stage-wrap">{viewportAndMap}</div>
        <div
          role="toolbar"
          aria-label={mermaidDiagramCopy.toolbarLabel}
          className="mermaid-full-foot"
        >
          <ZoomControls
            readout={readout}
            iconSize={15}
            showFitLabel={!narrow}
            onZoomOut={() => view.zoomBy(1 / ZOOM_STEP)}
            onZoomIn={() => view.zoomBy(ZOOM_STEP)}
            onFit={view.fit}
          />
          <span className="mermaid-full-hint">{mermaidDiagramCopy.fullViewHint}</span>
          <button
            type="button"
            className="mermaid-icon-btn"
            aria-label={mermaidDiagramCopy.exitFullView}
            title={mermaidDiagramCopy.exitFullView}
            onClick={openFull}
          >
            <Shrink size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  const inlineHeight = Math.round(
    Math.min(
      narrow ? INLINE_MAX_HEIGHT_NARROW : INLINE_MAX_HEIGHT,
      Math.max(
        INLINE_MIN_HEIGHT,
        content.height * Math.min(1, Math.max(1, (frameWidth || 640) - 2 * PAD) / content.width) +
          2 * PAD,
      ),
    ),
  );

  return (
    <>
      <div
        ref={frameRef}
        className="mermaid-card mermaid-block"
        data-zoomed={readout.overflow || undefined}
      >
        <div className="mermaid-viewport-wrap" style={{ height: inlineHeight }}>
          {viewportAndMap}

          <span className="mermaid-hud-badge" aria-hidden="true">
            {mermaidDiagramCopy.badge}
          </span>

          <div className="mermaid-hud mermaid-hud-tr">
            <button
              type="button"
              className="mermaid-icon-btn"
              aria-label={mermaidDiagramCopy.viewSource}
              title={mermaidDiagramCopy.viewSource}
              onClick={onShowSource}
            >
              <Code2 size={14} strokeWidth={1.8} aria-hidden="true" />
              {!narrow ? <span>{mermaidDiagramCopy.source}</span> : null}
            </button>
            <CopySourceButton state={copyState} onCopy={onCopySource} />
            <button
              type="button"
              className="mermaid-icon-btn"
              aria-label={mermaidDiagramCopy.fullView}
              title={mermaidDiagramCopy.fullView}
              onClick={openFull}
            >
              <Expand size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>

          <div
            className="mermaid-hud mermaid-hud-bl"
            role="toolbar"
            aria-label={mermaidDiagramCopy.toolbarLabel}
          >
            <ZoomControls
              readout={readout}
              iconSize={14}
              showFitLabel={false}
              onZoomOut={() => view.zoomBy(1 / ZOOM_STEP)}
              onZoomIn={() => view.zoomBy(ZOOM_STEP)}
              onFit={view.fit}
            />
          </div>

          <span aria-hidden="true" data-shown={hint || undefined} className="mermaid-hint">
            {mermaidDiagramCopy.scrollZoomHint(zoomModifier())}
          </span>
        </div>
      </div>

      <AnimatePresence>
        {full !== null ? (
          <MermaidFullView key="mermaid-full" onClose={closeFull}>
            <DiagramCanvas diagram={diagram} place="full" start={full.start} onExit={closeFull} />
          </MermaidFullView>
        ) : null}
      </AnimatePresence>
    </>
  );
}
