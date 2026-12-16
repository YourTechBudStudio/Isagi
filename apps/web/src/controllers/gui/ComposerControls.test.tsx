import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { capabilities, snapshot } from '../../lib/chat/test-support.js';
import { cycleEffort, effortBars, effortScale } from './composer-logic.js';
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
      open={null}
      onOpenChange={noop}
      onModel={noop}
      onEffort={noop}
      onApprovalMode={noop}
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

  test('without approval modes the mode pill is absent, not invented', () => {
    const markup = render({
      capabilities: capabilities({ approvalModes: [], plan: { supported: false, applies: 'now' } }),
    });
    assert.doesNotMatch(markup, /mode-pill/);
  });

  test('a pending Plan toggle shows a next-turn whisper on the mode pill', () => {
    const base = snapshot();
    const turningOn = render({ settings: { ...base.settings, plan: false, pendingPlan: true } });
    assert.match(turningOn, /Plan next turn/);
    assert.doesNotMatch(turningOn, /data-pending="true"/);

    const turningOff = render({ settings: { ...base.settings, plan: true, pendingPlan: false } });
    assert.match(turningOff, /Plan off next turn/);
    assert.match(turningOff, /data-plan="true"/);

    const cancelled = render({ settings: { ...base.settings, plan: false, pendingPlan: false } });
    assert.doesNotMatch(cancelled, /mode-when/);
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

  test('open="model" renders the model and reasoning selector open', () => {
    const markup = render({ open: 'model' });
    assert.match(markup, /role="dialog" aria-label="Model and reasoning selector"/);
    assert.match(markup, /aria-expanded="true"/);
  });

  test('model pill advertises the effort shortcut only when multiple efforts exist', () => {
    assert.match(render(), /title="Shift\+↑ \/ Shift\+↓ in composer to cycle effort"/);
    const singleEffort = render({
      capabilities: capabilities({
        models: [
          {
            id: 'opus',
            displayName: 'Opus',
            supportedEfforts: ['medium'],
            defaultEffort: 'medium',
            supportsImages: true,
          },
        ],
      }),
    });
    assert.doesNotMatch(singleEffort, /Shift\+↑/);
  });
});

test('effortScale resolves the active model, its supported efforts, and effective effort', () => {
  const base = snapshot();
  const resolved = effortScale(base.capabilities, base.settings);
  assert.equal(resolved.model?.id, 'opus');
  assert.deepEqual(resolved.efforts, ['low', 'medium', 'high']);
  assert.equal(resolved.effort, 'medium');

  const fallback = effortScale(base.capabilities, { ...base.settings, effort: null });
  assert.equal(fallback.effort, 'medium');

  const missing = effortScale(base.capabilities, { ...base.settings, model: 'unknown' });
  assert.equal(missing.model, null);
  assert.deepEqual(missing.efforts, []);
  assert.equal(missing.effort, 'medium');
});

test('effortBars places an effort on the model’s own scale', () => {
  assert.equal(effortBars('low', ['low', 'medium', 'high']), 'low');
  assert.equal(effortBars('medium', ['low', 'medium', 'high']), 'medium');
  assert.equal(effortBars('high', ['low', 'medium', 'high']), 'high');

  const fourLevel = ['low', 'medium', 'high', 'max'];
  assert.equal(effortBars('low', fourLevel), 'low');
  assert.equal(effortBars('medium', fourLevel), 'medium');
  assert.equal(effortBars('high', fourLevel), 'high');
  assert.equal(effortBars('max', fourLevel), 'max');

  const fiveLevel = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  assert.equal(effortBars('minimal', fiveLevel), 'low');
  assert.equal(effortBars('low', fiveLevel), 'low');
  assert.equal(effortBars('medium', fiveLevel), 'medium');
  assert.equal(effortBars('high', fiveLevel), 'high');
  assert.equal(effortBars('xhigh', fiveLevel), 'max');

  assert.equal(effortBars(null, []), 'medium');
});

test('cycleEffort steps higher and lower with wraparound', () => {
  const levels = ['low', 'medium', 'high'];
  assert.equal(cycleEffort('low', levels, 1), 'medium');
  assert.equal(cycleEffort('medium', levels, 1), 'high');
  assert.equal(cycleEffort('high', levels, 1), 'low');

  assert.equal(cycleEffort('high', levels, -1), 'medium');
  assert.equal(cycleEffort('medium', levels, -1), 'low');
  assert.equal(cycleEffort('low', levels, -1), 'high');

  const fourLevels = ['low', 'medium', 'high', 'max'];
  assert.equal(cycleEffort('high', fourLevels, 1), 'max');
  assert.equal(cycleEffort('max', fourLevels, 1), 'low');
  assert.equal(cycleEffort('low', fourLevels, -1), 'max');

  assert.equal(cycleEffort(null, levels, 1), 'low');
  assert.equal(cycleEffort(null, levels, -1), 'high');
  assert.equal(cycleEffort('unknown', levels, 1), 'low');
  assert.equal(cycleEffort('unknown', levels, -1), 'high');

  assert.equal(cycleEffort('medium', ['medium'], 1), null);
  assert.equal(cycleEffort(null, [], 1), null);
});
