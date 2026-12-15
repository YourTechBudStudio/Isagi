/**
 * Responsive layout breakpoints for a Chat UI pane, derived from the pane's actual column geometry
 * (measured on `.pane-split`, which holds the chat column and the right activity sidebar).
 */

/**
 * At or below this width the pane takes its compact layout (pane action cluster lifted clear of
 * the composer deck, compact plan reader/strip, tighter empty stage).
 */
export const narrowPaneWidth = 540;

/** The inline sidebar's width range while the pane is wide enough for a side-by-side split. */
export const sidebarWidthRange = { min: 300, max: 640, initial: 440 } as const;

/** Minimum chat column width kept alongside an inline right sidebar so the transcript stays readable. */
export const minInlineChatWidth = 460;
const splitResizerWidth = 5;

/**
 * At or below this pane width the right sidebar opens as an overlay sheet over a scrim instead of
 * pushing the chat column inline (`440px` default sidebar + `5px` resizer + `460px` chat = `905px`).
 * Keeps split-screen panes usable when inspecting a sub-agent, background shell, workflow, or artifact.
 */
export const sidebarOverlayWidth =
  sidebarWidthRange.initial + splitResizerWidth + minInlineChatWidth;

/**
 * Minimum pane width where the floating Overview panel (`236px` wide, `14px` from the right edge)
 * sits cleanly in the right gutter beside the centered `960px` transcript measure (`--chat-measure`)
 * with at least `12px` of breathing room and zero text overlap:
 * `960 + 2 * (236 + 14 + 12) = 1484px`.
 */
const chatMeasureWidth = 960;
const overviewWidth = 236;
const overviewRightInset = 14;
const overviewGutterGap = 12;
export const overviewFitWidth =
  chatMeasureWidth + 2 * (overviewWidth + overviewRightInset + overviewGutterGap);

export interface GuiPaneLayout {
  /** Compact pane layout (`<= 540px`). */
  readonly narrow: boolean;
  /** Right sidebar renders as an overlay sheet over a scrim instead of pushing the chat (`<= sidebarOverlayWidth`). */
  readonly sidebarOverlay: boolean;
  /** True when the Overview panel fits in the right gutter without overlapping chat text (`>= 1484px`). */
  readonly overviewFits: boolean;
}

export function guiPaneLayout(paneWidth: number | null): GuiPaneLayout {
  if (paneWidth === null) {
    // Before the first measurement, stay conservative so split/smaller panes never flash Overview
    // over the transcript and wide panes never flash compact narrow rules.
    return { narrow: false, sidebarOverlay: false, overviewFits: false };
  }
  return {
    narrow: paneWidth <= narrowPaneWidth,
    sidebarOverlay: paneWidth <= sidebarOverlayWidth,
    overviewFits: paneWidth >= overviewFitWidth,
  };
}

/**
 * Clamps an inline sidebar width to its configured `[min, max]` range while also keeping at least
 * `minInlineChatWidth` for the chat column when `paneWidth` is known.
 */
export function clampInlineSidebarWidth(requested: number, paneWidth: number | null): number {
  const maxForPane =
    paneWidth === null
      ? sidebarWidthRange.max
      : Math.min(
          sidebarWidthRange.max,
          Math.max(sidebarWidthRange.min, paneWidth - minInlineChatWidth - splitResizerWidth),
        );
  return Math.max(sidebarWidthRange.min, Math.min(maxForPane, requested));
}
