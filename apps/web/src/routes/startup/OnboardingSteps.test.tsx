// The three onboarding step views and their chrome, rendered to static markup. The
// views are presentational: these tests pin what each state shows and which
// controls it leaves usable. Stateful behaviour (keyboard, Rescan, Launch) is
// covered end to end by browser/specs/startup-onboarding.spec.ts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import {
  agentHarnesses,
  type AgentHarness,
  type DocsReconciliationResult,
  type HarnessControlPlaneEntry,
} from '@isagi/shared/contracts';

import { docsResultCopy, onboardingCopy, toolProvisioningCopy } from '../../copy/index.js';
import { OnboardingStepTabs } from './OnboardingChrome.js';
import { OnboardingExperienceStep } from './OnboardingExperienceStep.js';
import { OnboardingHarnessesStep } from './OnboardingHarnessesStep.js';
import { OnboardingSkillsStep, type SkillsAttention } from './OnboardingSkillsStep.js';
import { BootSurface } from './StartupSurfaces.js';

const noop = () => undefined;
/** React escapes apostrophes in text; compare against the escaped form. */
const html = (text: string) => text.replaceAll('&', '&amp;').replaceAll("'", '&#x27;');

const entry = (
  harness: AgentHarness,
  overrides: Partial<HarnessControlPlaneEntry> = {},
): HarnessControlPlaneEntry => ({
  harness,
  availability: 'available',
  policy: { enabled: false, installIsagiDocs: false },
  interface: 'terminal',
  chatUi: { supported: true, protocolLabel: `${harness} SDK` },
  launch: { status: 'blocked', reason: 'harness_disabled' },
  ...overrides,
});

const allOff = Object.fromEntries(agentHarnesses.map((h) => [h, false])) as Record<
  AgentHarness,
  boolean
>;

function harnesses(
  options: {
    readonly enabled?: Partial<Record<AgentHarness, boolean>>;
    readonly entries?: readonly HarnessControlPlaneEntry[];
    readonly experience?: 'gui' | 'terminal';
    readonly rescan?: { scanning: boolean; label: string | null; error: string | null };
    readonly navDisabled?: boolean;
  } = {},
): string {
  const enabled = { ...allOff, ...options.enabled };
  return renderToStaticMarkup(
    <OnboardingHarnessesStep
      harnesses={options.entries ?? agentHarnesses.map((h) => entry(h))}
      enabled={enabled}
      experience={options.experience ?? 'gui'}
      enabledCount={Object.values(enabled).filter(Boolean).length}
      rescan={options.rescan ?? { scanning: false, label: null, error: null }}
      navDisabled={options.navDisabled ?? false}
      cardsDisabled={false}
      onToggle={noop}
      onRescan={noop}
      onBack={noop}
      onContinue={noop}
    />,
  );
}

/** The footer's primary button, as rendered. */
const primary = (markup: string) =>
  /<button[^>]*class="ob-cta"[^>]*>[^<]*<\/button>/.exec(markup)?.[0];

