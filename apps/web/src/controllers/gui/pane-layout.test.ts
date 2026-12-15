import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  clampInlineSidebarWidth,
  guiPaneLayout,
  narrowPaneWidth,
  overviewFitWidth,
  sidebarOverlayWidth,
  sidebarWidthRange,
} from './pane-layout.js';

describe('guiPaneLayout', () => {
  test('stays conservative before the first pane measurement', () => {
    assert.deepEqual(guiPaneLayout(null), {
      narrow: false,
      sidebarOverlay: false,
      overviewFits: false,
    });
  });

  test('classifies compact, split-screen overlay, wide inline, and full-gutter widths', () => {
    assert.deepEqual(guiPaneLayout(narrowPaneWidth), {
      narrow: true,
      sidebarOverlay: true,
      overviewFits: false,
    });
    assert.deepEqual(guiPaneLayout(narrowPaneWidth + 1), {
      narrow: false,
      sidebarOverlay: true,
      overviewFits: false,
    });
    assert.deepEqual(guiPaneLayout(sidebarOverlayWidth), {
      narrow: false,
      sidebarOverlay: true,
      overviewFits: false,
    });
    assert.deepEqual(guiPaneLayout(sidebarOverlayWidth + 1), {
      narrow: false,
      sidebarOverlay: false,
      overviewFits: false,
    });
    assert.deepEqual(guiPaneLayout(overviewFitWidth - 1), {
      narrow: false,
      sidebarOverlay: false,
      overviewFits: false,
    });
    assert.deepEqual(guiPaneLayout(overviewFitWidth), {
      narrow: false,
      sidebarOverlay: false,
      overviewFits: true,
    });
  });
});

describe('clampInlineSidebarWidth', () => {
  test('clamps to configured min/max when the pane has plenty of room', () => {
    assert.equal(clampInlineSidebarWidth(200, 1400), sidebarWidthRange.min);
    assert.equal(clampInlineSidebarWidth(800, 1400), sidebarWidthRange.max);
    assert.equal(clampInlineSidebarWidth(500, 1400), 500);
  });

  test('caps inline sidebar width so the chat column keeps at least minInlineChatWidth', () => {
    // 950px pane - 460px min chat - 5px resizer = 485px max sidebar width.
    assert.equal(clampInlineSidebarWidth(640, 950), 485);
    assert.equal(clampInlineSidebarWidth(440, 950), 440);
    // Never drops below sidebarWidthRange.min even if called near the threshold.
    assert.equal(clampInlineSidebarWidth(440, 700), sidebarWidthRange.min);
  });
});
