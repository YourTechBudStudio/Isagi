import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { ComposerOptionGroupWire, ComposerOptionWire } from '@isagi/shared/contracts';

import { capabilities, snapshot } from '../../lib/chat/test-support.js';
import { cycleEffort, effortBars, effortScale } from './composer-logic.js';
import { ComposerControls, type ComposerControlsProps } from './ComposerControls.js';
import { ContextFigures } from './ContextFigures.js';

const noop = () => undefined;

const agentOption = (id: string, label: string, extra: Partial<ComposerOptionWire> = {}) => ({
  id,
  label,
  description: `${label} agent.`,
  tone: 'neutral' as const,
  applies: 'next-turn' as const,
  isHarnessDefault: false,
  available: true,
  disabledReason: null,
  ...extra,
});

const agentGroup: ComposerOptionGroupWire = {
  key: 'agent',
  widget: 'picker',
  label: 'Agent',
  applies: 'next-turn',
  rememberLastUsed: false,
  options: [
    agentOption('build', 'Build', { isHarnessDefault: true }),
    agentOption('plan', 'Plan'),
    agentOption('reviewer', 'Reviewer', { available: false, disabledReason: 'hidden agent' }),
  ],
};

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
      onOption={noop}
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

  test('a pending option shows its own label, tone and when it applies', () => {
    const base = snapshot();
    const [approval] = base.capabilities.optionGroups;
    assert.ok(approval);
    const held: Partial<ComposerControlsProps> = {
      capabilities: capabilities({
        optionGroups: [
          {
            ...approval,
            options: [
              ...approval.options,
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
          },
        ],
      }),
      settings: {
        ...base.settings,
        pendingOptions: { approvalMode: 'bypass' },
      },
    };
    const markup = render({ ...held, busy: true });
    assert.match(markup, />Bypass</);
    assert.match(markup, /data-pending="true"/);
    assert.match(markup, /after this turn · relaunch/);
    // An idle chat whose swarm still works holds the relaunch too, and says what it waits for.
    assert.match(render({ ...held, swarmWorking: true }), /when the swarm is quiet · relaunch/);
    assert.match(render(held), /relaunching…/);
  });

  test('a harness with no option groups gets no picker, not an invented one', () => {
    const markup = render({
      capabilities: capabilities({ optionGroups: [], plan: { supported: false, applies: 'now' } }),
    });
    assert.doesNotMatch(markup, /mode-pill/);
  });

  test('one picker per declared group, in order, titled by the harness', () => {
    const base = snapshot();
    const markup = render({
      capabilities: capabilities({
        optionGroups: [...base.capabilities.optionGroups, agentGroup],
      }),
      settings: { ...base.settings, options: { approvalMode: 'ask', agent: 'plan' } },
      open: 'option:agent',
    });
    const pills = [...markup.matchAll(/data-option-group="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(pills, ['approvalMode', 'agent']);
    assert.match(markup, /Agent <span>Claude · next turn<\/span>/);
    assert.doesNotMatch(markup, /Approval Mode <span>/);
    assert.match(markup, /aria-checked="true"[^>]*>.*?Plan/);
  });

  test('a neutral group shows a toneless dot; an unavailable option is a disabled row', () => {
    const markup = render({
      capabilities: capabilities({
        optionGroups: [agentGroup],
        plan: { supported: false, applies: 'now' },
      }),
      settings: { ...snapshot().settings, options: {}, effectiveOptions: {} },
      open: 'option:agent',
    });
    assert.match(markup, /data-tone="neutral"/);
    assert.doesNotMatch(markup, /data-tone="safe"/);
    // Nothing picked yet: the pill shows the harness default.
    assert.match(markup, /model-name">Build</);
    assert.match(markup, /aria-disabled="true"/);
    assert.match(markup, /Unavailable · hidden agent/);
  });

  test('an option whose applies differs from its group keeps the apply tag', () => {
    const markup = render({
      capabilities: capabilities({
        optionGroups: [
          {
            ...agentGroup,
            options: [...agentGroup.options, agentOption('ops', 'Ops', { applies: 'relaunch' })],
          },
        ],
      }),
      open: 'option:agent',
    });
    assert.match(markup, /mode-apply-tag">relaunches when idle</);
    assert.equal(markup.match(/mode-apply-tag/g)?.length, 1);
  });

  test('Plan dimming rides only the first group, and only when the harness supports Plan', () => {
    const base = snapshot();
    const both = render({
      capabilities: capabilities({ optionGroups: [...base.capabilities.optionGroups, agentGroup] }),
      settings: { ...base.settings, plan: true },
    });
    assert.equal(both.match(/data-plan="true"/g)?.length, 1);
    assert.match(both, /data-option-group="approvalMode"[^>]*data-plan="true"/);

    const unsupported = render({
      capabilities: capabilities({
        optionGroups: [agentGroup],
        plan: { supported: false, applies: 'now' },
      }),
      settings: { ...base.settings, plan: true, pendingPlan: false },
    });
    assert.doesNotMatch(unsupported, /data-plan="true"/);
    assert.doesNotMatch(unsupported, /Plan off next turn/);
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
        estimated: false,
        maxTokens: 200_000,
        percentage: 25,
        groups: null,
        autoCompactAtTokens: 160_000,
        mayCompactSooner: false,
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
      },
    });
    assert.match(markup, />25%</);
  });

  test('the ring popover shows the reading /context shows, plus the session cost', () => {
    const context = {
      usedTokens: 50_000,
      estimated: false,
      maxTokens: 200_000,
      percentage: 25,
      groups: {
        estimated: true,
        items: [
          { kind: 'system' as const, tokens: 10_000 },
          { kind: 'conversation' as const, tokens: 40_000 },
        ],
      },
      autoCompactAtTokens: 160_000,
      mayCompactSooner: false,
      inputTokens: 1_000,
      cachedTokens: 3_200_000,
      outputTokens: 9_000,
    };
    const markup = render({ open: 'context', context, sessionCostUsd: 1.5 });
    const figures = renderToStaticMarkup(<ContextFigures context={context} onHighlight={noop} />);
    assert.match(figures, /50k <span>\(25%\) used<\/span>/);
    assert.ok(markup.includes(figures));
    assert.match(markup, /Auto-compact starts at 80%/);
    assert.match(markup, /Session/);
    assert.doesNotMatch(markup, /3\.2M/);

    assert.match(render({ open: 'context' }), /Context size isn(?:&#x27;|')t available/);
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