describe('Screen 2 · harnesses', () => {
  it('blocks Continue and says why when nothing is selected', () => {
    const markup = harnesses();
    assert.match(primary(markup) ?? '', /disabled=""/);
    assert.match(markup, /data-tone="warn">Pick at least one harness to continue\./);
  });

  it('continues with any selection, available or not', () => {
    const markup = harnesses({
      entries: [entry('pi', { availability: 'missing' })],
      enabled: { pi: true },
    });
    assert.doesNotMatch(primary(markup) ?? '', /disabled/);
    assert.match(markup, /Continue \(1 selected\) →/);
  });

  it('lists every harness in roster order with its display name, mark and digit', () => {
    const markup = harnesses();
    const names = [...markup.matchAll(/class="ob-h-name">([^<]+)</g)].map((m) => m[1]);
    assert.deepEqual(names, ['Antigravity', 'Claude Code', 'Codex', 'OpenCode', 'Pi']);
    const digits = [...markup.matchAll(/class="ob-h-kbd"[^>]*>(\d)</g)].map((m) => m[1]);
    assert.deepEqual(digits, ['1', '2', '3', '4', '5']);
    assert.equal((markup.match(/<svg/g) ?? []).length, 5, 'one tool mark per card');
  });

  it('shows the runtime protocol, or `terminal only` for a harness without an SDK driver', () => {
    const markup = harnesses({
      entries: [
        entry('claude', { chatUi: { supported: true, protocolLabel: 'Claude Agent SDK' } }),
        entry('pi', { chatUi: { supported: false, protocolLabel: null } }),
      ],
    });
    assert.match(markup, /class="ob-h-proto">Claude Agent SDK</);
    assert.match(markup, /data-terminal-only="true">terminal only</);
  });

  it('names every availability state', () => {
    const states = [
      'available',
      'missing',
      'incompatible',
      'probe_failed',
      'unavailable',
      'pending',
    ] as const;
    const markup = harnesses({
      entries: states.map((availability, i) => entry(agentHarnesses[i % 5]!, { availability })),
    });
    for (const state of states) {
      assert.ok(markup.includes(html(onboardingCopy.harnesses.availability[state])), state);
    }
  });

  it('marks selection as pressed and as `[x]` for the terminal cards', () => {
    const markup = harnesses({ enabled: { codex: true }, experience: 'terminal' });
    assert.equal((markup.match(/aria-pressed="true"/g) ?? []).length, 1);
    assert.equal((markup.match(/\[x\]/g) ?? []).length, 1);
    assert.match(markup, /launched in their native terminal UI/);
  });

  it('keeps cards toggleable but navigation blocked during a Rescan', () => {
    const markup = harnesses({
      enabled: { claude: true },
      rescan: { scanning: true, label: null, error: null },
      navDisabled: true,
    });
    assert.match(markup, /Scanning…/);
    assert.match(primary(markup) ?? '', /disabled=""/);
    assert.doesNotMatch(
      [...markup.matchAll(/<button[^>]*class="ob-h-card"[^>]*>/g)].join(''),
      /disabled/,
    );
  });

  it('shows a failed Rescan as an inline alert and a finished one on its button', () => {
    assert.match(
      harnesses({ rescan: { scanning: false, label: null, error: 'Runtime unreachable.' } }),
      /role="alert">Runtime unreachable\.</,
    );
    assert.match(
      harnesses({ rescan: { scanning: false, label: 'Found Pi', error: null } }),
      /Found Pi/,
    );
  });
});

function skills(
  options: {
    readonly attention?: SkillsAttention | null;
    readonly commitError?: string | null;
    readonly saving?: boolean;
    readonly enabledCount?: number;
  } = {},
): string {
  return renderToStaticMarkup(
    <OnboardingSkillsStep
      docsIntent="yes"
      enabledCount={options.enabledCount ?? 2}
      attention={options.attention ?? null}
      commitError={options.commitError ?? null}
      saving={options.saving ?? false}
      retrying={false}
      navDisabled={options.saving ?? false}
      docsDisabled={false}
      onToggleDocs={noop}
      onBack={noop}
      onLaunch={noop}
      onRetry={noop}
      onOpenWorkspace={noop}
    />,
  );
}

function result(
  outcome: DocsReconciliationResult['outcome'],
  rows: DocsReconciliationResult['results'],
): DocsReconciliationResult {
  return {
    outcome,
    policyRevision: 'rev',
    inventoryGeneration: 1,
    fingerprint: 'fp',
    results: rows,
  };
}

const row = (
  harness: AgentHarness,
  action: DocsReconciliationResult['results'][number]['action'],
  reason: DocsReconciliationResult['results'][number]['reason'] = null,
): DocsReconciliationResult['results'][number] => ({
  harness,
  availability: 'available',
  action,
  reason,
  destination: null,
  diagnostic: null,
});

describe('Screen 3 · skills', () => {
  it('offers isagi-docs and Launch, with nothing about the editor download', () => {
    const markup = skills();
    assert.match(markup, /isagi-docs/);
    assert.match(markup, /aria-pressed="true"/);
    assert.match(markup, /Launch Isagi →/);
    assert.ok(markup.includes(html(onboardingCopy.skills.moreSoon)));
    for (const title of Object.values(toolProvisioningCopy.byTool.codeServer.failure.title)) {
      assert.ok(!markup.includes(html(title)), 'no inline provisioning notice');
    }
  });

  it('holds Launch while saving and blocks it with nothing selected', () => {
    assert.match(primary(skills({ saving: true })) ?? '', /disabled="">Launching…/);
    assert.match(primary(skills({ enabledCount: 0 })) ?? '', /disabled=""/);
  });

  it('shows a refused Launch inline, above the footer, with Launch still available', () => {
    const markup = skills({ commitError: 'Your harness configuration changed. Try again.' });
    assert.match(markup, /class="ob-commit-error" role="alert">Your harness configuration changed/);
    assert.ok(markup.indexOf('ob-commit-error') < markup.indexOf('ob-foot'));
    assert.doesNotMatch(primary(markup) ?? '', /disabled/);
  });

  it('annotates a partial reconciliation per harness, with Retry and Open workspace', () => {
    const markup = skills({
      attention: {
        result: result('partially_failed', [
          row('claude', 'installed'),
          row('codex', 'failed', 'target_resolution_failed'),
        ]),
        superseded: true,
      },
    });
    assert.ok(markup.includes(html(onboardingCopy.results.partialTitle)));
    assert.match(markup, /data-outcome="partially_failed"/);
    assert.match(
      markup,
      /Claude Code<\/span><span class="ob-results-stamp" data-action="installed">installed/,
    );
    assert.match(markup, /data-action="failed">failed/);
    assert.ok(markup.includes(html(docsResultCopy.reason.target_resolution_failed)));
    assert.ok(markup.includes(html(onboardingCopy.results.superseded)));
    assert.match(markup, />Retry</);
    assert.match(markup, />Open workspace →</);
    assert.ok(markup.includes(html(onboardingCopy.results.hint)));
    assert.doesNotMatch(markup, /Launch Isagi/);
    assert.ok(!markup.includes(html(onboardingCopy.skills.moreSoon)));
  });

  it('titles a total failure as such and offers no Retry that cannot help', () => {
    const failed = skills({
      attention: { result: result('failed', [row('pi', 'failed')]), superseded: false },
    });
    assert.ok(failed.includes(html(onboardingCopy.results.failedTitle)));
    assert.doesNotMatch(failed, /ob-results-superseded/);
    const unrepairable = skills({
      attention: {
        result: result('partially_failed', [row('pi', 'untouched', 'not_requested')]),
        superseded: false,
      },
    });
    assert.doesNotMatch(unrepairable, />Retry</);
    assert.match(unrepairable, />Open workspace →</);
  });
});

