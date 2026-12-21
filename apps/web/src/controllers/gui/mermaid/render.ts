/**
 * Lazy-loaded, theme-aware Mermaid SVG renderer for Isagi Markdown.
 *
 * Reads Catppuccin Macchiato / Latte tokens straight from `styles.css` (`getComputedStyle` on
 * `document.documentElement`) so theme colors stay single-sourced. Renders serialize through one
 * queue because Mermaid's configuration is global, and results cache by `(theme, source)` so
 * re-mounts and Source ↔ Preview toggles are instant.
 */
import type { AppearanceTheme } from '@isagi/shared/contracts';

import { intrinsicSizeOf, type Size } from './view.js';

const RENDER_ID_PREFIX = 'isagimmd-';
const MAX_CACHE_ENTRIES = 64;

let nextRenderSeq = 0;

/** A rendered Mermaid diagram: SVG markup scoped under `renderId` and its intrinsic size. */
export interface RenderedDiagram {
  readonly svg: string;
  readonly renderId: string;
  readonly size: Size;
}

const cache = new Map<string, RenderedDiagram>();

function parseHex(hex: string): readonly [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function mixHex(base: string, tint: string, ratio: number): string {
  const a = parseHex(base);
  const b = parseHex(tint);
  if (a === null || b === null) return base;
  const channel = (i: 0 | 1 | 2) =>
    Math.round(a[i] + (b[i] - a[i]) * ratio)
      .toString(16)
      .padStart(2, '0');
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

/** Reads Isagi's active CSS tokens and maps them to Mermaid's `base` theme variables. */
function readThemeVariables(theme: AppearanceTheme) {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim();
  const canvas = token('--color-canvas');
  const subtle = token('--color-subtle');
  const elevated = token('--color-elevated');
  const overlay = token('--color-overlay');
  const line = token('--color-line');
  const scrim = token('--color-scrim');
  const fg = token('--color-fg');
  const fgMuted = token('--color-fg-muted');
  const blue = token('--color-blue');
  const violet = token('--color-violet');

  return {
    darkMode: theme === 'dark',
    background: 'transparent',
    fontSize: '14px',
    primaryColor: elevated,
    primaryTextColor: fg,
    primaryBorderColor: blue,
    secondaryColor: subtle,
    tertiaryColor: canvas,
    lineColor: fgMuted,
    textColor: fg,
    actorBkg: elevated,
    actorBorder: blue,
    actorTextColor: fg,
    actorLineColor: line,
    signalColor: fgMuted,
    signalTextColor: fg,
    labelBoxBkgColor: subtle,
    labelBoxBorderColor: line,
    labelTextColor: fg,
    edgeLabelBackground: canvas,
    loopTextColor: fgMuted,
    noteBkgColor: mixHex(canvas, violet, 0.14),
    noteTextColor: fg,
    noteBorderColor: violet,
    activationBkgColor: overlay,
    activationBorderColor: violet,
    sequenceNumberColor: scrim,
  };
}

/** Mermaid is large; load it on the first diagram and clear on failure so a later render can retry. */
const loadMermaid = () => import('mermaid').then(({ default: api }) => api);

let mermaidPromise: ReturnType<typeof loadMermaid> | undefined;
let queue: Promise<unknown> = Promise.resolve();

/**
 * Renders Mermaid source to SVG in the active `theme`. Rejects with Mermaid's parse error when the
 * source is invalid.
 */
export function renderMermaid(source: string, theme: AppearanceTheme): Promise<RenderedDiagram> {
  const cacheKey = `${theme}\0${source}`;
  const hit = cache.get(cacheKey);
  if (hit !== undefined) {
    // Refresh LRU order.
    cache.delete(cacheKey);
    cache.set(cacheKey, hit);
    return Promise.resolve(hit);
  }

  mermaidPromise ??= loadMermaid().catch((error: unknown) => {
    mermaidPromise = undefined;
    throw error;
  });
  const loaded = mermaidPromise;
  const renderId = `${RENDER_ID_PREFIX}${++nextRenderSeq}`;

  const rendered = queue.then(async () => {
    const again = cache.get(cacheKey);
    if (again !== undefined) return again;

    const api = await loaded;
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      sequence: { mirrorActors: false },
      theme: 'base',
      fontFamily: "'Source Sans 3 Variable', ui-sans-serif, system-ui, sans-serif",
      themeVariables: readThemeVariables(theme),
    });
    try {
      const { svg } = await api.render(renderId, source);
      const result: RenderedDiagram = { svg, renderId, size: intrinsicSizeOf(svg) };
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, result);
      return result;
    } finally {
      // A failed render can leave scratch nodes in the DOM.
      document.getElementById(renderId)?.remove();
      document.getElementById(`d${renderId}`)?.remove();
    }
  });
  queue = rendered.catch(() => undefined);
  return rendered;
}

/**
 * Rewrites Mermaid's scoped IDs (`#id …` and `url(#id_…)`) to a per-mount ID so two copies of the
 * same diagram (inline canvas, minimap, full view) never share marker or style IDs.
 */
export const withMountId = (svg: string, renderId: string, mountId: string): string =>
  svg.replaceAll(renderId, mountId);

/** Reduces React's `useId` into characters safe for SVG IDs and CSS selectors. */
export const mountIdOf = (reactId: string): string =>
  `isagimmd-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
