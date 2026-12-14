import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { capabilities, snapshot } from '../../lib/chat/test-support.js';
import { effortBars } from './composer-logic.js';
import { ComposerControls, type ComposerControlsProps } from './ComposerControls.js';

const noop = () => undefined;

const render = (overrides: Partial<ComposerControlsProps> = {}) => {
  const base = snapshot();
  return renderToStaticMarkup(
    <ComposerControls
      harnessName="Claude"
      capabilities={base.capabilities}
      settings={base.settings}
      context={null}
      sessionCostUsd={null}
      cacheHitRate={null}
      busy={false}
      disabled={false}
      onModel={noop}
      onEffort={noop}
      onApprovalMode={noop}
      onPlan={noop}
      {...overrides}
    />,
  );
};

describe('ComposerControls', () => {
  test('the pills read the harness report: model, effort and approval mode', () => {
    const markup = render();
    assert.match(markup, />Opus</);
    assert.match(markup, />Medium</);
    assert.match(markup, />Ask</);
    assert.match(markup, /data-tone="safe"/);
    assert.match(markup, /data-lvl="medium"/);
  });

  test('nothing animates on load', () => {
    const markup = render();
    assert.doesNotMatch(markup, /bars rise/);
    assert.doesNotMatch(markup, /mode-dot pop/);
    assert.doesNotMatch(markup, /model-name roll/);
  });

  test('a pending mode shows its own label, tone and when it applies', () => {
    const base = snapshot();
    const markup = render({
      busy: true,
      capabilities: capabilities({
        approvalModes: [
          ...base.capabilities.approvalModes,
          {
            id: 'bypass',
            label: 'Bypass',
            description: 'Runs everything without asking.',
            tone: 'danger',
            applies: 'relaunch',
            isHarnessDefault: false,
            available: true,
            disabledReason: null,
          },
        ],
      }),
      settings: { ...base.settings, pendingApprovalMode: 'bypass' },
    });
    assert.match(markup, />Bypass</);
    assert.match(markup, /data-pending="true"/);
    assert.match(markup, /after this turn · relaunch/);
  });

  test('without approval modes or Plan the pills are absent, not invented', () => {
    const markup = render({
      capabilities: capabilities({ approvalModes: [], plan: { supported: false, applies: 'now' } }),
    });
    assert.doesNotMatch(markup, /mode-pill/);
    assert.doesNotMatch(markup, /plan-chip/);
  });

  test('a pending Plan says next turn', () => {
    const base = snapshot();
    const markup = render({ settings: { ...base.settings, pendingPlan: true } });
    assert.match(markup, /aria-pressed="true"/);
    assert.match(markup, /· next turn/);
  });

  test('the context ring shows the window share', () => {
    const markup = render({
      context: {
        usedTokens: 50_000,
        maxTokens: 200_000,
        percentage: 25,
        autoCompactAtPercent: 80,
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
      },
    });
    assert.match(markup, />25%</);
  });
});

test('effortBars places an effort on the model’s own scale', () => {
  assert.equal(effortBars('low', ['low', 'medium', 'high']), 'low');
  assert.equal(effortBars('high', ['low', 'medium', 'high']), 'high');
  assert.equal(effortBars('max', ['low', 'medium', 'high', 'max']), 'max');
  assert.equal(effortBars(null, []), 'medium');
});