describe('Screen 1 · experience', () => {
  const experience = (choice: 'gui' | 'terminal') =>
    renderToStaticMarkup(
      <OnboardingExperienceStep
        theme="dark"
        experience={choice}
        fromBoot={false}
        navDisabled={false}
        onTheme={noop}
        onExperience={noop}
        onContinue={noop}
      />,
    );

  it('presses the chosen experience and the current theme, and names the Continue after it', () => {
    const chat = experience('gui');
    assert.match(chat, /aria-pressed="true"><div><strong>Isagi Chat UI/);
    assert.match(chat, /aria-pressed="true">Dark</);
    assert.match(chat, /Continue with Chat UI →/);
    assert.match(experience('terminal'), /Continue with Native TUI →/);
  });

  it('keeps the curtain handle out of the keyboard and accessibility tree', () => {
    assert.match(experience('gui'), /class="ob-c-handle" aria-hidden="true"/);
  });

  it('marks only the choice cards as keyboard toggle targets', () => {
    assert.equal((experience('gui').match(/data-onboarding-toggle/g) ?? []).length, 2);
  });
});

describe('step tabs', () => {
  const tabs = (enabledCount: number, disabled = false) =>
    renderToStaticMarkup(
      <OnboardingStepTabs
        step={2}
        experience="terminal"
        enabledCount={enabledCount}
        docsCount={1}
        disabled={disabled}
        onStep={noop}
      />,
    );

  it('labels each step live and marks the current one', () => {
    const markup = tabs(3);
    assert.match(markup, /01 Experience · TUI/);
    assert.match(markup, /aria-current="step"[^>]*>02 Harnesses · 3/);
    assert.match(markup, /03 Skills · 1/);
  });

  it('keeps Skills out of reach with nothing selected', () => {
    const buttons = [...tabs(0).matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    assert.deepEqual(
      buttons.map((b) => b.includes('disabled')),
      [false, false, true],
    );
    assert.ok(
      [...tabs(3, true).matchAll(/<button[^>]*>/g)].every((m) => m[0].includes('disabled')),
    );
  });
});

describe('the setup view on the boot surface', () => {
  const setup = (experience: 'gui' | 'terminal') =>
    renderToStaticMarkup(
      <BootSurface
        view={{
          kind: 'setup',
          progress: 68,
          live: false,
          experience,
          headerSlot: <span>tabs</span>,
          stepKey: '2',
          children: <p>body</p>,
        }}
      />,
    );

  it('holds the step fill, scopes the experience to the stage and keeps the hint off the bottom', () => {
    const markup = setup('terminal');
    assert.match(markup, /style="width:68%"/);
    assert.match(
      markup,
      /class="boot-stage canvas-atmosphere" data-boot-layout="setup" data-experience="terminal"/,
    );
    assert.match(markup, /class="boot-head-tabs"><span>tabs<\/span>/);
    assert.doesNotMatch(markup, /bottom-5/);
  });

  it('renders the step tabs only in setup', () => {
    const loading = renderToStaticMarkup(<BootSurface view={{ kind: 'connecting' }} />);
    assert.match(loading, /data-boot-layout="loading"/);
    assert.doesNotMatch(loading, /boot-head-tabs/);
    assert.doesNotMatch(loading, /data-experience/);
  });
});
