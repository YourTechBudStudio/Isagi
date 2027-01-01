import { expect, test, type Locator, type Page } from '@playwright/test';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';

/**
 * Chat UI panes over a scripted hosted SDK session: what only a browser can show. The shelf's
 * keyboard state machine and its coexistence with app shortcuts, the plan reader's scroll-spy and
 * keys, the sidebar's two layouts either side of 540px, the capability-driven workflow views, the
 * quota pills, the command panel, and both themes. The rest of the story (lifecycle screens, kept
 * work, delivery) gets a smoke pass; unit tests own their rules.
 *
 * Every answer is read back from the requests the fake runtime recorded, so a test says what the
 * runtime would have received. Every test fails on a route the fake does not answer.
 */

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

const GUI = '/agent-sessions/181/gui';

const play = (page: Page, scenario: string) =>
  page.evaluate((name) => window.guiChat!.play(name as never), scenario);
const requests = (page: Page) =>
  page.evaluate(() => window.guiChat!.requests()) as Promise<RecordedRequest[]>;
const bodiesOf = async (page: Page, method: string, pattern: RegExp) =>
  (await requests(page))
    .filter((request) => request.method === method && pattern.test(request.path))
    .map((request) => request.body);
const responses = (page: Page) => bodiesOf(page, 'POST', /\/interactions\/[^/]+\/respond$/);

const pane = (page: Page) => page.locator('.gui-pane');
const shelf = (page: Page) => page.locator('.wait-shelf');
const composer = (page: Page) => page.locator('.prompt-ta');
const shelfFocus = (page: Page) => shelf(page).locator('.wait-focus');

/** Pushes one approval for a non-command tool, its detail the tool input as Claude's runtime sends it. */
async function pushApproval(page: Page, requestId: string, toolName: string, input: unknown) {
  await page.evaluate(
    ([id, tool, detail]) =>
      window.guiChat!.push({
        _tag: 'InteractionRequested',
        interaction: {
          kind: 'approval',
          requestId: id,
          toolName: tool,
          title: `Claude wants to use ${tool}`,
          command: null,
          cwd: null,
          detail,
          options: [
            { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
            { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 2 },
          ],
          requestedAt: Date.now(),
        },
      } as never),
    [requestId, toolName, JSON.stringify(input, null, 2)] as const,
  );
}

/** Pushes one finished `Read`-style call into the main thread, as the runtime streams a burst. */
async function pushTool(page: Page, id: string, summary: string) {
  await page.evaluate(
    ([toolUseId, text]) => {
      const now = Date.now();
      window.guiChat!.push({
        _tag: 'Entry',
        entry: {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId,
          name: 'Read',
          input: '{}',
          truncated: false,
          category: 'explore',
          summary: text,
          startedAt: now,
        },
      } as never);
      window.guiChat!.push({
        _tag: 'Entry',
        entry: {
          _tag: 'toolResult',
          parentToolUseId: null,
          toolUseId,
          content: 'ok',
          truncated: false,
          isError: false,
          finishedAt: now + 100,
        },
      } as never);
    },
    [id, summary] as const,
  );
}

async function open(page: Page, query = '') {
  await page.goto(`./${query}`);
  await expect(page.getByText('The registry keeps one live SDK session')).toBeVisible();
}

test.afterEach(async ({ page }) => {
  const unmatched = await page.evaluate(() => window.guiChat?.unmatched() ?? []);
  expect(unmatched).toEqual([]);
});

test.describe('running tool time', () => {
  const pushRunning = (page: Page, parentToolUseId: string | null) =>
    page.evaluate((parent) => {
      window.guiChat!.push({
        _tag: 'Entry',
        entry: {
          _tag: 'toolCall',
          parentToolUseId: parent,
          toolUseId: 'call-running',
          name: 'Bash',
          input: '{}',
          truncated: false,
          category: 'cmd',
          summary: 'long command',
          startedAt: Date.now() - 20_000,
        },
      } as never);
    }, parentToolUseId);
  const seconds = async (target: Locator) =>
    Number(/(\d+)s$/.exec((await target.innerText()).trim())?.[1] ?? Number.NaN);
  /** Reads a time already past the start, then a later one. */
  const expectTicking = async (target: Locator) => {
    await expect.poll(() => seconds(target)).toBeGreaterThanOrEqual(20);
    const first = await seconds(target);
    await expect.poll(() => seconds(target)).toBeGreaterThan(first);
  };

  test('a running row and its group header count up', async ({ page }) => {
    await open(page);
    await pushRunning(page, null);
    const group = pane(page).locator('.medium-only:visible', { hasText: 'long command' }).last();
    await expectTicking(group.locator('.t-row', { hasText: 'long command' }));
    await expectTicking(group.locator('.acc-btn'));
  });

  test('a sub-agent’s running row counts up in the sidebar', async ({ page }) => {
    await open(page);
    await play(page, 'spawns');
    await pushRunning(page, 'call-task-1');
    await page.locator('.spawn-btn', { hasText: 'Audit driver handoff' }).click();
    const sidebar = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expectTicking(sidebar.locator('.t-row:visible', { hasText: 'long command' }).last());
  });
});

test.describe('approval shelf', () => {
  test('digits answer through each option’s shortcut and the shelf closes on resolution', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'approval');
    await expect(shelf(page)).toHaveClass(/open/);
    await expect(shelf(page)).toContainText('pnpm test --filter runtime');
    await page.keyboard.press('2');
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'approval', optionId: 'allow_always' }]);
    await expect(shelf(page)).not.toHaveClass(/open/);
  });

  test('collapsed, the shelf ignores digits; typed in the composer, digits are text', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'approval');
    await page.getByRole('button', { name: 'Collapse ▾' }).click();
    await expect(page.locator('.wait-collapsed-bar')).toContainText('Needs approval');
    await page.keyboard.press('1');
    await composer(page).click();
    await page.keyboard.type('12');
    await expect(composer(page)).toHaveValue('12');
    expect(await responses(page)).toEqual([]);
    await page.locator('.wait-collapsed-bar').click();
    await page.locator('.wait-head').click();
    await page.keyboard.press('3');
    await expect.poll(() => responses(page)).toEqual([{ kind: 'approval', optionId: 'deny' }]);
  });

  test('Mod+K and Mod+W reach the app, not the shelf', async ({ page }) => {
    await open(page, '?shortcuts=1');
    await play(page, 'approval');
    await page.locator('.wait-head').click();
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.press('ControlOrMeta+w');
    await expect(page.locator('[data-shortcut-runs]')).toHaveText(
      JSON.stringify({ 'toggle-palette': 1, 'delete-active-pane': 1 }),
    );
    expect(await responses(page)).toEqual([]);
    await expect(shelf(page)).toHaveClass(/open/);
  });

  test('Escape never cancels the shelf', async ({ page }) => {
    await open(page);
    await play(page, 'approval');
    await page.locator('.wait-head').click();
    await page.keyboard.press('Escape');
    await expect(shelf(page)).toHaveClass(/open/);
    expect(await responses(page)).toEqual([]);
  });

  test('an answered shelf is inert while it folds shut, then gone from the page', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'approval');
    await page.locator('.wait-head').click();
    await page.keyboard.press('1');
    await expect(shelf(page)).not.toHaveClass(/open/);
    await expect(shelf(page)).toHaveAttribute('aria-hidden', 'true');
    await expect(shelf(page)).toHaveJSProperty('inert', true);
    // Not hidden behind the composer: removed, so no locator or Tab can reach its buttons.
    await expect(shelf(page).locator('.wait-btn')).toHaveCount(0);
    await expect(page.getByText('Always allow')).toHaveCount(0);
    // Focus that was on the shelf went back to the composer.
    await expect(composer(page)).toBeFocused();
  });

  test('a request arriving at the empty composer takes the keys; a draft keeps them', async ({
    page,
  }) => {
    await open(page);
    await composer(page).click();
    await play(page, 'approval');
    await expect(shelfFocus(page)).toBeFocused();
    await page.keyboard.press('1');
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'approval', optionId: 'allow_once' }]);
    await expect(composer(page)).toHaveValue('');

    await composer(page).fill('half a thought');
    await pushApproval(page, 'approval-2', 'WebFetch', { url: 'https://example.com' });
    await expect(shelf(page)).toHaveClass(/open/);
    await expect(composer(page)).toBeFocused();
    await page.keyboard.type('1');
    await expect(composer(page)).toHaveValue('half a thought1');
    expect(await responses(page)).toHaveLength(1);
  });

  test('Edit and Write approvals read as a path and a change, not raw JSON', async ({ page }) => {
    await open(page);
    await pushApproval(page, 'edit-1', 'Edit', {
      file_path: '/work/isagi/src/greet.ts',
      old_string: "export const greet = () => 'hi';",
      new_string: 'export const greet = (name: string) => `hi ${name}`;',
      replace_all: false,
    });
    await expect(shelf(page).locator('.wait-path')).toHaveText('/work/isagi/src/greet.ts');
    await expect(shelf(page).locator('.wait-diff .diff-del')).toHaveText(
      "- export const greet = () => 'hi';",
    );
    await expect(shelf(page).locator('.wait-diff .diff-add')).toHaveText(
      '+ export const greet = (name: string) => `hi ${name}`;',
    );
    await expect(shelf(page)).not.toContainText('old_string');
    await expect(shelf(page)).not.toContainText('replace_all');
    await page.keyboard.press('1');
    await expect(shelf(page).locator('.wait-btn')).toHaveCount(0);

    await pushApproval(page, 'write-1', 'Write', {
      file_path: '/work/isagi/NOTES.md',
      content: '# Notes\nSecond line\n',
    });
    await expect(shelf(page).locator('.wait-path')).toHaveText('/work/isagi/NOTES.md');
    await expect(shelf(page).locator('.wait-diff .diff-ctx')).toHaveText([
      '# Notes',
      'Second line',
    ]);
    await expect(shelf(page)).not.toContainText('\\n');
    await expect(shelf(page)).not.toContainText('"content"');
  });
});

test.describe('question shelf', () => {
  test('tabs, single and multi select, free text and a masked secret, then a guarded submit', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'questions');
    const tabs = page.locator('.wait-tab');
    await page.locator('.wait-head').click();

    await page.keyboard.press('ArrowLeft');
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    // Single select picks and moves on to the next unanswered tab.
    await page.keyboard.press('1');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    // Multi select toggles and stays; Enter moves on.
    await page.keyboard.press('1');
    await page.keyboard.press('3');
    await page.keyboard.press('1');
    await expect(page.locator('.wait-opt[aria-checked="true"]')).toHaveText(/E2E/);
    await page.keyboard.press('Enter');
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    // A 0-option question takes free text; Enter saves and moves on.
    const free = page.locator('.wait-free-input');
    await expect(free).toBeFocused();
    await page.keyboard.type('feat/handoff');
    await page.keyboard.press('Enter');
    // The secret is a password field until shown.
    await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
    await expect(free).toHaveAttribute('type', 'password');
    await page.keyboard.type('sk-live-1');
    await page.getByRole('button', { name: 'Show' }).click();
    await expect(free).toHaveAttribute('type', 'text');
    await free.press('Enter');

    await expect(tabs.nth(4)).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.wait-review')).toContainText('••••••••••••');
    await expect(page.locator('.wait-review')).not.toContainText('sk-live-1');
    await page.locator('.wait-head').click();
    await page.keyboard.press('Enter');
    await expect
      .poll(() => responses(page))
      .toEqual([
        {
          kind: 'question',
          cancelled: false,
          answers: {
            scope: ['runtime'],
            checks: ['e2e'],
            branch: ['feat/handoff'],
            token: ['sk-live-1'],
          },
        },
      ]);
  });

  test('N+1 opens the write-in, and Submit waits until every question is answered', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'questions');
    await page.locator('.wait-head').click();
    await page.keyboard.press('3');
    await expect(page.locator('[data-wait-other]')).toBeFocused();
    // The key that opened the write-in is consumed, not typed into it.
    await expect(page.locator('[data-wait-other]')).toHaveValue('');
    await page.keyboard.type('Both apps');
    await page.keyboard.press('Enter');
    await page.getByRole('tab', { name: 'Submit' }).click();
    await expect(page.locator('.wait-review')).toContainText('Both apps');
    await expect(page.getByRole('button', { name: /Submit answers/ })).toBeDisabled();
    await page.locator('.wait-head').click();
    await page.keyboard.press('Enter');
    expect(await responses(page)).toEqual([]);
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'question', cancelled: true, answers: {} }]);
    // The resolved question's tabs and Submit leave the page with it.
    await expect(shelf(page).locator('.wait-tab')).toHaveCount(0);
  });

  test('a recommended option shows one Recommended tag, not a second in its label', async ({
    page,
  }) => {
    await open(page);
    await page.evaluate(() =>
      window.guiChat!.push({
        _tag: 'InteractionRequested',
        interaction: {
          kind: 'question',
          requestId: 'question-rec',
          title: 'Language',
          requestedAt: Date.now(),
          questions: [
            {
              id: 'lang',
              tabLabel: 'Language',
              question: 'Which language?',
              multiSelect: false,
              allowCustomAnswer: false,
              isSecret: false,
              options: [
                {
                  id: 'Python (recommended)',
                  label: 'Python',
                  description: null,
                  recommended: true,
                },
                {
                  id: '(Recommended) English',
                  label: 'English',
                  description: null,
                  recommended: true,
                },
                { id: 'go', label: 'Go', description: null, recommended: false },
              ],
            },
          ],
        },
      } as never),
    );
    const labels = shelf(page).locator('.wait-opt-meta strong');
    await expect(labels).toHaveText(['PythonRecommended', 'EnglishRecommended', 'Go']);
    await expect(shelf(page)).not.toContainText(/\(recommended\)/i);
  });

  test('Skip & send leaves the question in one prompt', async ({ page }) => {
    await open(page);
    await play(page, 'questions');
    await composer(page).fill('Never mind, run everything.');
    await composer(page).press('Enter');
    await expect
      .poll(() => bodiesOf(page, 'POST', /\/gui\/messages$/))
      .toEqual([
        expect.objectContaining({
          prompt: 'Never mind, run everything.',
          delivery: 'steer',
          skipActivePrompt: true,
        }),
      ]);
  });
});

test.describe('question shelf: a lone question answers directly', () => {
  const head = (page: Page) => shelf(page).locator('.wait-head');

  test('Claude: one question has no tabs or review; a digit picks and submits', async ({
    page,
  }) => {
    await open(page);
    await page.evaluate(() =>
      window.guiChat!.push({
        _tag: 'InteractionRequested',
        interaction: {
          kind: 'question',
          requestId: 'question-lone',
          title: 'Language',
          requestedAt: Date.now(),
          questions: [
            {
              id: 'lang',
              tabLabel: 'Language',
              question: 'Which language?',
              multiSelect: false,
              allowCustomAnswer: true,
              isSecret: false,
              options: [
                { id: 'py', label: 'Python', description: null, recommended: true },
                { id: 'go', label: 'Go', description: null, recommended: false },
              ],
            },
          ],
        },
      } as never),
    );
    await expect(shelf(page)).toHaveClass(/open/);
    await expect(shelf(page).locator('.wait-tab')).toHaveCount(0);
    await expect(head(page)).toContainText('Language');
    await expect(shelf(page).getByRole('button', { name: /Submit/ })).toHaveCount(0);
    await expect(shelf(page)).toContainText('1–2 answer · 3 custom');
    await page.keyboard.press('2');
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'question', cancelled: false, answers: { lang: ['go'] } }]);
    await expect(shelf(page)).not.toHaveClass(/open/);
  });

  test('Pi select: a click submits at once; Cancel cancels', async ({ page }) => {
    await open(page, '?harness=pi');
    await play(page, 'piSelect');
    await expect(shelf(page).locator('.wait-tab')).toHaveCount(0);
    await expect(head(page)).toContainText('Pick a model');
    await shelf(page).locator('.wait-opt', { hasText: 'opus' }).click();
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'question', cancelled: false, answers: { value: ['opus'] } }]);
  });

  test('Pi input: an explicitly empty answer is sent as "", not dropped', async ({ page }) => {
    await open(page, '?harness=pi');
    await play(page, 'piInput');
    const field = shelf(page).locator('input.wait-free-input');
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute('placeholder', 'untitled');
    await expect(shelf(page).getByRole('button', { name: /Submit/ })).toBeEnabled();
    await field.press('Enter');
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'question', cancelled: false, answers: { value: [''] } }]);
  });

  test('Pi editor: a prefilled textarea, Enter adds a line, ⌘/Ctrl+Enter submits', async ({
    page,
  }) => {
    await open(page, '?harness=pi');
    await play(page, 'piEditor');
    const area = shelf(page).locator('textarea.wait-free-input');
    await expect(area).toBeFocused();
    await expect(area).toHaveValue('fix: settle held turns\n\nBody line.');
    await area.evaluate((element: HTMLTextAreaElement) =>
      element.setSelectionRange(element.value.length, element.value.length),
    );
    await area.press('Enter');
    await page.keyboard.type('Second line.');
    expect(await responses(page)).toEqual([]);
    await expect(shelf(page).getByRole('button', { name: /Submit/ })).toContainText(/(⌘|Ctrl)↵/);
    await area.press('ControlOrMeta+Enter');
    await expect
      .poll(() => responses(page))
      .toEqual([
        {
          kind: 'question',
          cancelled: false,
          answers: { value: ['fix: settle held turns\n\nBody line.\nSecond line.'] },
        },
      ]);
  });

  test('Pi confirm: the plain approval card, with no command or folder rows', async ({ page }) => {
    await open(page, '?harness=pi');
    await play(page, 'piConfirm');
    await expect(head(page)).toContainText('Delete the generated fixtures?');
    await expect(shelf(page).locator('.wait-cmd')).toContainText('removes 3 files');
    await expect(shelf(page).locator('.wait-cmd small')).toHaveCount(0);
    await page.keyboard.press('2');
    await expect.poll(() => responses(page)).toEqual([{ kind: 'approval', optionId: 'no' }]);
  });
});

test.describe('question shelf: an OpenCode form with a conditional field', () => {
  test('tabs follow the answers live; hidden answers are kept but never sent', async ({ page }) => {
    await open(page, '?harness=opencode');
    await play(page, 'conditionalForm');
    const tabs = shelf(page).locator('.wait-tab');
    // Two of three questions show, but a multi-question form keeps its tabs.
    await expect(tabs).toHaveText(['Kind', 'Notes', 'Submit']);
    await page.locator('.wait-head').click();
    await page.keyboard.press('1');
    await expect(tabs).toHaveText([/^Kind/, 'Steps', 'Notes', 'Submit']);
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.type('Crash on boot');
    await page.keyboard.press('Enter');
    // The optional field is next, not skipped; Submit is open without it.
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(shelf(page).locator('.wait-free-input')).toHaveAttribute(
      'placeholder',
      'Optional',
    );

    // Switching to a feature hides Steps; switching back brings its answer back.
    await tabs.filter({ hasText: 'Kind' }).click();
    await shelf(page).locator('.wait-opt', { hasText: 'Feature' }).click();
    await expect(tabs).toHaveText([/^Kind/, 'Notes', 'Submit']);
    await tabs.filter({ hasText: 'Kind' }).click();
    await shelf(page).locator('.wait-opt', { hasText: 'Bug' }).click();
    await expect(tabs.filter({ hasText: 'Steps' })).toContainText('✓');
    await tabs.filter({ hasText: 'Kind' }).click();
    await shelf(page).locator('.wait-opt', { hasText: 'Feature' }).click();

    await tabs.filter({ hasText: 'Submit' }).click();
    await expect(page.locator('.wait-review')).not.toContainText('Steps');
    await expect(page.locator('.wait-review')).toContainText('Optional, left blank');
    await page.getByRole('button', { name: /Submit answers/ }).click();
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'question', cancelled: false, answers: { kind: ['feature'] } }]);
  });

  test('a required visible field gates Submit until it is answered', async ({ page }) => {
    await open(page, '?harness=opencode');
    await play(page, 'conditionalForm');
    await page.locator('.wait-head').click();
    await page.keyboard.press('1');
    await shelf(page).locator('.wait-tab', { hasText: 'Submit' }).click();
    await expect(page.getByRole('button', { name: /Submit answers/ })).toBeDisabled();
    await expect(page.locator('.wait-review')).toContainText('Unanswered');
  });
});

test.describe('composer option pickers', () => {
  const pills = (page: Page) => pane(page).locator('.mode-pill');

  test('Claude: the approval-mode picker is titled by the harness', async ({ page }) => {
    await open(page);
    await expect(pills(page)).toHaveCount(1);
    await pills(page).click();
    await expect(pane(page).locator('.mode-head')).toContainText('Approval Mode');
    await pane(page)
      .getByRole('menuitemradio', { name: /Auto-edit/ })
      .click();
    await expect
      .poll(() => bodiesOf(page, 'PATCH', /\/settings$/))
      .toEqual([{ options: { approvalMode: 'auto-edit' } }]);
    await expect(pills(page)).toContainText('Auto-edit');
  });

  test('OpenCode: one neutral Agent picker; a pick sends the agent and the pill follows', async ({
    page,
  }) => {
    await open(page, '?harness=opencode');
    await expect(pills(page)).toHaveCount(1);
    await expect(pills(page)).toContainText('build');
    await expect(pills(page).locator('.mode-dot')).toHaveAttribute('data-tone', 'neutral');
    await pills(page).click();
    await expect(pane(page).locator('.mode-head')).toContainText('Agent');
    await expect(pane(page).getByRole('menuitemradio')).toHaveCount(3);
    await pane(page)
      .getByRole('menuitemradio', { name: /docs-writer/ })
      .click();
    await expect
      .poll(() => bodiesOf(page, 'PATCH', /\/settings$/))
      .toEqual([{ options: { agent: 'docs-writer' } }]);
    await expect(pills(page)).toContainText('docs-writer');
  });

  test('Pi: no option picker at all', async ({ page }) => {
    await open(page, '?harness=pi');
    await expect(pane(page).locator('.footer-row')).toBeVisible();
    await expect(pills(page)).toHaveCount(0);
  });
});

test.describe('plan flow', () => {
  test('shelf → reader (j/k, scroll-spy, Escape) → build → approved strip → read-only reader', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'plan');
    await expect(shelf(page)).toContainText('5 sections · 30 steps · 5 files');
    await page.locator('.wait-head').click();
    await page.keyboard.press('o');

    const reader = page.locator('.plan-reader');
    await expect(reader).toHaveClass(/open/);
    const current = reader.locator('.plan-toc-item[aria-current="true"]');
    await expect(current).toContainText('Context');
    await page.keyboard.press('j');
    await expect(current).toContainText('Worker');
    await page.keyboard.press('k');
    await expect(current).toContainText('Context');
    // Scroll-spy follows the column.
    await reader.locator('.plan-doc').evaluate((node) => node.scrollTo({ top: node.scrollHeight }));
    await expect(current).toContainText('Tests');

    await page.keyboard.press('Escape');
    await expect(reader).not.toHaveClass(/open/);
    await expect(shelf(page)).toHaveClass(/open/);

    // A section in the shelf outline opens the reader there; `1` builds in the held mode.
    await shelf(page)
      .getByRole('button', { name: /Admission/ })
      .click();
    await expect(current).toContainText('Admission');
    await page.keyboard.press('1');
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'plan', decision: 'build', buildMode: 'ask' }]);
    await expect(reader).not.toHaveClass(/open/);

    const strip = page.locator('.plan-strip');
    await expect(strip).toBeVisible();
    await expect(strip).toContainText('Swap controllers without restarting');
    await strip.click();
    await expect(reader).toHaveClass(/open/);
    await expect(reader.locator('.plan-approved-foot')).toContainText('Approved · building in Ask');
    await page.keyboard.press('1');
    expect(await responses(page)).toHaveLength(1);
    await page.keyboard.press('Escape');
    await expect(reader).not.toHaveClass(/open/);
  });

  test('the approved strip slides up on approval, and drops its status when narrow', async ({
    page,
  }) => {
    for (const width of [null, 520]) {
      await open(page, width === null ? '' : `?width=${width}`);
      await play(page, 'plan');
      await page.locator('.wait-head').click();
      await page.keyboard.press('1');
      const strip = page.locator('.plan-strip');
      await expect(strip).toBeVisible();
      const animations = await strip.evaluate((node) =>
        node.getAnimations().map((animation) => (animation as CSSAnimation).animationName),
      );
      const docked = await strip.evaluate((node) => getComputedStyle(node).animationName);
      expect(docked).toBe('chat-strip-dock');
      expect(animations.length === 0 || animations.includes('chat-strip-dock')).toBe(true);
      const status = strip.locator('.plan-strip-status');
      if (width === null) await expect(status).toBeVisible();
      else await expect(status).toBeHidden();
    }
  });

  test('an open palette owns the keyboard: Escape closes it, and digits never build behind it', async ({
    page,
  }) => {
    await open(page, '?palette=1');
    await play(page, 'plan');
    await page.locator('.wait-head').click();
    await page.keyboard.press('o');
    const reader = page.locator('.plan-reader');
    await expect(reader).toHaveClass(/open/);

    await page.keyboard.press('ControlOrMeta+k');
    // The palette's scrim and focusable panel, as `command-palette.spec.ts` finds them.
    const palette = page.locator('div.fixed.inset-0.z-50 > div[tabindex="-1"]');
    await expect(palette).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    await expect(reader).toHaveClass(/open/);

    // Reopened, a digit is the palette's (or nobody's), never a plan build.
    await page.keyboard.press('ControlOrMeta+k');
    await expect(palette).toBeVisible();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('1');
    await page.keyboard.press('j');
    expect(await responses(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(reader).toHaveClass(/open/);
  });

  test('a build from the reader is the one answer: the shelf stays pending behind it', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'plan');
    await page.evaluate(() => window.guiChat!.holdResponds());
    await page.locator('.wait-head').click();
    await page.keyboard.press('o');
    await page.keyboard.press('1');
    await page.keyboard.press('Escape');
    await expect(page.locator('.plan-reader')).not.toHaveClass(/open/);
    await expect(shelf(page).locator('.wait-focus')).toHaveAttribute('data-pending', 'true');
    await page.locator('.wait-head').click();
    await page.keyboard.press('1');
    await page.keyboard.press('2');
    await page.evaluate(() => window.guiChat!.releaseResponds());
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'plan', decision: 'build', buildMode: 'ask' }]);
    await expect(shelf(page)).not.toHaveClass(/open/);
  });

  test('Request changes hands over to the composer; the reader sends revisions itself', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'plan');
    await page.locator('.wait-head').click();
    await page.keyboard.press('3');
    await expect(composer(page)).toBeFocused();
    // The digit that asked for changes is consumed: what is typed next is the whole message.
    await expect(composer(page)).toHaveValue('');
    await page.keyboard.type('Also print the current date.');
    await expect(composer(page)).toHaveValue('Also print the current date.');
    await composer(page).fill('');

    await shelf(page)
      .getByRole('button', { name: /Open plan/ })
      .click();
    const reader = page.locator('.plan-reader');
    await reader.getByRole('button', { name: /Request changes/ }).click();
    await page.keyboard.type('3: also cover interrupts');
    await page.keyboard.press('Enter');
    await expect
      .poll(() => responses(page))
      .toEqual([{ kind: 'plan', decision: 'revise', feedback: '3: also cover interrupts' }]);
    await expect(reader).not.toHaveClass(/open/);
  });

  test('after a build from the reader, the next approval answers to its digit, not the composer', async ({
    page,
  }) => {
    // Once by keys alone, once with focus moved into the reader by a click.
    for (const via of ['keys', 'click'] as const) {
      await open(page);
      // The prompt that asked for the plan went out from here.
      await composer(page).click();
      await play(page, 'plan');
      await expect(shelfFocus(page)).toBeFocused();
      await page.keyboard.press('o');
      const reader = page.locator('.plan-reader');
      await expect(reader).toHaveClass(/open/);
      if (via === 'click') await reader.locator('.plan-toc-item').nth(1).click();
      await page.keyboard.press('2');
      await expect
        .poll(() => responses(page))
        .toEqual([{ kind: 'plan', decision: 'build', buildMode: 'auto-edit' }]);
      await expect(reader).not.toHaveClass(/open/);
      await expect(composer(page)).toBeFocused();

      await play(page, 'approval');
      await expect(shelf(page)).toHaveClass(/open/);
      await expect(shelfFocus(page)).toBeFocused();
      await page.keyboard.press('1');
      await expect
        .poll(() => responses(page))
        .toEqual([
          { kind: 'plan', decision: 'build', buildMode: 'auto-edit' },
          { kind: 'approval', optionId: 'allow_once' },
        ]);
      await expect(composer(page)).toHaveValue('');
    }
  });
});

test.describe('overview and sidebar', () => {
  test('wide: Overview is visible by default clear of text, inline sidebar is resizable within 300–640px, Reply and Stop by capability', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 860 });
    await open(page);
    const overview = page.getByRole('region', { name: 'Pane activity overview' });
    await expect(overview).toBeVisible();
    await expect(overview).toContainText('No background activity yet…');
    // Overview sits in the right gutter without overlapping the transcript measure.
    const measureBox = (await page.locator('.measure').boundingBox())!;
    const overviewBox = (await overview.boundingBox())!;
    expect(overviewBox.x).toBeGreaterThanOrEqual(measureBox.x + measureBox.width);

    await play(page, 'spawns');
    await expect(overview.locator('.ov-sec-title')).toHaveText([
      'Sub-agents',
      'Dynamic Workflow',
      'Background Shells',
    ]);

    await page.locator('.spawn-btn', { hasText: 'Audit driver handoff' }).click();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel).toContainText('Sub-agent: the registry rebinds in place.');
    await expect(panel).not.toContainText('The registry keeps one live SDK session');
    // The inline sidebar takes the right edge, so the Overview steps aside.
    await expect(overview).toBeHidden();
    await expect(page.locator('.side-scrim')).toBeHidden();

    // Once the panel has slid open, drag the resizer far left, then far right: the width clamps.
    const panelWidth = async () => Math.round((await panel.boundingBox())!.width);
    await expect.poll(panelWidth).toBe(440);
    const resizer = page.locator('.split-resizer');
    const box = (await resizer.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(100, box.y + 200, { steps: 4 });
    await page.mouse.up();
    await expect.poll(panelWidth).toBe(640);
    const moved = (await resizer.boundingBox())!;
    await page.mouse.move(moved.x + 2, moved.y + 200);
    await page.mouse.down();
    await page.mouse.move(1580, moved.y + 200, { steps: 4 });
    await page.mouse.up();
    await expect.poll(panelWidth).toBe(300);

    await panel.locator('.side-input').fill('Also check Codex.');
    await panel.locator('.side-input').press('Enter');
    await expect
      .poll(() => bodiesOf(page, 'POST', /\/spawns\/task-1\/messages$/))
      .toEqual([{ text: 'Also check Codex.' }]);
    await panel.getByRole('button', { name: 'Stop' }).click();
    await expect.poll(() => bodiesOf(page, 'POST', /\/spawns\/task-1\/stop$/)).toHaveLength(1);
    await expect(panel.locator('.side-foot')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Stop' })).toHaveCount(0);

    // The workflow has neither; Escape closes the sidebar, then a reopened Overview.
    await page.locator('.ov-trigger').click();
    await overview.getByRole('button', { name: /Handoff verification/ }).click();
    await expect(panel.locator('.side-head-title')).toHaveText('Handoff verification');
    await expect(panel.locator('.side-foot')).toHaveCount(0);
    await expect(overview).toBeHidden();
    await page.locator('.ov-trigger').click();
    await expect(overview).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
    // The session is still busy from `spawns`, so the next Escape interrupts instead of hiding the
    // gutter Overview; once idle, Escape hides Overview.
    await page.keyboard.press('Escape');
    await expect(overview).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(overview).toBeHidden();
  });

  test('split-screen width: Overview stays hidden by default and sidebar opens as an overlay without crushing the chat', async ({
    page,
  }) => {
    await open(page, '?width=760');
    await expect(pane(page)).toHaveAttribute('data-narrow', 'false');
    await expect(pane(page)).toHaveAttribute('data-side-overlay', 'true');
    const overview = page.getByRole('region', { name: 'Pane activity overview' });
    await expect(overview).toBeHidden();

    await play(page, 'spawns');
    await expect(overview).toBeHidden();

    const chatBody = page.locator('.chat-body');
    const chatWidthBefore = Math.round((await chatBody.boundingBox())!.width);
    await page.locator('.spawn-btn', { hasText: 'Audit driver handoff' }).click();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel).toContainText('Sub-agent: the registry rebinds in place.');
    await expect(page.locator('.split-resizer')).toBeHidden();
    await expect(page.locator('.side-scrim')).toBeVisible();
    // Overlay sheet sits over the chat instead of pushing and shrinking it.
    expect(Math.round((await chatBody.boundingBox())!.width)).toBe(chatWidthBefore);
    await page.locator('.side-scrim').click({ position: { x: 10, y: 200 } });
    await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
  });

  test('Overview adapts across resize breakpoints, respects manual dismiss, and never blocks Escape-to-interrupt when docked in the gutter', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 860 });
    await open(page);
    const overview = page.getByRole('region', { name: 'Pane activity overview' });
    await expect(overview).toBeVisible();

    // Busy turn with default-open gutter Overview: Escape interrupts directly without hiding Overview.
    await play(page, 'busy');
    await page.keyboard.press('Escape');
    await expect.poll(() => bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(1);
    await expect(overview).toBeVisible();

    // Shrinking below the clear-gutter width hides Overview so it doesn't cover text.
    await page.setViewportSize({ width: 1200, height: 860 });
    await expect(overview).toBeHidden();

    // Manually opening Overview on a smaller pane makes it a floating overlay: Escape dismisses it
    // without interrupting the busy turn.
    await play(page, 'busy');
    await page.locator('.ov-trigger').click();
    await expect(overview).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(overview).toBeHidden();
    expect(await bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(1);

    // Expanding back to wide restores the default-open Overview.
    await page.setViewportSize({ width: 1600, height: 860 });
    await expect(overview).toBeVisible();

    // Manually dismissing Overview keeps it hidden even after shrinking and expanding again.
    await overview.getByRole('button', { name: 'Hide overview' }).click();
    await expect(overview).toBeHidden();
    await page.setViewportSize({ width: 1200, height: 860 });
    await page.setViewportSize({ width: 1600, height: 860 });
    await expect(overview).toBeHidden();
  });

  test('a shell streams, clears locally and restores', async ({ page }) => {
    await open(page);
    await play(page, 'spawns');
    await page.locator('.spawn-btn', { hasText: 'pnpm dev' }).click();
    const log = page.locator('.shell-log');
    await expect(log).toContainText('vite v7 ready');
    await page.evaluate(() =>
      window.guiChat!.push({ _tag: 'SpawnOutputDelta', spawnId: 'shell-1', delta: 'hmr update\n' }),
    );
    await expect(log).toContainText('hmr update');
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect(log).toHaveCount(0);
    await expect(page.locator('.shell-cleared')).toBeVisible();
    await page.locator('.shell-cleared').click();
    await expect(log).toContainText('vite v7 ready');
  });

  test('narrow: a sheet over a scrim, and picking from the Overview closes it', async ({
    page,
  }) => {
    await open(page, '?width=520');
    await expect(pane(page)).toHaveAttribute('data-narrow', 'true');
    await play(page, 'spawns');
    const overview = page.getByRole('region', { name: 'Pane activity overview' });
    await expect(overview).toBeHidden();
    await page.locator('.ov-trigger').click();
    await expect(overview.getByRole('button', { name: /Background Shells/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await overview.getByRole('button', { name: /pnpm dev/ }).click();
    await expect(overview).toBeHidden();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel).toContainText('vite v7 ready');
    const width = (await panel.boundingBox())!.width;
    const paneWidth = (await page.locator('.pane-split').boundingBox())!.width;
    expect(Math.round(width)).toBe(Math.round(Math.min(450, paneWidth - 36)));
    await expect(page.locator('.split-resizer')).toBeHidden();
    await page.locator('.side-scrim').click({ position: { x: 10, y: 200 } });
    await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
  });
});

test.describe('workflow visualizer', () => {
  test('Claude: Ledger, Timeline and a static Script; agents drill in and back', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'spawns');
    await page.locator('.spawn-btn', { hasText: 'Handoff verification' }).click();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel.getByRole('tab')).toHaveText(['Ledger', 'Timeline', 'Script']);

    await panel.locator('.wf-agent-row', { hasText: 'Driver handoff' }).click();
    await expect(panel).toContainText('rebinding keeps the same worker pid');
    await expect
      .poll(() => bodiesOf(page, 'GET', /\/spawns\/wf-1\/agents\/agent-1\/transcript$/))
      .toHaveLength(1);
    await panel.getByRole('button', { name: '← Back to Handoff verification' }).click();

    await panel.getByRole('tab', { name: 'Timeline' }).click();
    const bars = panel.locator('.wf-tl-bar');
    await expect(bars).toHaveCount(3);
    await expect(bars.nth(1)).toHaveAttribute('data-state', 'running');
    await panel.locator('.wf-tl-row', { hasText: 'Inspect ADR 0007' }).click();
    await expect(panel.locator('.wf-drill-head')).toContainText('Inspect ADR 0007');
    await panel.locator('.wf-back').click();

    await panel.getByRole('tab', { name: 'Script' }).click();
    await expect(panel.locator('.wf-script .hljs')).toContainText('Inspect ADR 0007');
    await expect(panel.locator('.wf-script .active, .wf-code-line')).toHaveCount(0);
  });

  test('Antigravity: the Script alone, with no Ledger or Timeline', async ({ page }) => {
    await open(page, '?harness=antigravity');
    await play(page, 'agyWorkflow');
    await page.locator('.spawn-btn', { hasText: 'Handoff verification' }).click();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel.locator('.wf-script')).toContainText(
      'from antigravity.workflow import agent',
    );
    await expect(panel.getByRole('tab')).toHaveCount(0);
    await expect(panel).not.toContainText('Ledger');
    await expect(panel).toContainText('Antigravity reports the script');
  });
});

test.describe('workflow Stop in the sidebar', () => {
  test('Pi: Ledger and Timeline only, and a running run stops from the header', async ({
    page,
  }) => {
    await open(page, '?harness=pi');
    await play(page, 'piWorkflow');
    await page.locator('.spawn-btn', { hasText: 'Handoff verification' }).click();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel.getByRole('tab')).toHaveText(['Ledger', 'Timeline']);
    const stop = panel.locator('.side-head').getByRole('button', { name: 'Stop' });
    await stop.click();
    await expect.poll(() => bodiesOf(page, 'POST', /\/spawns\/wf-1\/stop$/)).toHaveLength(1);
    await expect(stop).toHaveCount(0);
  });

  test('Claude: a workflow the harness cannot stop has no Stop', async ({ page }) => {
    await open(page);
    await play(page, 'spawns');
    await page.locator('.spawn-btn', { hasText: 'Handoff verification' }).click();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel.getByRole('tab')).toHaveCount(3);
    await expect(panel.locator('.side-head').getByRole('button', { name: 'Stop' })).toHaveCount(0);
  });
});

test.describe('composer and lifecycle smoke', () => {
  test('busy: Enter steers, Mod+Enter queues; without steer support Enter queues', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'busy');
    await composer(page).fill('steer this');
    await composer(page).press('Enter');
    await composer(page).fill('queue this');
    await composer(page).press('ControlOrMeta+Enter');
    await expect
      .poll(async () =>
        (await bodiesOf(page, 'POST', /\/gui\/messages$/)).map(
          (body) => (body as { delivery: string }).delivery,
        ),
      )
      .toEqual(['steer', 'queue']);

    await open(page, '?harness=antigravity');
    await play(page, 'busy');
    await composer(page).fill('agy cannot steer');
    await composer(page).press('Enter');
    await expect
      .poll(() => bodiesOf(page, 'POST', /\/gui\/messages$/))
      .toEqual([expect.objectContaining({ delivery: 'queue' })]);
  });

  test('while busy, an empty composer shows Stop, typing shows Steer, and holding ⌘/Ctrl shows Queue', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'busy');
    const button = page.locator('.send-icon-btn');
    await expect(button).toHaveAttribute('data-mode', 'stop');
    await expect(button).toHaveAttribute('aria-label', 'Stop agent');
    await composer(page).fill('nudge');
    await expect(button).toHaveAttribute('data-mode', 'steer');
    await expect(button).toHaveAttribute('aria-label', 'Steer agent');
    await page.keyboard.down('Control');
    await expect(button).toHaveAttribute('data-mode', 'queue');
    await expect(button).toHaveAttribute('aria-label', 'Queue message');
    await page.keyboard.up('Control');
    await expect(button).toHaveAttribute('data-mode', 'steer');
    await composer(page).fill('');
    await expect(button).toHaveAttribute('data-mode', 'stop');
  });

  test('medium shows the odometer over a 3-line conveyor; high lists every call', async ({
    page,
  }) => {
    await open(page);
    await composer(page).fill('Read the controllers.');
    await composer(page).press('Enter');
    const block = pane(page).locator('.medium-only').last();
    const odometer = block.locator('.odo-strip');
    const conveyor = block.locator('.tool-list > .t-item:not(.leaving)');
    await pushTool(page, 'r-1', 'Read a.ts');
    await pushTool(page, 'r-2', 'Read b.ts');
    await expect(odometer).toHaveAttribute('style', /translateY\(-38px\)/);
    await expect(conveyor).toHaveCount(2);
    await pushTool(page, 'r-3', 'Read c.ts');
    await pushTool(page, 'r-4', 'Read d.ts');
    await expect(odometer).toHaveAttribute('style', /translateY\(-76px\)/);
    // The window keeps the last three, oldest dimmed most; the first row has left upward.
    await expect(conveyor).toHaveCount(3);
    await expect(conveyor.first()).toContainText('b.ts');
    await expect(conveyor.first()).toHaveClass(/age-2/);
    await expect(conveyor.last()).toContainText('d.ts');
    await expect(pane(page).locator('.high-only').last()).toBeHidden();

    await open(page, '?verbosity=high');
    await composer(page).fill('Read the controllers.');
    await composer(page).press('Enter');
    for (const name of ['a', 'b', 'c', 'd']) await pushTool(page, `r-${name}`, `Read ${name}.ts`);
    const rows = pane(page).locator('.high-only').last().locator('.t-row');
    await expect(rows).toHaveCount(4);
    await expect(rows.first()).toBeVisible();
    await expect(rows.first()).toContainText('a.ts');
    await expect(pane(page).locator('.medium-only').last()).toBeHidden();
  });

  test('an unsent prompt is kept through a disconnect and goes out once on reconnect', async ({
    page,
  }) => {
    await open(page);
    await page.evaluate(() => {
      window.guiChat!.failMessages('gui_session_not_live');
      window.guiChat!.failOpens('gui_session_start_failed');
    });
    await composer(page).fill('deliver me later');
    await composer(page).press('Enter');
    const kept = page.locator('.kept-card');
    await expect(kept).toContainText('Kept for you');
    await expect(kept.locator('.kept-row[data-status="unsent"]')).toContainText('deliver me later');

    await page.evaluate(() => {
      window.guiChat!.failMessages(null);
      window.guiChat!.failOpens(null);
    });
    await page.getByRole('button', { name: 'Reconnect' }).click();
    await expect.poll(() => bodiesOf(page, 'POST', /\/gui\/messages$/)).toHaveLength(2);
    const sends = (await bodiesOf(page, 'POST', /\/gui\/messages$/)) as { id: string }[];
    await expect(pane(page).locator('.band-pending')).toHaveCount(0);
    await expect(pane(page).locator('.user-band', { hasText: 'deliver me later' })).toBeVisible();
    expect(sends[1]!.id).toBe(sends[0]!.id);
    await expect(kept).toHaveCount(0);
  });

  test('a refused prompt says why and Keep as draft puts it back in the composer', async ({
    page,
  }) => {
    await open(page);
    await page.evaluate(() => window.guiChat!.failMessages('gui_action_failed'));
    await composer(page).fill('this one fails');
    await composer(page).press('Enter');
    const band = pane(page).locator('.band-pending');
    await expect(band).toContainText('gui_action_failed');
    await band.getByRole('button', { name: 'Keep as draft' }).click();
    await expect(band).toHaveCount(0);
    await expect(composer(page)).toHaveValue('this one fails');
  });

  test('pasted images: a valid one uploads, the wrong type or an oversized one blocks the send', async ({
    page,
  }) => {
    await open(page);
    await composer(page).focus();
    await composer(page).evaluate((textarea) => {
      const paste = (name: string, type: string, size: number) => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(size)], name, { type }));
        textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
      };
      paste('shot.png', 'image/png', 68);
      paste('scan.bmp', 'image/bmp', 68);
      paste('huge.png', 'image/png', 11 * 1024 * 1024);
    });
    const chips = page.locator('.image-chip');
    await expect(chips).toHaveCount(3);
    await expect(chips.nth(0)).toHaveAttribute('data-status', 'ready');
    await expect(chips.nth(1)).toContainText('not a png, jpeg, webp or gif');
    await expect(chips.nth(2)).toContainText('over the 10 MB limit');
    await expect
      .poll(async () =>
        (await requests(page)).filter((request) => request.path.endsWith('/attachments')),
      )
      .toHaveLength(1);
    await composer(page).fill('look at this');
    await composer(page).press('Enter');
    expect(await bodiesOf(page, 'POST', /\/gui\/messages$/)).toEqual([]);
  });

  test('an inactive session opens, then draws; a fault keeps the draft for you', async ({
    page,
  }) => {
    await open(page, '?execution=inactive');
    expect(await bodiesOf(page, 'POST', new RegExp(`^${GUI}/open$`))).toHaveLength(1);
    await composer(page).fill('half-written thought');
    await play(page, 'fault');
    await expect(pane(page)).toContainText('Claude Code stopped unexpectedly');
    await expect(pane(page)).toContainText('Kept for you');
    await expect(pane(page)).toContainText('half-written thought');
    await expect(page.getByRole('button', { name: 'Reconnect' })).toBeVisible();
  });
});

const at = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const quota = (
  harness: 'claude' | 'codex' | 'antigravity' | 'opencode',
  overrides: Record<string, unknown> = {},
) => ({
  harness,
  status: 'ok',
  planLabel: null,
  sourceLabel: 'probe',
  groups: [
    {
      id: 'all',
      label: 'All models',
      buckets: [
        {
          id: 's',
          label: 'Session',
          window: '5h',
          windowMinutes: 300,
          usedPercent: 30,
          resetsAt: null,
        },
      ],
    },
  ],
  fetchedAt: at(0),
  lastAttemptAt: at(0),
  consecutiveFailures: 0,
  diagnostic: null,
  ...overrides,
});
const setQuotas = (page: Page, snapshots: unknown[]) =>
  page.evaluate((list) => window.guiChat!.setQuotas(list as never), snapshots);
const pill = (page: Page, name: string) =>
  page.locator('[data-status-bar] .q-pill', { hasText: name });

test.describe('global status bar quotas', () => {
  test('first read: one shimmer, then a pill per harness the runtime lists', async ({ page }) => {
    await open(page, '?quotas=hold');
    const pills = page.locator('[data-status-bar] .q-pill');
    await expect(pills).toHaveCount(1);
    await expect(pills.first()).toHaveAttribute('data-quota', 'loading');
    await page.evaluate(() => window.guiChat!.releaseQuotas());
    await expect(pills).toHaveCount(3);
    await expect(pill(page, 'Claude')).toHaveAttribute('data-quota', 'ok');
  });

  test('ok, stale and unavailable each read differently on the pill and in the popover', async ({
    page,
  }) => {
    await open(page, '?quotas=hold');
    await setQuotas(page, [
      quota('claude', { planLabel: 'Max' }),
      quota('codex', { fetchedAt: at(5 * 60_000), consecutiveFailures: 2 }),
      quota('antigravity', { status: 'unavailable', groups: [] }),
    ]);
    await page.evaluate(() => window.guiChat!.releaseQuotas());

    await expect(pill(page, 'Claude')).toHaveAttribute('data-quota', 'ok');
    await expect(pill(page, 'Claude')).toContainText('30%');
    await expect(pill(page, 'Codex')).toHaveAttribute('data-quota', 'stale');
    await expect(pill(page, 'Codex').locator('.q-age')).toBeVisible();
    await expect(pill(page, 'Antigravity')).toHaveAttribute('data-quota', 'unavailable');
    await expect(pill(page, 'Antigravity')).toContainText('—');

    await pill(page, 'Codex').click();
    const popover = page.locator('.quota-pop');
    await expect(popover.locator('.quota-stale-note')).toContainText('The last 2 probes failed.');
    // Only the opened harness is shown in full; its neighbours are rows until they are picked.
    await popover.locator('.q-row', { hasText: 'Antigravity' }).click();
    await expect(popover.locator('.quota-stale-note')).toHaveCount(0);
    await expect(popover.locator('.quota-problem[data-quota="unavailable"]')).toContainText(
      'Quota unavailable',
    );
    await popover.locator('.q-row', { hasText: 'Claude' }).click();
    await expect(popover.locator('.q-harness[data-open]')).toContainText('Max');
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);
  });

  test('Refresh names its harness, shimmers only that pill, then shows the new read', async ({
    page,
  }) => {
    await open(page);
    await pill(page, 'Codex').click();
    await page.evaluate(() => window.guiChat!.holdQuotas());
    const card = page.locator('.quota-pop .q-harness', { hasText: 'Codex' });
    await expect(card.locator('.quota-problem[data-quota="error"]')).toContainText(
      'quota_probe_failed',
    );
    await card.getByRole('button', { name: 'Refresh' }).click();
    await expect(pill(page, 'Codex')).toHaveAttribute('data-quota', 'loading');
    await expect(pill(page, 'Claude')).toHaveAttribute('data-quota', 'ok');
    expect(await bodiesOf(page, 'POST', /^\/quotas\/refresh$/)).toEqual([{ harness: 'codex' }]);

    await setQuotas(page, [
      quota('claude'),
      quota('codex', {
        groups: [
          {
            id: 'all',
            label: 'All',
            buckets: [
              {
                id: 's',
                label: 'Session',
                window: '5h',
                windowMinutes: 300,
                usedPercent: 12,
                resetsAt: null,
              },
            ],
          },
        ],
      }),
      quota('antigravity'),
    ]);
    await page.evaluate(() => window.guiChat!.releaseQuotas());
    await expect(pill(page, 'Codex')).toHaveAttribute('data-quota', 'ok');
    await expect(pill(page, 'Codex')).toContainText('12%');
  });

  test('pills per harness, an error shows a dash, grouped Antigravity buckets in the popover', async ({
    page,
  }) => {
    await open(page);
    const bar = page.locator('[data-status-bar]');
    await expect(bar).toContainText('Claude');
    await expect(bar).toContainText('64%');
    await expect(bar).toContainText('Codex');
    await expect(bar).toContainText('—');
    await bar.getByRole('button', { name: /Antigravity/ }).click();
    const popover = page.locator('.quota-pop');
    await expect(popover).toContainText('Gemini Models');
    await expect(popover).toContainText('Claude & GPT Models');
  });

  test('OpenCode: Go limits and budgets as grouped buckets, like Antigravity', async ({ page }) => {
    await open(page, '?quotas=hold');
    const bucket = (
      id: string,
      label: string,
      window: string,
      usedPercent: number,
      windowMinutes: number | null = window === '5h'
        ? 300
        : window === 'weekly'
          ? 10_080
          : window === 'monthly'
            ? 43_200
            : null,
    ) => ({
      id,
      label,
      window,
      windowMinutes,
      usedPercent,
      resetsAt: null,
    });
    await setQuotas(page, [
      quota('claude'),
      quota('opencode', {
        sourceLabel: 'OpenCode CLI',
        groups: [
          {
            id: 'go',
            label: 'OpenCode Go',
            buckets: [
              bucket('5h', '5-hour', '5h', 12),
              bucket('weekly', 'Weekly', 'weekly', 40),
              bucket('monthly', 'Monthly', 'monthly', 55),
            ],
          },
          { id: 'budgets', label: 'Budgets', buckets: [bucket('team', 'Team', 'other', 8)] },
        ],
      }),
    ]);
    await page.evaluate(() => window.guiChat!.releaseQuotas());
    await expect(pill(page, 'OpenCode')).toHaveAttribute('data-quota', 'ok');
    await pill(page, 'OpenCode').click();
    const popover = page.locator('.quota-pop');
    await expect(popover).toContainText('OpenCode Go');
    await expect(popover).toContainText('Budgets');
    await expect(popover).toContainText('Weekly');
  });
});

const HOUR = 3_600_000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const windowOf = (
  id: string,
  label: string,
  window: string,
  windowMinutes: number | null,
  usedPercent: number,
  resetsAt: string | null,
) => ({ id, label, window, windowMinutes, usedPercent, resetsAt });
const fiveHour = (used: number) => windowOf('5h', '5-hour', '5h', 300, used, inHours(2));
const weekly = (used: number) => windowOf('w', 'Weekly', 'weekly', 10_080, used, inHours(42));
const monthly = (used: number) => windowOf('m', 'Monthly', 'monthly', 43_200, used, inHours(300));
const grouped = (...buckets: unknown[]) => ({
  planLabel: 'Max',
  groups: [{ id: 'all', label: 'All models', buckets }],
});

const push = (page: Page, event: unknown) =>
  page.evaluate((value) => window.guiChat!.push(value as never), event);
const peek = (page: Page) => page.locator('.gui-pane').first().locator('.peek-panel');
const runCommand = async (page: Page, text: string) => {
  await composer(page).first().fill(text);
  await composer(page).first().press('Enter');
};
const usage = (usedTokens: number) => ({
  _tag: 'ContextUpdated',
  context: {
    usedTokens,
    estimated: false,
    maxTokens: 200_000,
    percentage: usedTokens / 2_000,
    groups: null,
    autoCompactAtTokens: null,
    mayCompactSooner: false,
    inputTokens: null,
    cachedTokens: null,
    outputTokens: null,
  },
  sessionCostUsd: 1.84,
  sessionTokens: { input: 40_000, cached: 372_000, output: 18_000 },
  cacheHitRate: 0.9,
});
const compacted = (id = 'compaction-1', trigger = 'manual') => ({
  _tag: 'Entry',
  entry: {
    _tag: 'compaction',
    parentToolUseId: null,
    id,
    trigger,
    before: { tokens: 184_000, estimated: false, groups: null },
    after: { tokens: 47_000, estimated: false, groups: null },
    durationMs: 38_000,
    instructions: null,
    completedAt: Date.now(),
  },
});
const compacting = (trigger: 'manual' | null = 'manual') => ({
  _tag: 'CompactionState',
  compacting: true,
  startedAt: Date.now(),
  trigger,
  instructions: null,
});
const stopped = { _tag: 'CompactionState', compacting: false };
const settled = { _tag: 'Settled' };
const notice = (code: string) => ({ _tag: 'Notice', tone: 'info', code, text: '', at: Date.now() });
const finish = async (page: Page, entry: unknown = compacted()) => {
  await push(page, stopped);
  await push(page, entry);
  await push(page, settled);
};
const interrupts = (page: Page) => bodiesOf(page, 'POST', /\/gui\/interrupt$/);
const compacts = (page: Page) => bodiesOf(page, 'POST', /\/gui\/compact$/);

test.describe('command panel', () => {
  test('/context, /usage and /compact share one panel and send no message', async ({ page }) => {
    await open(page);
    await runCommand(page, '/context');
    await expect(peek(page)).toContainText('42k (21%) used');
    await expect(composer(page)).toHaveValue('');
    await expect(composer(page)).toBeFocused();
    await runCommand(page, '/usage');
    await expect(peek(page)).toHaveCount(1);
    await expect(peek(page)).toContainText('64%');
    await runCommand(page, '/usage');
    await expect(peek(page)).toHaveCount(0);
    await runCommand(page, '/compact the auth decisions');
    await expect(peek(page)).toContainText('Compacting the conversation');
    await expect(peek(page)).toContainText('the auth decisions');
    expect(await compacts(page)).toMatchObject([{ instructions: 'the auth decisions' }]);
    expect(await bodiesOf(page, 'POST', /\/gui\/messages$/)).toEqual([]);
    await expect(pane(page).locator('.user-band')).toHaveCount(1);
  });

  test('the context ring opens the same reading as /context', async ({ page }) => {
    await open(page);
    await runCommand(page, '/context');
    const tray = await peek(page).locator('.ctx-tray').getAttribute('aria-label');
    const legend = await peek(page).locator('.peek-legend').innerText();
    await runCommand(page, '/context');
    await expect(peek(page)).toHaveCount(0);

    await pane(page).locator('.ctx-pill').click();
    const popover = pane(page).getByRole('dialog', { name: 'Context window breakdown' });
    await expect(popover).toContainText('42k (21%) used');
    await expect(popover.locator('.ctx-tray')).toHaveAttribute('aria-label', tray!);
    expect(await popover.locator('.peek-legend').innerText()).toBe(legend);
  });

  test('the context ring popover stays inside a narrow pane', async ({ page }) => {
    await page.goto('./?width=340');
    await composer(page).waitFor();
    await pane(page).locator('.ctx-pill').click();
    const popover = pane(page).getByRole('dialog', { name: 'Context window breakdown' });
    const [inner, outer] = [await popover.boundingBox(), await pane(page).boundingBox()];
    expect(inner!.x).toBeGreaterThanOrEqual(outer!.x);
    expect(await popover.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  });

  for (const [name, query] of [
    ['a chat', ''],
    ['an empty chat', '?empty=1'],
  ] as const) {
    for (const height of [280, 340, 420, 600, 860]) {
      test(`the context ring popover is all reachable in ${name} ${height}px tall`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 1280, height });
        await page.goto(`./${query}`);
        await composer(page).waitFor();
        const reading = usage(84_000);
        const kinds = ['system', 'tools', 'memory', 'other', 'conversation'];
        await push(page, {
          ...reading,
          context: {
            ...reading.context,
            groups: { estimated: true, items: kinds.map((kind) => ({ kind, tokens: 16_800 })) },
          },
        });
        await pane(page).locator('.ctx-pill').click();
        const popover = pane(page).getByRole('dialog', { name: 'Context window breakdown' });
        await popover.evaluate((node) =>
          Promise.all(node.getAnimations().map((animation) => animation.finished)),
        );
        const body = (await pane(page).locator('.chat-body').boundingBox())!;
        const box = (await popover.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(body.y);
        expect(box.y + box.height).toBeLessThanOrEqual(body.y + body.height);
        const last = popover.locator('.ctx-pop-foot');
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 1 });
      });
    }
  }

  test('Compact now turns the open tray into the compaction, then hands over to the seam', async ({
    page,
  }) => {
    await open(page);
    await push(page, usage(184_000));
    await runCommand(page, '/context');
    const button = peek(page).getByRole('button', { name: 'Compact now' });
    await expect(button).toHaveClass(/peek-lead/);
    const tray = await peek(page).locator('.ctx-tray').elementHandle();
    await button.click();
    await expect(peek(page)).toContainText('Compacting the conversation');
    await expect(composer(page)).toBeFocused();
    expect(await tray!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(page.locator('.gui-pane [role="status"].sr-only').first()).toHaveText(
      'Compacting the conversation.',
    );

    await push(page, usage(47_000));
    await finish(page);
    const seam = pane(page).locator('.seam-wrap');
    await expect(peek(page)).toContainText('done in 38s');
    await expect(peek(page)).toContainText('137k back');
    await expect(seam).toHaveCSS('visibility', 'hidden');
    expect(await tray!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(peek(page)).toHaveCount(0);
    await expect(seam).toHaveCSS('visibility', 'visible');
    await seam.getByRole('button').click();
    await expect(seam.getByRole('img', { name: 'Before compacting: 184k tokens' })).toBeVisible();
    await expect(seam.getByRole('img', { name: 'After compacting: 47k tokens' })).toBeVisible();
  });

  test('a result the user closes or covers moves to the seam at once', async ({ page }) => {
    await open(page);
    const seams = pane(page).locator('.seam-wrap');
    await runCommand(page, '/compact');
    await finish(page);
    await expect(seams.first()).toHaveCSS('visibility', 'hidden');
    await page.keyboard.press('Escape');
    await expect(seams.first()).toHaveCSS('visibility', 'visible');
    expect(await interrupts(page)).toEqual([]);

    await runCommand(page, '/compact');
    await finish(page, compacted('compaction-2'));
    await expect(seams.nth(1)).toHaveCSS('visibility', 'hidden');
    await composer(page).fill('/');
    await expect(seams.nth(1)).toHaveCSS('visibility', 'visible');
    await composer(page).fill('');
    await expect(peek(page)).toHaveCount(0);
  });

  test('the slash menu and a question cover the panel, which then comes back', async ({ page }) => {
    await open(page);
    await runCommand(page, '/usage');
    await expect(peek(page)).toBeVisible();
    await composer(page).fill('/');
    await expect(peek(page)).toBeHidden();
    await expect(pane(page).locator('.peek')).toHaveJSProperty('inert', true);
    await composer(page).fill('');
    await expect(peek(page)).toBeVisible();
    await play(page, 'approval');
    await expect(peek(page)).toBeHidden();
    await page.locator('.wait-head').click();
    await page.keyboard.press('1');
    await expect(peek(page)).toBeVisible();
  });

  test('Escape closes the panel before it interrupts a busy turn', async ({ page }) => {
    await open(page);
    await play(page, 'busy');
    await runCommand(page, '/usage');
    await expect(peek(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(peek(page)).toHaveCount(0);
    expect(await interrupts(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await interrupts(page)).length).toBe(1);
  });

  test('Escape closes /usage, then the sidebar, then interrupts the compaction', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'spawns');
    await page.locator('.spawn-btn', { hasText: 'Audit driver handoff' }).click();
    const split = page.locator('.pane-split');
    await expect(split).toHaveAttribute('data-side', 'open');
    await runCommand(page, '/compact');
    // The sidebar takes the next Escape, so the panel must not promise an interrupt.
    await expect(peek(page)).toContainText('Compacting the conversation');
    await expect(peek(page)).not.toContainText('esc to interrupt');
    await runCommand(page, '/usage');
    await expect(peek(page)).toContainText('/usage');

    await page.keyboard.press('Escape');
    await expect(peek(page)).toContainText('Compacting the conversation');
    await expect(split).toHaveAttribute('data-side', 'open');
    await page.keyboard.press('Escape');
    await expect(split).not.toHaveAttribute('data-side', 'open');
    await expect(peek(page)).toContainText('esc to interrupt');
    expect(await interrupts(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await interrupts(page)).length).toBe(1);
  });

  test('Escape on the quota popover leaves the pane alone', async ({ page }) => {
    await open(page);
    await runCommand(page, '/context');
    await pill(page, 'Claude').click();
    await expect(page.locator('.quota-pop')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.quota-pop')).toHaveCount(0);
    await expect(peek(page)).toBeVisible();
  });

  test('each pane has its own panel, and Escape reaches only the focused one', async ({ page }) => {
    await page.goto('./?panes=2');
    const panes = page.locator('.gui-pane');
    await expect(panes).toHaveCount(2);
    for (const index of [0, 1]) {
      const input = panes.nth(index).locator('.prompt-ta');
      await input.click();
      await input.fill('/context');
      await input.press('Enter');
      await expect(panes.nth(index).locator('.peek-panel')).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(panes.nth(1).locator('.peek-panel')).toHaveCount(0);
    await expect(panes.nth(0).locator('.peek-panel')).toBeVisible();
  });

  test('closing from inside the panel puts focus back in the composer', async ({ page }) => {
    await open(page);
    await runCommand(page, '/context');
    await peek(page).getByRole('button', { name: 'Keep in chat' }).focus();
    await page.keyboard.press('Escape');
    await expect(peek(page)).toHaveCount(0);
    await expect(composer(page)).toBeFocused();
  });

  test('a compaction Isagi did not start leaves /usage open and /context follows it', async ({
    page,
  }) => {
    await open(page);
    await runCommand(page, '/usage');
    await push(page, compacting(null));
    await expect(peek(page)).toContainText('/usage');
    await finish(page, compacted('compaction-1', 'auto'));
    await expect(pane(page).locator('.seam-wrap')).toContainText('Auto-compacted');
    await expect(pane(page).locator('.seam-wrap')).toHaveCSS('visibility', 'visible');
    await expect(peek(page)).toContainText('/usage');
    await runCommand(page, '/context');
    await push(page, compacting(null));
    await expect(peek(page)).toContainText('Compacting the conversation');
  });

  test('stopped, failed and pointless compactions leave one plain line', async ({ page }) => {
    await open(page);
    const chat = pane(page).locator('.chat-scroll');
    const end = async (code: string) => {
      await runCommand(page, '/compact');
      await expect(peek(page)).toContainText('Compacting the conversation');
      await push(page, stopped);
      await push(page, notice(code));
      await push(page, settled);
      await expect(peek(page)).toHaveCount(0);
    };
    await end('compaction_nothing_to_compact');
    await expect(chat).toContainText('Nothing to compact yet.');
    await end('compaction_interrupted');
    await expect(chat).toContainText('Compaction stopped. Nothing changed.');
    await end('compaction_failed');
    await expect(chat).toContainText("Claude Code couldn't compact this conversation.");
    await chat.getByRole('button', { name: 'Try again' }).click();
    await expect(peek(page)).toContainText('Compacting the conversation');
    await expect(chat.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    expect(await compacts(page)).toHaveLength(4);
    await expect(pane(page).locator('.seam-wrap')).toHaveCount(0);
  });

  test('nothing to compact in an empty chat is a note, and a queued one closes the panel', async ({
    page,
  }) => {
    await open(page);
    await page.evaluate(() => window.guiChat!.onCompact('empty_session'));
    await runCommand(page, '/compact');
    await expect(pane(page).locator('.deck-wrap')).toContainText('Nothing to compact yet.');
    await expect(composer(page)).toHaveValue('');
    await expect(peek(page)).toHaveCount(0);

    await page.evaluate(() => window.guiChat!.onCompact('queue'));
    await runCommand(page, '/context');
    await peek(page).getByRole('button', { name: 'Compact now' }).click();
    await expect(peek(page)).toHaveCount(0);
    await expect(pane(page).locator('.deck-strip-stack')).toContainText('/compact');
  });

  test('a reconnect mid-compaction keeps the panel, and one after it does not replay the result', async ({
    page,
  }) => {
    await open(page);
    await runCommand(page, '/compact');
    await page.evaluate(() => window.guiChat!.dropStreams());
    await expect(peek(page)).toContainText('Compacting the conversation');
    await expect
      .poll(async () => (await requests(page)).filter((r) => r.path.endsWith('/events')).length)
      .toBeGreaterThan(1);
    await finish(page);
    await expect(peek(page)).toContainText('done in 38s');
    await page.evaluate(() => window.guiChat!.dropStreams());
    await expect(peek(page)).toHaveCount(0);
    await expect(pane(page).locator('.seam-wrap')).toHaveCSS('visibility', 'visible');
  });

  test('kept readings stay as they were when the numbers move on', async ({ page }) => {
    await open(page, '?quotas=hold');
    await setQuotas(page, [quota('claude', grouped(fiveHour(10), weekly(81)))]);
    await page.evaluate(() => window.guiChat!.releaseQuotas());
    await push(page, usage(184_000));
    await runCommand(page, '/context');
    await peek(page).getByRole('button', { name: 'Keep in chat' }).click();
    await expect(peek(page)).toHaveCount(0);
    await runCommand(page, '/usage');
    await peek(page).getByRole('button', { name: 'Keep in chat' }).click();
    const kept = pane(page).locator('.snap');
    await expect(kept).toHaveCount(2);
    const before = await kept.allTextContents();
    expect(before[0]).toContain('184k (92%) used');
    expect(before[1]).toContain('Weekly runs out around');

    await push(page, usage(47_000));
    await setQuotas(page, [quota('claude', grouped(fiveHour(99), weekly(99)))]);
    await pill(page, 'Claude').click();
    await page.keyboard.press('Escape');
    await runCommand(page, '/context');
    await expect(peek(page)).toContainText('47k (24%) used');
    expect(await kept.allTextContents()).toEqual(before);
  });

  test('a kept stale reading carries its own time and outlives a refresh', async ({ page }) => {
    await open(page, '?quotas=hold');
    const fetched = new Date(Date.now() - 3 * HOUR);
    await setQuotas(page, [
      quota('claude', {
        ...grouped(fiveHour(20), weekly(81)),
        fetchedAt: fetched.toISOString(),
        consecutiveFailures: 2,
      }),
    ]);
    await page.evaluate(() => window.guiChat!.releaseQuotas());
    await runCommand(page, '/usage');
    await peek(page).getByRole('button', { name: 'Keep in chat' }).click();
    const kept = pane(page).locator('.snap');
    // Read in the page: Node and Chromium can carry different time zone data.
    const clock = await page.evaluate((time) => {
      const date = new Date(time);
      return [date.getHours(), date.getMinutes()]
        .map((part) => String(part).padStart(2, '0'))
        .join(':');
    }, fetched.getTime());
    await expect(kept.locator('time')).toContainText(clock);
    const before = await kept.textContent();

    await runCommand(page, '/usage');
    await setQuotas(page, [quota('claude', grouped(fiveHour(98), weekly(99)))]);
    await peek(page).getByRole('button', { name: 'Refresh' }).click();
    await expect(peek(page)).toContainText('99%');
    expect(await kept.textContent()).toBe(before);
  });

  test('refused instructions stay in the draft', async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.guiChat!.onCompact('instructions_unsupported'));
    await runCommand(page, '/compact the auth decisions');
    await expect(pane(page).locator('.deck-wrap')).toContainText("doesn't accept instructions");
    await expect(composer(page)).toHaveValue('/compact the auth decisions');
  });

  test('a compaction lost to a dropped stream gives Compact now back', async ({ page }) => {
    await open(page);
    await page.evaluate(() => window.guiChat!.onCompact('lost'));
    await runCommand(page, '/context');
    await peek(page).getByRole('button', { name: 'Compact now' }).click();
    await expect.poll(async () => (await compacts(page)).length).toBe(1);
    await expect(peek(page).getByRole('button', { name: 'Compact now' })).toBeEnabled();
  });

  test('keeping a reading in an empty chat does not offer to compact it', async ({ page }) => {
    await page.goto('./?empty=1');
    await composer(page).waitFor();
    await push(page, usage(42_000));
    await runCommand(page, '/context');
    await peek(page).getByRole('button', { name: 'Keep in chat' }).click();
    await runCommand(page, '/context');
    await expect(peek(page)).toContainText('42k (21%) used');
    await expect(peek(page).getByRole('button', { name: 'Compact now' })).toHaveCount(0);
  });

  test('/usage draws whichever windows the harness reports', async ({ page }) => {
    const layouts = [
      { buckets: [monthly(37)], slots: 30 },
      { buckets: [fiveHour(20), weekly(30)], slots: 12 },
      { buckets: [fiveHour(20), weekly(30), monthly(40)], slots: 42 },
      { buckets: [windowOf('t', 'Team', 'other', null, 95, null)], slots: 1 },
    ];
    for (const { buckets, slots } of layouts) {
      await page.goto('./?quotas=hold');
      await composer(page).waitFor();
      await setQuotas(page, [quota('claude', grouped(...buckets))]);
      await page.evaluate(() => window.guiChat!.releaseQuotas());
      await runCommand(page, '/usage');
      await expect(peek(page).locator('.quota-tape')).toHaveCount(buckets.length);
      await expect(peek(page).locator('.quota-slot')).toHaveCount(slots);
      await expect(pill(page, 'Claude').locator('.quota-tape')).toHaveCount(
        Math.min(2, buckets.length),
      );
    }
    await expect(peek(page)).toContainText('Only 5% left.');
  });

  test('windows stack in one column in a narrow pane and the last one can be reached', async ({
    page,
  }) => {
    await page.goto('./?quotas=hold&width=420');
    await composer(page).waitFor();
    await setQuotas(page, [quota('claude', grouped(fiveHour(20), weekly(30), monthly(40)))]);
    await page.evaluate(() => window.guiChat!.releaseQuotas());
    await runCommand(page, '/usage');
    const tapes = peek(page).locator('.quota-tape');
    await expect(tapes).toHaveCount(3);
    const boxes = await Promise.all([0, 1, 2].map((index) => tapes.nth(index).boundingBox()));
    expect(new Set(boxes.map((box) => Math.round(box!.x))).size).toBe(1);
    const keep = peek(page).getByRole('button', { name: 'Keep in chat' });
    // A real click: it fails if the composer sits over the button after scrolling.
    await keep.click();
    await expect(pane(page).locator('.snap')).toHaveCount(1);
  });

  test('a harness without plan limits shows what the session cost', async ({ page }) => {
    await open(page, '?harness=pi');
    await push(page, usage(42_000));
    await runCommand(page, '/usage');
    await expect(peek(page)).toContainText('$1.84 this session');
    await expect(peek(page)).toContainText('412k tokens in');
    await expect(peek(page)).toContainText("Pi doesn't report plan limits.");
    await expect(peek(page).getByRole('button', { name: 'Keep in chat' })).toHaveCount(0);
  });
});

test.describe('themes', () => {
  const tokens = (page: Page) =>
    page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      const dot = document.querySelector('.wait-dot');
      return {
        fg: root.getPropertyValue('--color-fg').trim(),
        cyan: root.getPropertyValue('--color-cyan').trim(),
        shelfDot: dot === null ? null : getComputedStyle(dot).backgroundColor,
        paneText: getComputedStyle(document.querySelector('.gui-pane .md')!).color,
      };
    });

  test('Macchiato and Latte paint the chat from their own tokens', async ({ page }) => {
    await open(page);
    await play(page, 'approval');
    const dark = await tokens(page);
    await open(page, '?theme=light');
    await play(page, 'approval');
    const light = await tokens(page);
    expect(dark.fg).toBe('#cad3f5');
    expect(light.fg).toBe('#4c4f69');
    expect(dark.shelfDot).not.toBeNull();
    expect(dark.shelfDot).not.toBe(light.shelfDot);
    expect(dark.paneText).not.toBe(light.paneText);
    expect(dark.cyan).not.toBe(light.cyan);
  });

  test('verbosity reaches the pane', async ({ page }) => {
    await open(page, '?verbosity=high');
    await expect(pane(page)).toHaveAttribute('data-verbosity', 'high');
  });
});

test.describe('acceptance regressions: strip, spawn status, Overview, rows, local cards', () => {
  test('the Overview stays hidden when spawns arrive on a pane too narrow for the right gutter', async ({
    page,
  }) => {
    await open(page);
    const overview = page.getByRole('region', { name: 'Pane activity overview' });
    await expect(overview).toBeHidden();
    await play(page, 'spawns');
    await expect(page.locator('.spawn-btn', { hasText: 'Audit driver handoff' })).toBeVisible();
    await expect(overview).toBeHidden();
  });

  test('row, Overview and sidebar agree when a script-only workflow finishes', async ({ page }) => {
    await open(page, '?harness=antigravity');
    await play(page, 'agyWorkflow');
    await page.evaluate(() => {
      const now = Date.now();
      window.guiChat!.push({
        _tag: 'SpawnUpserted',
        spawn: {
          id: 'wf-1',
          kind: 'workflow',
          title: 'Handoff verification',
          subtitle: null,
          status: 'completed',
          parentToolUseId: null,
          stretches: [{ state: 'ended', startedAt: now - 20_000, endedAt: now - 8_000 }],
          canReply: false,
          canStop: false,
          workflow: {
            runId: 'run-1',
            taskId: null,
            workflowName: 'Handoff verification',
            tabs: ['script'],
            script: 'adr = agent("Inspect ADR 0007")',
            scriptLanguage: 'python',
            phases: [],
            agents: [],
            totalTokens: null,
            totalToolCalls: null,
            summary: null,
          },
        },
      } as never);
    });
    const row = page.locator('.spawn-btn', { hasText: 'Handoff verification' });
    await expect(row.locator('.spawn-status')).toHaveText('done');
    await expect(row.locator('.job-time')).toHaveText('12s');
    await row.click();
    const panel = page.getByRole('complementary', { name: 'Activity sidebar' });
    await expect(panel.locator('.wf-meta')).toContainText('done');
    await expect(panel.locator('.wf-meta')).toContainText('12s');
    await expect(panel.locator('.wf-meta')).not.toContainText('running');
    await expect(panel.locator('.wf-meta .ov-state-dot.run')).toHaveCount(0);
  });

  test('with the sidebar open, a spawn row keeps its title and truncates the status', async ({
    page,
  }) => {
    await open(page, '?width=960');
    await expect(pane(page)).toHaveAttribute('data-side-overlay', 'false');
    await play(page, 'spawns');
    await page.evaluate(() => {
      const now = Date.now();
      window.guiChat!.push({
        _tag: 'SpawnUpserted',
        spawn: {
          id: 'shell-1',
          kind: 'shell',
          title: 'pnpm dev',
          subtitle:
            '/private/tmp/isagi-acceptance/worktrees/one/two/three/four/five/six/scripts/dev-server.sh',
          status: 'completed',
          parentToolUseId: null,
          stretches: [{ state: 'ended', startedAt: now, endedAt: now }],
          canReply: false,
          canStop: false,
          outputTail: 'ready',
        },
      } as never);
    });
    await page.locator('.spawn-btn', { hasText: 'Audit driver handoff' }).click();
    await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'open');
    const row = page.locator('.spawn-btn', { hasText: 'pnpm dev' });
    const title = row.locator('.spawn-title');
    // The title is drawn whole; the long path is what gives way.
    await expect
      .poll(() => title.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
      .toBe(true);
    expect((await title.boundingBox())!.width).toBeGreaterThan(40);
    const status = row.locator('.spawn-status');
    await expect
      .poll(() => status.evaluate((node) => node.scrollWidth > node.clientWidth))
      .toBe(true);
  });

  test('a kept snapshot below the fold scrolls into view', async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      for (let index = 0; index < 30; index += 1) {
        window.guiChat!.push({
          _tag: 'Entry',
          entry: {
            _tag: 'text',
            parentToolUseId: null,
            text: `Paragraph ${index}: the registry rebinds the live SDK session in place, so the transcript grows well past one screen.`,
          },
        } as never);
      }
    });
    const scroller = pane(page).locator('.chat-scroll');
    await expect
      .poll(() => scroller.evaluate((node) => node.scrollHeight > node.clientHeight * 1.5))
      .toBe(true);
    // Scroll up away from the bottom, then keep a reading.
    await scroller.evaluate((node) => {
      node.scrollTop = 0;
    });
    await runCommand(page, '/usage');
    await peek(page).getByRole('button', { name: 'Keep in chat' }).click();
    await expect(pane(page).locator('.snap')).toBeInViewport();
  });
});

test.describe('empty chat stage', () => {
  test('centers the composer beneath the hero, keeps clear while typing, and docks to the bottom on send', async ({
    page,
  }) => {
    await page.goto('./?empty=1');
    const body = pane(page).locator('.chat-body');
    const hero = pane(page).locator('.chat-empty-hero');
    const deck = pane(page).locator('.deck-wrap');

    await expect(body).toHaveAttribute('data-empty', 'true');
    await expect(hero).toBeVisible();
    // Starter screen keeps the composer flat (no drop shadow) until a message is sent.
    expect(
      await pane(page)
        .locator('.deck-box')
        .evaluate((node) => getComputedStyle(node).boxShadow),
    ).toBe('none');

    const bodyBox = (await body.boundingBox())!;
    const heroBox = (await hero.boundingBox())!;
    const deckBox = (await deck.boundingBox())!;

    // The deck sits near the middle of the pane, clearly above the bottom edge, and below the hero.
    expect(deckBox.y).toBeGreaterThan(bodyBox.y + bodyBox.height * 0.35);
    expect(bodyBox.y + bodyBox.height - (deckBox.y + deckBox.height)).toBeGreaterThan(100);
    expect(heroBox.y + heroBox.height).toBeLessThan(deckBox.y);

    // An opened footer popover on the empty screen stays strictly inside `.chat-body`.
    await pane(page).locator('.model-pill').click();
    const modelPop = pane(page).locator('.ctrl-pop.open');
    await expect(modelPop).toBeVisible();
    const popBox = (await modelPop.boundingBox())!;
    expect(popBox.y + popBox.height).toBeLessThanOrEqual(bodyBox.y + bodyBox.height + 1);
    await page.keyboard.press('Escape');
    await expect(modelPop).toHaveCount(0);

    // Multi-line typing expands downward without pushing the deck into the hero above it.
    await composer(page).fill('line one\nline two\nline three');
    const grownDeckBox = (await deck.boundingBox())!;
    const heroAfterType = (await hero.boundingBox())!;
    expect(Math.abs(grownDeckBox.y - deckBox.y)).toBeLessThan(2);
    expect(heroAfterType.y + heroAfterType.height).toBeLessThan(grownDeckBox.y);

    // Sending flips out of empty, triggers the GPU docking transition, and lands at the bottom.
    await composer(page).press('Enter');
    await expect(body).toHaveAttribute('data-empty', 'false');
    await expect(pane(page).locator('.user-band')).toContainText('line one');
    await expect(pane(page).locator('.chat-empty-stage')).toHaveCount(0);
    expect(
      await pane(page)
        .locator('.deck-box')
        .evaluate((node) => getComputedStyle(node).boxShadow),
    ).not.toBe('none');

    const dockedDeckBox = (await deck.boundingBox())!;
    expect(dockedDeckBox.y).toBeGreaterThan(deckBox.y + 80);
    expect(
      Math.abs(bodyBox.y + bodyBox.height - (dockedDeckBox.y + dockedDeckBox.height)),
    ).toBeLessThan(4);
  });

  test('a populated chat mounts docked at the bottom with no empty stage', async ({ page }) => {
    await open(page);
    await expect(pane(page).locator('.chat-body')).toHaveAttribute('data-empty', 'false');
    await expect(pane(page).locator('.chat-empty-stage')).toHaveCount(0);
    const bodyBox = (await pane(page).locator('.chat-body').boundingBox())!;
    const deckBox = (await pane(page).locator('.deck-wrap').boundingBox())!;
    expect(Math.abs(bodyBox.y + bodyBox.height - (deckBox.y + deckBox.height))).toBeLessThan(4);
  });

  test('under reduced motion, sending docks cleanly and clears the empty stage immediately', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('./?empty=1');
    const body = pane(page).locator('.chat-body');
    await expect(body).toHaveAttribute('data-empty', 'true');
    await composer(page).fill('Ship it');
    await composer(page).press('Enter');
    await expect(body).toHaveAttribute('data-empty', 'false');
    await expect(pane(page).locator('.chat-empty-stage')).toHaveCount(0);
  });
});

test.describe('interrupt, checklists and markdown rhythm', () => {
  test('Escape and the red Stop button interrupt a busy turn (after closing any open popover)', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'busy');
    const button = pane(page).locator('.send-icon-btn');
    await expect(button).toHaveAttribute('data-mode', 'stop');

    // Open a footer popover first: clicking a control keeps focus off the composer, and the first
    // Escape closes the popover without interrupting.
    await pane(page).locator('.model-pill').click();
    await expect(pane(page).locator('.ctrl-pop.open')).toBeVisible();
    await expect(pane(page).locator('.ctrl-pop.open .uni-search input')).toBeFocused();
    await expect(pane(page).locator('.prompt-ta')).not.toBeFocused();
    await page.keyboard.press('Escape');
    await expect(pane(page).locator('.ctrl-pop.open')).toHaveCount(0);
    expect(await bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(0);

    // Selecting text in the transcript leaves the selection intact instead of stealing focus.
    const band = pane(page).locator('.user-band .text').first();
    await band.dblclick();
    await expect(pane(page).locator('.prompt-ta')).not.toBeFocused();
    expect(await page.evaluate(() => window.getSelection()?.isCollapsed ?? true)).toBe(false);

    // Clicking the pane without selecting routes focus straight to the composer.
    await pane(page)
      .locator('.chat-scroll')
      .click({ position: { x: 24, y: 24 } });
    const textarea = pane(page).locator('.prompt-ta');
    await expect(textarea).toBeFocused();

    // With the slash menu open in the composer, the first Escape dismisses it without interrupting.
    await textarea.fill('/');
    await expect(pane(page).locator('.slash-pop.open')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(pane(page).locator('.slash-pop.open')).toHaveCount(0);
    expect(await bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(0);

    // Another editable input (e.g. a sidebar/modal input) still yields Escape and never interrupts.
    await page.evaluate(() => {
      const probe = document.createElement('input');
      probe.id = 'other-editable-probe';
      document.body.append(probe);
      probe.focus();
    });
    await page.keyboard.press('Escape');
    expect(await bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(0);
    await page.evaluate(() => document.getElementById('other-editable-probe')?.remove());

    // Clicking back into the pane focuses the composer, and unclaimed Escape interrupts the turn.
    await pane(page)
      .locator('.chat-scroll')
      .click({ position: { x: 24, y: 24 } });
    await expect(textarea).toBeFocused();
    await page.keyboard.press('Escape');
    await expect.poll(() => bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(1);
    await expect(button).toHaveAttribute('data-mode', 'send');
    await textarea.fill('');

    // Clicking the red Stop button interrupts too.
    await play(page, 'busy');
    await expect(button).toHaveAttribute('data-mode', 'stop');
    await button.click();
    await expect.poll(() => bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(2);
    await expect(button).toHaveAttribute('data-mode', 'send');
  });

  test('markdown blocks keep real heading and paragraph margins, and task checklists dock above the composer', async ({
    page,
  }) => {
    await open(page);
    await play(page, 'busy');
    await page.evaluate(() => {
      window.guiChat!.push({
        _tag: 'Entry',
        entry: {
          _tag: 'checklist',
          parentToolUseId: null,
          steps: [
            { state: 'done', title: 'Update copy' },
            { state: 'in_progress', title: 'Wire Escape' },
            { state: 'pending', title: 'Verify' },
          ],
        },
      } as never);
      window.guiChat!.push({
        _tag: 'Entry',
        entry: {
          _tag: 'text',
          parentToolUseId: null,
          text: '### First\n\nParagraph one.\n\n### Second\n\nParagraph two.',
        },
      } as never);
    });

    // Main-thread checklist docks onto the composer (not inline in the transcript) and toggles.
    await expect(pane(page).locator('.chat-scroll .step-list')).toHaveCount(0);
    const todoStrip = pane(page).locator('.todo-strip');
    const todoToggle = todoStrip.locator('.todo-strip-toggle');
    await expect(todoStrip).toBeVisible();
    await expect(todoStrip).toHaveAttribute('data-state', 'active');
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(todoStrip.locator('.step-row')).toHaveCount(3);
    await expect(todoStrip).not.toContainText('[in_progress]');

    // Clicking toggles collapse and expand.
    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
    await todoToggle.click();
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'true');

    // Completing all steps while the turn is still running auto-collapses to a quiet done bar.
    await page.evaluate(() => {
      window.guiChat!.push({
        _tag: 'Entry',
        entry: {
          _tag: 'checklist',
          parentToolUseId: null,
          steps: [
            { state: 'done', title: 'Update copy' },
            { state: 'done', title: 'Wire Escape' },
            { state: 'done', title: 'Verify' },
          ],
        },
      } as never);
    });
    await expect(todoStrip).toHaveAttribute('data-state', 'done');
    await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(todoStrip).toContainText('All tasks complete');

    // Stacking with an approved PlanStrip steps PlanStrip to tier 2 above TodoStrip.
    await page.evaluate(() => {
      window.guiChat!.push({
        _tag: 'PlanApproved',
        plan: {
          title: 'Docked stack plan',
          markdown: '# Docked stack plan',
          buildMode: 'auto',
          approvedAt: Date.now(),
          nativeSessionId: 'native-1',
          version: 1,
        },
      } as never);
    });
    await expect(pane(page).locator('.plan-strip')).toHaveAttribute('data-tier', '2');

    // Once the turn finishes, the completed checklist leaves the composer and PlanStrip widens back.
    await page.evaluate(() => {
      window.guiChat!.push({ _tag: 'Settled' } as never);
    });
    await expect(pane(page).locator('.todo-strip')).toHaveCount(0);
    await expect(pane(page).locator('.plan-strip')).not.toHaveAttribute('data-tier', '2');

    const reply = pane(page).locator('.chat-scroll .md').last();
    const secondHeadingTop = await reply
      .locator('h3', { hasText: 'Second' })
      .evaluate((node) => parseFloat(getComputedStyle(node).marginTop));
    const firstParagraphBottom = await reply
      .locator('p', { hasText: 'Paragraph one.' })
      .evaluate((node) => parseFloat(getComputedStyle(node).marginBottom));
    expect(secondHeadingTop).toBeGreaterThanOrEqual(12);
    expect(firstParagraphBottom).toBeGreaterThanOrEqual(10);
  });

  test('right-clicking markdown links opens the link menu and copies path, address, or text', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const copied: string[] = [];
      (window as unknown as { copiedByTest?: string[] }).copiedByTest = copied;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await open(page);
    await play(page, 'busy');

    await page.evaluate(() => {
      window.guiChat!.push({
        _tag: 'Entry',
        entry: {
          _tag: 'text',
          parentToolUseId: null,
          text: 'See [Markdown.tsx](file:///Users/ada/Isagi/Markdown.tsx) and [Docs](https://example.com/docs).',
        },
      } as never);
    });

    const fileLink = pane(page).locator('.md .md-file-link', { hasText: 'Markdown.tsx' });
    await expect(fileLink).toBeVisible();
    await fileLink.click({ button: 'right' });

    const copyPath = page.getByRole('menuitem', { name: 'Copy path' });
    await expect(copyPath).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Copy link text' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Split Right' })).toHaveCount(0);

    await copyPath.click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { copiedByTest?: string[] }).copiedByTest),
      )
      .toEqual(['/Users/ada/Isagi/Markdown.tsx']);

    await fileLink.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copy link text' }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { copiedByTest?: string[] }).copiedByTest),
      )
      .toEqual(['/Users/ada/Isagi/Markdown.tsx', 'Markdown.tsx']);

    const webLink = pane(page).locator('.md a', { hasText: 'Docs' });
    await webLink.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Open link' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Copy link address' }).click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { copiedByTest?: string[] }).copiedByTest),
      )
      .toEqual(['/Users/ada/Isagi/Markdown.tsx', 'Markdown.tsx', 'https://example.com/docs']);
  });

  test('selected skills flow inline on the first line while multi-line text wraps below at full width', async ({
    page,
  }) => {
    await open(page);
    const textarea = composer(page);
    await textarea.fill('/rev');
    await expect(pane(page).locator('.slash-pop.open')).toBeVisible();
    await textarea.press('Enter');

    const chip = pane(page).locator('.skill-chip');
    await expect(chip).toContainText('/review');

    await textarea.fill('First line\nSecond line\nThird line');

    const field = pane(page).locator('.prompt-field');
    const [fieldBox, chevBox, chipBox, chipLayoutWidth, textareaBox, textIndent] =
      await Promise.all([
        field.boundingBox(),
        pane(page).locator('.prompt-chev').boundingBox(),
        chip.boundingBox(),
        chip.evaluate((node) => (node as HTMLElement).offsetWidth),
        textarea.boundingBox(),
        textarea.evaluate((node) => Number.parseFloat(getComputedStyle(node).textIndent)),
      ]);
    expect(fieldBox).not.toBeNull();
    expect(chevBox).not.toBeNull();
    expect(chipBox).not.toBeNull();
    expect(textareaBox).not.toBeNull();

    // The skill chip shares the first line with the prompt chevron.
    expect(Math.abs(chipBox!.y - chevBox!.y)).toBeLessThanOrEqual(4);
    // The textarea starts on the same first line, spans the full prompt field width, and indents
    // only the first line past the skill chip so lines 2+ wrap underneath it.
    expect(Math.abs(textareaBox!.y - chipBox!.y)).toBeLessThanOrEqual(4);
    expect(Math.abs(textareaBox!.x - fieldBox!.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(textareaBox!.width - fieldBox!.width)).toBeLessThanOrEqual(2);
    expect(textIndent).toBe(chipLayoutWidth + 6);
    // Three lines at 24px line-height = 72px (not pushed onto a fourth line below the chip).
    expect(textareaBox!.height).toBeCloseTo(72, 0);

    // When text exceeds the composer max-height and scrolls, the skill chip scrolls with line 1.
    await textarea.fill('1\n2\n3\n4\n5\n6\n7\n8');
    const chipTopBeforeScroll = (await chip.boundingBox())!.y;
    const scrolled = await field.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      return {
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
      };
    });
    expect(scrolled.clientHeight).toBeLessThanOrEqual(110);
    expect(scrolled.scrollTop).toBeGreaterThan(0);
    const chipTopAfterScroll = (await chip.boundingBox())!.y;
    expect(chipTopAfterScroll).toBeLessThan(chipTopBeforeScroll - 20);

    // Removing the skill with Backspace at index 0 resets the first-line indent back to zero.
    await textarea.focus();
    await textarea.evaluate((node) => {
      (node as HTMLTextAreaElement).setSelectionRange(0, 0);
    });
    await textarea.press('Backspace');
    await expect(chip).toHaveCount(0);
    const resetIndent = await textarea.evaluate((node) =>
      Number.parseFloat(getComputedStyle(node).textIndent),
    );
    expect(resetIndent).toBe(0);

    // Typing a leading slash at caret 0 before existing text opens the switcher, activates the
    // chosen skill chip, preserves the existing text, and restores the caret to 0.
    await textarea.fill('fix this bug');
    await textarea.evaluate((node) => {
      (node as HTMLTextAreaElement).setSelectionRange(0, 0);
    });
    await textarea.pressSequentially('/rev');
    await expect(pane(page).locator('.slash-pop.open')).toBeVisible();
    await textarea.press('Enter');
    await expect(chip).toHaveText('/review');
    await expect(textarea).toHaveValue('fix this bug');
    const caretAfterSelect = await textarea.evaluate((node) => ({
      start: (node as HTMLTextAreaElement).selectionStart,
      end: (node as HTMLTextAreaElement).selectionEnd,
    }));
    expect(caretAfterSelect).toEqual({ start: 0, end: 0 });
  });

  test('hover message metadata sits out of flow without inflating inter-message gaps', async ({
    page,
  }) => {
    await open(page);
    const userWrap = pane(page).locator('.user-band-wrap').first();
    const userBand = userWrap.locator('.user-band');
    const firstAssistantRow = pane(page).locator('.measure .gutter').first();
    const meta = userWrap.locator('.msg-meta');

    const [wrapBox, bandBox, nextBox] = await Promise.all([
      userWrap.boundingBox(),
      userBand.boundingBox(),
      firstAssistantRow.boundingBox(),
    ]);
    expect(wrapBox).not.toBeNull();
    expect(bandBox).not.toBeNull();
    expect(nextBox).not.toBeNull();

    // `.msg-meta` is out of flow, so `.user-band-wrap` matches `.user-band` height and the gap
    // to the next row stays at the intended 18px measure rhythm (not 38px).
    expect(Math.abs(wrapBox!.height - bandBox!.height)).toBeLessThanOrEqual(1);
    expect(nextBox!.y - (wrapBox!.y + wrapBox!.height)).toBeCloseTo(18, 0);

    // Hovering the user message reveals `.msg-meta` right below it and makes its buttons interactive.
    await userBand.hover();
    await expect(meta).toHaveCSS('opacity', '1');
    await expect(meta).toHaveCSS('pointer-events', 'auto');
    const metaBox = await meta.boundingBox();
    expect(metaBox).not.toBeNull();
    expect(Math.abs(metaBox!.y - (wrapBox!.y + wrapBox!.height))).toBeLessThanOrEqual(2);
  });

  test('Shift+Up and Shift+Down in the composer cycle reasoning effort without selecting text', async ({
    page,
  }) => {
    await open(page);
    const modelPill = pane(page).locator('.model-pill');
    const textarea = composer(page);

    await expect(modelPill).toContainText('Medium');
    await textarea.click();
    await textarea.fill('first line\nsecond line');

    await textarea.press('Shift+ArrowUp');
    await expect(modelPill).toContainText('High');
    // Shift+Up was prevented so the textarea did not extend a text selection.
    const selectionAfterUp = await textarea.evaluate((node) => ({
      start: (node as HTMLTextAreaElement).selectionStart,
      end: (node as HTMLTextAreaElement).selectionEnd,
    }));
    expect(selectionAfterUp.start).toBe(selectionAfterUp.end);

    await textarea.press('Shift+ArrowUp');
    await expect(modelPill).toContainText('Low');

    await textarea.press('Shift+ArrowDown');
    await expect(modelPill).toContainText('High');

    await textarea.press('Shift+ArrowDown');
    await expect(modelPill).toContainText('Medium');

    await expect
      .poll(() => bodiesOf(page, 'PATCH', /\/settings$/))
      .toEqual([{ effort: 'high' }, { effort: 'low' }, { effort: 'high' }, { effort: 'medium' }]);

    // When focus leaves the composer, Shift+Up does not cycle effort.
    await textarea.evaluate((node) => (node as HTMLTextAreaElement).blur());
    await page.keyboard.press('Shift+ArrowUp');
    await expect(modelPill).toContainText('Medium');
    expect(await bodiesOf(page, 'PATCH', /\/settings$/)).toEqual([
      { effort: 'high' },
      { effort: 'low' },
      { effort: 'high' },
      { effort: 'medium' },
    ]);
  });

  test('rapid Shift+Up presses while a settings PATCH is in flight step from pending intent in order', async ({
    page,
  }) => {
    await open(page);
    const modelPill = pane(page).locator('.model-pill');
    const textarea = composer(page);

    await expect(modelPill).toContainText('Medium');
    await textarea.click();

    await page.evaluate(() => window.guiChat!.holdSettings());
    await textarea.press('Shift+ArrowUp');
    await textarea.press('Shift+ArrowUp');

    // Only the first PATCH is in flight while held; the second is queued from the pending target.
    await expect.poll(() => bodiesOf(page, 'PATCH', /\/settings$/)).toEqual([{ effort: 'high' }]);

    await page.evaluate(() => window.guiChat!.releaseSettings());
    await expect(modelPill).toContainText('Low');
    await expect
      .poll(() => bodiesOf(page, 'PATCH', /\/settings$/))
      .toEqual([{ effort: 'high' }, { effort: 'low' }]);
  });
});

test.describe('chat artifacts', () => {
  const plan = {
    key: '/work/repo/docs/plan.md',
    source: 'file',
    format: 'markdown',
    name: 'plan.md',
    displayPath: 'docs/plan.md',
    location: '/work/repo/docs/plan.md',
  } as const;
  const report = {
    key: '/work/repo/out/report.html',
    source: 'file',
    format: 'html',
    name: 'report.html',
    displayPath: 'out/report.html',
    location: '/work/repo/out/report.html',
  } as const;

  const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Activity sidebar' });
  const probes = (page: Page) => bodiesOf(page, 'POST', /\/gui\/artifacts\/probe$/);
  const reads = (page: Page) => bodiesOf(page, 'POST', /\/gui\/artifacts\/read$/);
  const opens = (page: Page) => bodiesOf(page, 'POST', /\/gui\/artifacts\/open$/);

  async function pushReply(page: Page, value: string) {
    await page.evaluate(
      (reply) =>
        window.guiChat!.push({
          _tag: 'Entry',
          entry: { _tag: 'text', parentToolUseId: null, text: reply, createdAt: Date.now() },
        } as never),
      value,
    );
  }

  async function setArtifact(
    page: Page,
    candidates: readonly string[],
    artifact: ArtifactDescriptorWire,
    content: string | null,
  ) {
    await page.evaluate(
      ([names, descriptor, body]) =>
        window.guiChat!.setArtifact(names as never, descriptor as never, body as never),
      [candidates, artifact, content] as const,
    );
  }

  test('a file named before it exists gets its chip once a later reply names it again', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 860 });
    await open(page);
    await pushReply(page, "I'll write the plan to `docs/plan.md`.");
    await expect.poll(() => probes(page)).toEqual([{ candidates: ['docs/plan.md'] }]);
    await expect(page.locator('.art-chip')).toHaveCount(0);

    await setArtifact(page, ['docs/plan.md'], plan, '# Plan');
    await pushReply(page, 'Done, see [the plan](docs/plan.md).');
    await expect
      .poll(() => probes(page))
      .toEqual([{ candidates: ['docs/plan.md'] }, { candidates: ['docs/plan.md'] }]);
    // Both replies name the file that now exists, so both show it.
    await expect(page.locator('.art-chip')).toHaveCount(2);
    await expect(page.locator('.md-file-link[data-artifact="true"]')).toHaveCount(1);
  });

  test('a chip or a verified link opens the viewer; a modified click does not; Overview lists it once', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 860 });
    await open(page);
    await setArtifact(page, ['docs/plan.md'], plan, '# Plan\n\nStep one.');
    await pushReply(page, 'Wrote docs/plan.md.');
    await pushReply(page, 'Again: [the plan](docs/plan.md).');
    await expect(page.locator('.art-chip')).toHaveCount(2);
    const link = page.locator('.md-file-link[data-artifact="true"]');

    await link.click({ modifiers: ['ControlOrMeta'] });
    await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
    expect(await opens(page)).toEqual([]);

    await page.locator('.art-chip').first().click();
    await expect(sidebar(page).locator('.side-head-title')).toHaveText('plan.md');
    await expect(sidebar(page).locator('.md h1')).toHaveText('Plan');
    await link.click();
    await expect.poll(() => opens(page)).toHaveLength(2);

    await sidebar(page).getByRole('button', { name: 'Close (Esc)' }).click();
    const overview = page.getByRole('region', { name: 'Pane activity overview' });
    await expect(overview).toBeVisible();
    const rows = overview.locator('[data-overview-artifacts] .ov-row');
    await expect(rows).toHaveCount(1);
    await rows.click();
    await expect(sidebar(page).locator('.side-head-title')).toHaveText('plan.md');
  });

  test('Refresh reads the file again, and a deleted file says so until it is back', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 860 });
    await open(page);
    await setArtifact(page, ['docs/plan.md'], plan, '# Plan v1');
    await pushReply(page, 'See docs/plan.md.');
    await page.locator('.art-chip').click();
    const panel = sidebar(page);
    await expect(panel.locator('.md h1')).toHaveText('Plan v1');

    await setArtifact(page, ['docs/plan.md'], plan, '# Plan v2');
    await panel.getByRole('button', { name: 'Refresh' }).click();
    await expect(panel.locator('.md h1')).toHaveText('Plan v2');
    await panel.getByRole('button', { name: 'Raw' }).click();
    await expect(panel.locator('[data-artifact-raw]')).toContainText('# Plan v2');

    await setArtifact(page, ['docs/plan.md'], plan, null);
    await panel.getByRole('button', { name: 'Refresh' }).click();
    await expect(panel.getByRole('alert')).toContainText('File no longer exists');
    await setArtifact(page, ['docs/plan.md'], plan, '# Plan v3');
    await panel.getByRole('button', { name: 'Check again' }).click();
    await expect(panel.locator('[data-artifact-raw]')).toContainText('# Plan v3');
    expect(await reads(page)).toHaveLength(4);
  });

  test.describe('as a live page', () => {
    const site = {
      key: 'https://example.com/a',
      source: 'url',
      format: 'html',
      name: 'example.com/a',
      displayPath: 'example.com/a',
      location: 'https://example.com/a',
    } as const;
    const REPORT_URL = 'file:///work/repo/out/report.html';
    const pageId = (count: number) => `ephemeral:${String(count).padStart(8, '0')}`;

    interface FakeStream {
      readonly targetId: string;
      readonly state: (patch?: Record<string, unknown>) => void;
      readonly say: (message: unknown) => void;
      readonly close: (code: number) => void;
      readonly messages: unknown[];
    }

    /** Every stream the page opened, oldest first. `answers` decides whether one reports itself ready. */
    async function fakeStreams(page: Page, answers: () => boolean = () => true) {
      const streams: FakeStream[] = [];
      await page.routeWebSocket(/\/api\/v1\/browser\/targets\/([^/?]+)\/stream/, (ws) => {
        const targetId = decodeURIComponent(/\/targets\/([^/?]+)\/stream/.exec(ws.url())![1]!);
        const messages: unknown[] = [];
        const state = (patch: Record<string, unknown> = {}) =>
          ws.send(
            JSON.stringify({
              type: 'state',
              url: REPORT_URL,
              title: 'Report',
              canGoBack: false,
              canGoForward: false,
              isLoading: false,
              status: 'ready',
              devToolsTargetId: 'A1',
              debuggerPaused: false,
              viewport: {
                width: 440,
                height: 700,
                deviceScaleFactor: 2,
                presetId: 'responsive',
                orientation: 'portrait',
                mobile: false,
              },
              navigationError: null,
              // Nobody controls a sidebar page: only a pane's page has a holder.
              control: null,
              ...patch,
            }),
          );
        streams.push({
          targetId,
          state,
          say: (message) => ws.send(JSON.stringify(message)),
          messages,
          close: (code) => void ws.close({ code }),
        });
        ws.onMessage((message) => {
          if (typeof message === 'string') messages.push(JSON.parse(message));
        });
        if (answers()) state();
        else void ws.close({ code: 4404 });
      });
      return streams;
    }

    const created = (page: Page) => bodiesOf(page, 'POST', /^\/browser\/ephemeral$/);
    const promoted = (page: Page) => bodiesOf(page, 'POST', /^\/browser\/promote$/);
    const closed = async (page: Page) =>
      (await requests(page))
        .filter((request) => request.method === 'DELETE')
        .map((request) => decodeURIComponent(request.path.replace('/browser/ephemeral/', '')));
    const activated = (page: Page) => bodiesOf(page, 'PUT', /\/environment-focus$/);
    const address = (page: Page) => sidebar(page).locator('[data-artifact-address]');
    const tool = (page: Page, name: string) => sidebar(page).getByRole('button', { name });
    const chip = (page: Page, name: string) => page.locator('.art-chip', { hasText: name });
    const link = (page: Page, name: string) => page.locator('.reply-wrap').getByText(name);
    const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name });

    /** Opens the chat with the report verified, and shows it in the sidebar. */
    async function openReport(page: Page, reply = 'Report at out/report.html.', query = '') {
      await page.setViewportSize({ width: 1600, height: 860 });
      await open(page, query);
      await setArtifact(page, ['out/report.html'], report, '<h1>Report</h1>');
      await pushReply(page, reply);
      await expect(chip(page, 'report.html')).toBeVisible();
    }
    async function showReport(page: Page) {
      await openReport(page);
      await chip(page, 'report.html').click();
      await expect(sidebar(page).locator('[data-browser-connection="connected"]')).toBeVisible();
    }

    test.describe('on a phone', () => {
      test.use({
        viewport: { width: 390, height: 844 },
        contextOptions: { screen: { width: 390, height: 844 } },
        isMobile: true,
        hasTouch: true,
      });

      test('fingers scroll and tap it, and a field gets the keyboard, but it is never magnified', async ({
        page,
      }) => {
        const streams = await fakeStreams(page);
        await open(page);
        await setArtifact(page, ['out/report.html'], report, '<h1>Report</h1>');
        await pushReply(page, 'Report at out/report.html.');
        await chip(page, 'report.html').tap();
        await expect(sidebar(page).locator('[data-browser-connection="connected"]')).toBeVisible();
        const stream = streams[0]!;
        const messages = (type: string) =>
          (stream.messages as Record<string, unknown>[]).filter((message) => message.type === type);
        await expect.poll(() => messages('resize').length).toBeGreaterThan(0);
        // The panel slides in, so where it is and how large it is count only once it has stopped.
        let before = '';
        await expect
          .poll(
            async () => {
              const previous = before;
              before = JSON.stringify(
                await sidebar(page).locator('[data-browser-touch]').boundingBox(),
              );
              return before === previous;
            },
            { intervals: [200] },
          )
          .toBe(true);
        const size = messages('resize').at(-1) as { width: number; height: number };
        const viewport = {
          width: size.width,
          height: size.height,
          deviceScaleFactor: 2,
          presetId: 'responsive',
          orientation: 'portrait',
          mobile: false,
        };
        stream.state({ viewport });
        const canvas = sidebar(page).locator('[data-browser-canvas]');
        await expect(canvas).toHaveAttribute('data-browser-zoom', '1.000');
        const box = (await canvas.boundingBox())!;
        expect(box.width).toBeCloseTo(size.width, 0);

        const cdp = await page.context().newCDPSession(page);
        const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: number[][]) =>
          cdp.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: points.map(([x, y], id) => ({ x: box.x + x!, y: box.y + y!, id })),
          });
        await touch('touchStart', [[100, 300]]);
        for (const y of [280, 260, 240, 220]) await touch('touchMove', [[100, y]]);
        await touch('touchEnd', []);
        await expect.poll(() => messages('wheel').length).toBeGreaterThan(0);
        expect(messages('mouse')).toEqual([]);

        await touch('touchStart', [
          [100, 200],
          [140, 200],
        ]);
        await touch('touchMove', [
          [40, 200],
          [240, 200],
        ]);
        await touch('touchEnd', []);
        await expect(canvas).toHaveAttribute('data-browser-zoom', '1.000');

        await page.waitForTimeout(1_200);
        await touch('touchStart', [[60, 120]]);
        await touch('touchEnd', []);
        await expect
          .poll(() => messages('mouse').find(({ action }) => action === 'down'))
          .toMatchObject({ clickCount: 1 });
        const input = sidebar(page).locator('textarea[data-browser-input]');
        await expect(input).not.toBeFocused();
        stream.say({
          type: 'pageFocus',
          focus: { kind: 'field', password: false, x: 20, y: 110, width: 200, height: 30 },
        });
        await expect(input).toBeFocused();
        await page.setViewportSize({ width: 390, height: 500 });
        await expect(tool(page, 'Open keyboard')).toHaveCount(0);
        await page.waitForTimeout(300);
        expect(messages('resize').at(-1)).toEqual(size);
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(tool(page, 'Open keyboard')).toBeVisible();
      });
    });

    test('one row of controls follows the page: Back only with history, and its address', async ({
      page,
    }) => {
      const streams = await fakeStreams(page);
      await showReport(page);
      expect(await created(page)).toEqual([{ worktreeId: 12, artifact: report }]);
      await expect(address(page)).toHaveText('/work/repo/out/report.html');
      await expect(tool(page, 'Back')).toHaveCount(0);
      for (const absent of ['Forward', 'Device size', 'DevTools', 'Open in browser']) {
        await expect(tool(page, absent)).toHaveCount(0);
      }
      await expect(sidebar(page).locator('iframe')).toHaveCount(0);

      streams[0]!.state({
        url: 'http://localhost:5173/next',
        canGoBack: true,
        isLoading: true,
      });
      await expect(address(page)).toHaveText('localhost:5173/next');
      await expect(address(page)).toHaveAttribute('title', 'http://localhost:5173/next');
      await expect(sidebar(page).locator('[data-artifact-loading]')).toBeAttached();
      await tool(page, 'Back').click();
      await expect
        .poll(() => bodiesOf(page, 'POST', /\/browser\/targets\/.+\/back$/))
        .toHaveLength(1);
      await tool(page, 'Reload').click();
      await expect
        .poll(() => bodiesOf(page, 'POST', /\/browser\/targets\/.+\/reload$/))
        .toEqual([{ hard: false }]);

      // A path too long for the row loses its start, never the file name.
      const long = `/work/${'deeply/nested/'.repeat(12)}final-report.html`;
      streams[0]!.state({ url: `file://${long}` });
      await expect(address(page)).toHaveAttribute('title', long);
      const row = (await address(page).boundingBox())!;
      const text = (await address(page).locator('bdi').boundingBox())!;
      expect(text.x + text.width).toBeLessThanOrEqual(row.x + row.width + 1);
      expect(text.width).toBeGreaterThan(row.width);
    });

    test('Copy takes the address shown, and says when it could not', async ({ page }) => {
      await fakeStreams(page);
      await page.addInitScript(() => {
        const state = { text: '', fail: false };
        (window as unknown as { clip: typeof state }).clip = state;
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: (value: string) => {
              if (state.fail) return Promise.reject(new Error('denied'));
              state.text = value;
              return Promise.resolve();
            },
          },
        });
      });
      await showReport(page);
      await tool(page, 'Copy path').click();
      await expect(tool(page, 'Copied')).toBeVisible();
      expect(
        await page.evaluate(() => (window as unknown as { clip: { text: string } }).clip.text),
      ).toBe('/work/repo/out/report.html');
      await page.evaluate(() => {
        (window as unknown as { clip: { fail: boolean } }).clip.fail = true;
      });
      await tool(page, 'Copied').click();
      await expect(tool(page, 'Copy failed')).toBeVisible();
    });

    test('Raw shows the file over the same page, and Reload refreshes both', async ({ page }) => {
      const streams = await fakeStreams(page);
      await showReport(page);
      const canvas = await sidebar(page).locator('canvas').elementHandle();
      await tool(page, 'Raw').click();
      await expect(sidebar(page).locator('[data-artifact-raw]')).toContainText('<h1>Report</h1>');
      await expect(sidebar(page).locator('canvas')).toBeHidden();
      await expect.poll(() => streams[0]!.messages).toContainEqual({ type: 'pause' });

      await setArtifact(page, ['out/report.html'], report, '<h1>Edited</h1>');
      await tool(page, 'Reload').click();
      await expect(sidebar(page).locator('[data-artifact-raw]')).toContainText('<h1>Edited</h1>');
      await expect
        .poll(() => bodiesOf(page, 'POST', /\/browser\/targets\/.+\/reload$/))
        .toHaveLength(1);

      await tool(page, 'Raw').click();
      await expect(sidebar(page).locator('canvas')).toBeVisible();
      // The same element and the same stream: nothing was mounted again.
      expect(await canvas!.evaluate((node) => node.isConnected)).toBe(true);
      expect(streams).toHaveLength(1);
      expect(await created(page)).toHaveLength(1);
    });

    test('a file that is gone says so, whether it went before opening or since', async ({
      page,
    }) => {
      const streams = await fakeStreams(page);
      await openReport(page);
      await page.evaluate(() => window.guiChat!.failPages('file_not_found'));
      await chip(page, 'report.html').click();
      await expect(sidebar(page).getByRole('alert')).toContainText('File no longer exists');
      await expect(address(page)).toHaveText('/work/repo/out/report.html');

      await page.evaluate(() => window.guiChat!.failPages(null));
      await tool(page, 'Check again').click();
      await expect.poll(() => streams.length).toBe(1);
      await expect(sidebar(page).getByRole('alert')).toHaveCount(0);

      const missing = (url: string) =>
        streams[0]!.state({ navigationError: { url, errorText: 'net::ERR_FILE_NOT_FOUND' } });
      missing(REPORT_URL);
      await expect(sidebar(page).locator('[data-artifact-failure="not_found"]')).toBeVisible();
      // A missing file the page itself went to is named instead.
      missing('file:///work/repo/out/other.html');
      await expect(sidebar(page).locator('[data-artifact-failure]')).toHaveCount(0);
      await expect(sidebar(page)).toContainText('/work/repo/out/other.html');
    });

    test('a host that cannot run Chromium is told what to install, and Retry opens the page', async ({
      page,
    }) => {
      const streams = await fakeStreams(page);
      await openReport(page);
      await page.evaluate(() => window.guiChat!.failPages('missing_libraries'));
      await chip(page, 'report.html').click();
      const alert = sidebar(page).getByRole('alert');
      await expect(alert).toContainText('Chromium needs system libraries on this host.');
      await expect(alert).toContainText('Install the missing shared libraries');
      await expect(alert.getByRole('listitem')).toHaveText(['libnss3.so', 'libgbm.so.1']);
      await expect(alert).toContainText('error while loading shared libraries: libnss3.so');

      await page.evaluate(() => window.guiChat!.failPages(null));
      await alert.getByRole('button', { name: 'Retry' }).click();
      await expect.poll(() => streams.length).toBe(1);
      await expect(alert).toHaveCount(0);
    });

    test('closing, switching and a late answer leave no page behind', async ({ page }) => {
      await fakeStreams(page);
      await openReport(page, 'See out/report.html and https://example.com/a for more.');
      await setArtifact(page, ['https://example.com/a'], site, '');
      await pushReply(page, 'Again: https://example.com/a.');
      await chip(page, 'report.html').first().click();
      await expect.poll(() => created(page)).toHaveLength(1);
      await expect(sidebar(page).locator('[data-browser-connection="connected"]')).toBeVisible();
      await chip(page, 'example.com/a').last().click();
      await expect.poll(() => closed(page)).toEqual([pageId(1)]);
      await expect(sidebar(page).locator('[data-browser-connection="connected"]')).toBeVisible();
      await tool(page, 'Close').click();
      await expect.poll(() => closed(page)).toEqual([pageId(1), pageId(2)]);

      await page.evaluate(() => window.guiChat!.holdPages());
      await chip(page, 'report.html').first().click();
      await expect.poll(() => created(page)).toHaveLength(3);
      await tool(page, 'Close').click();
      await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
      await page.evaluate(() => window.guiChat!.releasePages());
      await expect.poll(() => closed(page)).toEqual([pageId(1), pageId(2), pageId(3)]);
    });

    test('a page the runtime lost comes back once, then says so', async ({ page }) => {
      let answers = true;
      const streams = await fakeStreams(page, () => answers);
      await showReport(page);
      streams[0]!.close(4404);
      await expect.poll(() => streams.length).toBe(2);
      await expect(sidebar(page).locator('[data-browser-connection="connected"]')).toBeVisible();
      await expect(sidebar(page).getByRole('alert')).toHaveCount(0);

      // It connected in between, so this is a new loss; the page that replaces it never connects.
      answers = false;
      streams[1]!.close(4404);
      await expect(sidebar(page).getByRole('alert')).toContainText('This browser page was closed.');
      expect(streams).toHaveLength(3);
      answers = true;
      await tool(page, 'Retry').click();
      await expect(sidebar(page).locator('[data-browser-connection="connected"]')).toBeVisible();
    });

    test('a crashed page is opened again as a new one', async ({ page }) => {
      const streams = await fakeStreams(page);
      await showReport(page);
      streams[0]!.state({ status: 'crashed' });
      await tool(page, 'Restart').click();
      await expect.poll(() => streams.length).toBe(2);
      expect(streams[1]!.targetId).toBe(pageId(2));
      await expect(sidebar(page).getByRole('alert')).toHaveCount(0);
    });

    test('promoting hands the page over; the chip then goes there until it is deleted', async ({
      page,
    }) => {
      const streams = await fakeStreams(page);
      await showReport(page);
      await page.evaluate(() => window.guiChat!.holdPromotions());
      await tool(page, 'Open in new surface').click();
      await expect(tool(page, 'Open in new surface')).toBeDisabled();
      // The runtime moving the page out from under the sidebar is not a lost page.
      streams[0]!.close(4404);
      await page.waitForTimeout(200);
      expect(await created(page)).toHaveLength(1);
      await page.evaluate(() => window.guiChat!.releasePromotions());

      await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
      expect(await promoted(page)).toEqual([
        { worktreeId: 12, ephemeralTargetId: pageId(1), artifact: report },
      ]);
      await expect
        .poll(async () => (await activated(page)).at(-1))
        .toEqual({ activeSurfaceId: 951, activePaneId: 951 });
      expect(await closed(page)).toEqual([]);

      const before = (await activated(page)).length;
      await chip(page, 'report.html').click();
      await expect.poll(async () => (await activated(page)).length).toBeGreaterThan(before);
      expect(await created(page)).toHaveLength(1);
      await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');

      // Another client deleted the surface; the next workspace read is what tells this one.
      await page.evaluate(() => window.guiChat!.deletePromoted());
      await pushReply(page, 'See [other](https://example.com/b).');
      await link(page, 'other').click({ button: 'right' });
      await menuItem(page, 'Open in new surface').click();
      await expect
        .poll(async () => (await activated(page)).at(-1))
        .toEqual({ activeSurfaceId: 952, activePaneId: 952 });
      await chip(page, 'report.html').click();
      await expect.poll(async () => (await created(page)).length).toBe(2);
      await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'open');
    });

    test('a freshly loaded client finds the surface of an artifact promoted before', async ({
      page,
    }) => {
      const promotedBefore = `?promoted=${encodeURIComponent(report.key)}`;
      await openReport(page, undefined, promotedBefore);
      expect(await activated(page)).toEqual([]);

      await chip(page, 'report.html').click();
      await expect
        .poll(async () => (await activated(page)).at(-1))
        .toEqual({ activeSurfaceId: 951, activePaneId: 951 });
      expect(await created(page)).toEqual([]);
      expect(await promoted(page)).toEqual([]);
      await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
    });

    test('a refused promotion keeps the page, or brings back one lost meanwhile', async ({
      page,
    }) => {
      const streams = await fakeStreams(page);
      await showReport(page);
      await page.evaluate(() => window.guiChat!.failPromotions(true));
      await tool(page, 'Open in new surface').click();
      await expect(sidebar(page).getByRole('alert')).toContainText("couldn't find that file");
      expect(await created(page)).toHaveLength(1);
      await expect(tool(page, 'Open in new surface')).toBeEnabled();

      await page.evaluate(() => window.guiChat!.holdPromotions());
      await tool(page, 'Open in new surface').click();
      streams[0]!.close(4404);
      await page.waitForTimeout(100);
      await page.evaluate(() => window.guiChat!.releasePromotions());
      await expect.poll(() => streams.length).toBe(2);
    });

    test('a link opens the place it names; a chip leaves the open page alone', async ({ page }) => {
      await fakeStreams(page);
      await openReport(
        page,
        '[results](out/report.html#results), [setup](out/report.html#setup) and out/report.html.',
      );
      await link(page, 'results').click();
      await expect
        .poll(() => created(page))
        .toEqual([{ worktreeId: 12, artifact: report, fragment: 'results' }]);
      await chip(page, 'report.html').click();
      await page.waitForTimeout(200);
      expect(await created(page)).toHaveLength(1);
      await link(page, 'setup').click();
      await expect.poll(async () => (await created(page)).length).toBe(2);
      expect((await created(page))[1]).toMatchObject({ fragment: 'setup' });
      await expect.poll(() => closed(page)).toEqual([pageId(1)]);
    });

    test('right-clicking the page never opens the pane menu, and Escape belongs to it', async ({
      page,
    }) => {
      const streams = await fakeStreams(page);
      await showReport(page);
      const canvas = sidebar(page).locator('canvas');
      await canvas.click({ button: 'right' });
      await expect(page.getByRole('menu')).toHaveCount(0);

      await canvas.click();
      await page.keyboard.press('Escape');
      await expect
        .poll(() => streams[0]!.messages)
        .toContainEqual(expect.objectContaining({ type: 'key', key: 'Escape' }));
      await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'open');
      await page.keyboard.press('Shift+Escape');
      await page.keyboard.press('Escape');
      await expect(page.locator('.pane-split')).toHaveAttribute('data-side', 'closed');
    });

    test('the link menu opens a surface: artifacts by their place, other web links as they are', async ({
      page,
    }) => {
      await openReport(
        page,
        '[results](out/report.html#results), [other](https://example.com/b#x), [code](src/a.ts) and out/report.html.',
      );
      const openFrom = async (name: string) => {
        await link(page, name).click({ button: 'right' });
        await menuItem(page, 'Open in new surface').click();
      };
      await openFrom('results');
      await expect
        .poll(() => promoted(page))
        .toEqual([
          { worktreeId: 12, ephemeralTargetId: null, artifact: report, fragment: 'results' },
        ]);
      await openFrom('other');
      await expect
        .poll(() => bodiesOf(page, 'POST', /^\/browser\/open$/))
        .toEqual([
          {
            worktreeId: 12,
            placement: { kind: 'new_surface' },
            initialUrl: 'https://example.com/b#x',
          },
        ]);
      // Asking again makes another surface, even though the report already has one.
      await openFrom('results');
      await expect.poll(async () => (await promoted(page)).length).toBe(2);

      await link(page, 'code').click({ button: 'right' });
      await expect(menuItem(page, 'Copy path')).toBeVisible();
      await expect(menuItem(page, 'Open in new surface')).toHaveCount(0);
      await page.keyboard.press('Escape');

      await page.evaluate(() => window.guiChat!.failPromotions(true));
      await openFrom('results');
      await expect(page.getByText('Could not open that link.')).toBeVisible();
    });
  });
});

test.describe('swarm', () => {
  const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Activity sidebar' });
  const split = (page: Page) => page.locator('.pane-split');
  const agents = (page: Page) => page.locator('.swarm-agents');
  const messages = (page: Page) => page.locator('.swarm-messages');
  const divider = (page: Page) => page.getByRole('slider', { name: 'Resize agents and messages' });
  const height = (page: Page) => agents(page).evaluate((node: HTMLElement) => node.offsetHeight);
  const scrollTop = (list: ReturnType<typeof agents>) => list.evaluate((node) => node.scrollTop);
  /** How far the messages sit above their newest one. */
  const gap = (page: Page) =>
    messages(page).evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight);
  const stops = (page: Page) => bodiesOf(page, 'POST', /\/gui\/swarm\/stop$/);

  async function openSwarm(page: Page, scenario = 'swarm', query = '') {
    await open(page, `?harness=antigravity${query}`);
    await play(page, scenario);
    await expect(page.locator('.swarm-row')).toBeVisible();
  }
  async function openPanel(page: Page, scenario = 'swarm', query = '') {
    await openSwarm(page, scenario, query);
    await page.locator('.swarm-top .spawn-btn').click();
    await expect(page.locator('.swarm-panel')).toBeVisible();
    // Measurements wait for the panel's slide to finish.
    await expect(split(page)).toHaveAttribute('data-side', 'open');
    await page.waitForTimeout(400);
  }
  /** Publishes the current swarm with some fields replaced, or `null` for none. */
  const updateSwarm = (page: Page, patch: Record<string, unknown> | null) =>
    page.evaluate((change) => {
      const quiet = (name: string, role = 'agent') => ({
        name,
        conversationId: `conv-${name}`,
        role,
        job: null,
        model: 'model-a',
        state: 'waiting',
        startedAt: Date.now(),
        briefSeq: null,
        workingSince: null,
      });
      window.guiChat!.push({
        _tag: 'SwarmUpdated',
        swarm:
          change === null
            ? null
            : {
                title: 'OFX import',
                anchorToolUseId: 'swarm-1',
                status: 'idle',
                working: false,
                span: { state: 'ended', startedAt: Date.now() - 95_000, endedAt: Date.now() },
                members: [
                  quiet('parser'),
                  quiet('api'),
                  quiet('verifier'),
                  quiet('monitor', 'monitor'),
                ],
                ...change,
              },
      } as never);
    }, patch);
  const post = (page: Page, seq: number, text: string) =>
    page.evaluate(
      ([number, body]) =>
        window.guiChat!.push({
          _tag: 'SwarmMessages',
          messages: [{ seq: number, author: 'api', text: body, at: Date.now() }],
        } as never),
      [seq, text] as const,
    );
  /** One approval as a swarm agent asks for it, with `waiting` more behind it. */
  const agentApproval = (page: Page, agent: string, command: string, waiting: number) =>
    page.evaluate(
      ([name, run, count]) => {
        window.guiChat!.push({
          _tag: 'InteractionRequested',
          interaction: {
            kind: 'approval',
            requestId: `req-${name}`,
            toolName: 'run_command',
            title: run,
            command: run,
            cwd: '/work/isagi',
            detail: null,
            agentName: name,
            options: [
              {
                id: 'allow_once',
                label: 'Allow once',
                kind: 'allow_once',
                shortcutDigit: 1,
              },
              { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 2 },
            ],
            requestedAt: Date.now(),
          },
        } as never);
        window.guiChat!.push({
          _tag: 'InteractionQueueChanged',
          waiting: count,
        } as never);
      },
      [agent, command, waiting] as const,
    );

  test('one row where the swarm started; its title opens the panel at the newest message', async ({
    page,
  }) => {
    await openSwarm(page);
    const row = page.locator('.swarm-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('OFX import');
    await expect(row).toContainText('1 working');
    await expect(row.locator('.swarm-latest')).toContainText('#26');
    // The prompt, the row, then the reply: the swarm sits where its first call was.
    const top = async (locator: ReturnType<typeof agents>) => (await locator.boundingBox())!.y;
    expect(await top(row)).toBeGreaterThan(await top(page.getByText('/swarm Import OFX files')));
    expect(await top(row)).toBeLessThan(await top(page.getByText('The agents are on it.')));
    // The chat has settled while an agent works.
    await expect(page.locator('.send-icon-btn')).toHaveAttribute('data-mode', 'send');

    await page.locator('.swarm-top .spawn-btn').click();
    await expect(sidebar(page).locator('.side-head-title')).toHaveText('OFX import');
    await expect(agents(page).locator('[data-agent-id]')).toHaveCount(4);
    await expect(messages(page).locator('.swarm-message')).toHaveCount(26);
    await expect.poll(() => gap(page)).toBeLessThan(2);
  });

  test('agents and messages scroll apart, and the divider moves by drag, keyboard and double-click', async ({
    page,
  }) => {
    await openPanel(page, 'swarmLarge');
    await expect(agents(page).locator('[data-agent-id]')).toHaveCount(13);
    const start = await height(page);
    const box = (await divider(page).boundingBox())!;
    await page.mouse.move(box.x + 100, box.y + 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 100, box.y - 95, { steps: 5 });
    await page.mouse.up();
    expect(Math.abs((await height(page)) - (start - 100))).toBeLessThan(8);
    await expect.poll(() => gap(page)).toBeLessThan(2);
    await divider(page).dblclick();
    await expect.poll(() => height(page)).toBe(start);

    await divider(page).focus();
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => height(page)).toBe(start - 16);
    await page.keyboard.press('Shift+ArrowUp');
    await expect.poll(() => height(page)).toBe(start - 80);
    await page.keyboard.press('Home');
    await expect.poll(() => height(page)).toBe(64);

    const newest = await scrollTop(messages(page));
    await agents(page).hover();
    await page.mouse.wheel(0, 60);
    await expect.poll(() => scrollTop(agents(page))).toBeGreaterThan(0);
    expect(await scrollTop(messages(page))).toBe(newest);

    // Collapsed, the agents leave their height to the messages, and the divider comes back as left.
    const before = (await messages(page).boundingBox())!.height;
    const heading = page.locator('button.swarm-section');
    await heading.click();
    await expect(agents(page)).toHaveCount(0);
    expect((await messages(page).boundingBox())!.height).toBeGreaterThan(before);
    await heading.click();
    await expect.poll(() => height(page)).toBe(64);
  });

  test('an agent’s log shows its prompt and working time; Back and Escape return to the panel as it was', async ({
    page,
  }) => {
    await openPanel(page);
    await messages(page).hover();
    await page.mouse.wheel(0, -400);
    await expect.poll(() => gap(page)).toBeGreaterThan(100);
    const read = await scrollTop(messages(page));
    // Someone reading back is not moved by a new message.
    await post(page, 27, 'Endpoint is ready.');
    await expect(messages(page).locator('.swarm-message')).toHaveCount(27);
    expect(await scrollTop(messages(page))).toBe(read);

    await agents(page).locator('[data-agent-id="conv-parser"]').click();
    const log = page.locator('.swarm-layer-log');
    await expect(log.locator('.side-head-title')).toHaveText('@parser');
    await expect(log).toContainText('Write an OFX parser.');
    await expect(log).toContainText('OFX 1.x is SGML');
    await expect(log.locator('.think-slot')).not.toHaveClass(/collapsed/);
    await expect(log.locator('.think-row')).toContainText(/Working…\d+[smhd]/);
    await expect(log).toContainText('Model A');
    // The agent's calls stay out of the chat.
    await expect(page.locator('.chat-scroll')).not.toContainText('Read src/import/types.ts');
    await log.getByRole('button', { name: '← Back to swarm' }).click();
    await expect(log).toHaveCount(0);
    expect(await scrollTop(messages(page))).toBe(read);

    // The verifier was never briefed, so its log makes no prompt up.
    await agents(page).locator('[data-agent-id="conv-verifier"]').click();
    await expect(log.locator('.side-head-title')).toHaveText('@verifier');
    await expect(log.locator('.user-band')).toHaveCount(0);
    await expect(log.locator('.think-slot')).toHaveClass(/collapsed/);
    await page.keyboard.press('Escape');
    await expect(log).toHaveCount(0);
    expect(await scrollTop(messages(page))).toBe(read);
  });

  test('Escape steps back log, panel, then the chat, and never interrupts on the way', async ({
    page,
  }) => {
    await openSwarm(page);
    await play(page, 'busy');
    await page.locator('.swarm-members [data-agent-id="conv-parser"]').click();
    await expect(page.locator('.swarm-layer-log')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.swarm-layer-log')).toHaveCount(0);
    await expect(page.locator('.swarm-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(split(page)).toHaveAttribute('data-side', 'closed');
    expect(await bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect.poll(() => bodiesOf(page, 'POST', /\/gui\/interrupt$/)).toHaveLength(1);
  });

  test('the Overview opens the swarm', async ({ page }) => {
    await openSwarm(page, 'swarm', '&width=700');
    await page.locator('.ov-trigger').click();
    const overview = page.getByRole('region', {
      name: 'Pane activity overview',
    });
    await expect(overview.locator('.ov-sec-title')).toHaveText(['Swarm']);
    await overview.locator('[data-overview-swarm] .ov-row').click();
    await expect(page.locator('.swarm-panel')).toBeVisible();
  });

  test('two agents’ approvals are answered in turn, each naming its agent', async ({ page }) => {
    await openSwarm(page);
    await agentApproval(page, 'parser', 'pnpm test parser', 1);
    await expect(shelf(page)).toContainText('@parser');
    await expect(shelf(page)).toContainText('pnpm test parser');
    await expect(shelf(page).locator('.wait-more')).toHaveText('1 more request');
    await page.keyboard.press('1');
    await expect.poll(() => responses(page)).toHaveLength(1);
    await agentApproval(page, 'api', 'pnpm test api', 0);
    await expect(shelf(page)).toContainText('@api');
    await expect(shelf(page).locator('.wait-more')).toHaveCount(0);
    await page.keyboard.press('2');
    await expect
      .poll(async () =>
        (await requests(page))
          .filter((request) => request.path.endsWith('/respond'))
          .map((request) => [request.path.split('/').at(-2), request.body]),
      )
      .toEqual([
        ['req-parser', { kind: 'approval', optionId: 'allow_once' }],
        ['req-api', { kind: 'approval', optionId: 'deny' }],
      ]);
  });

  test('Stop says why it failed, reads Stopping… until the agents are quiet, and ends at once when idle', async ({
    page,
  }) => {
    await openPanel(page);
    const stop = sidebar(page).getByRole('button', {
      name: 'Stop',
      exact: true,
    });
    const stopping = sidebar(page).getByRole('button', { name: 'Stopping…' });
    await page.evaluate(() => window.guiChat!.failSwarmStops(true));
    await stop.click();
    await expect(sidebar(page).locator('.swarm-error')).toBeVisible();
    await expect(stop).toBeEnabled();

    await page.evaluate(() => window.guiChat!.failSwarmStops(false));
    await stop.click();
    await expect(sidebar(page).locator('.swarm-error')).toHaveCount(0);
    await expect.poll(() => stops(page)).toHaveLength(2);
    await expect(stopping).toBeDisabled();
    await updateSwarm(page, { status: 'stopped' });
    await expect(stopping).toHaveCount(0);
    await expect(stop).toHaveCount(0);

    // Idle: accepted is all there is to wait for, whether or not the status changes.
    await updateSwarm(page, { status: 'idle' });
    await stop.click();
    await expect.poll(() => stops(page)).toHaveLength(3);
    await expect(stop).toBeEnabled();
  });

  test('/swarm board opens the panel, typed or with the chip, and says when there is no swarm', async ({
    page,
  }) => {
    await open(page, '?harness=antigravity');
    await composer(page).fill('/swarm board');
    await page.keyboard.press('Enter');
    await expect(page.locator('.composer-note')).toHaveText(
      'No swarm in this chat yet. Start one with /swarm and a task.',
    );
    await expect(composer(page)).toHaveValue('');
    await composer(page).pressSequentially('hi');
    await expect(page.locator('.composer-note')).toHaveCount(0);
    await composer(page).fill('');

    await play(page, 'swarm');
    await composer(page).fill('/swarm board');
    await page.keyboard.press('Enter');
    await expect(page.locator('.swarm-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(split(page)).toHaveAttribute('data-side', 'closed');

    await composer(page).click();
    await page.keyboard.type('/swarm');
    await expect(page.locator('.slash-pop.open')).toBeVisible();
    await page.keyboard.press('Enter');
    await page.keyboard.type('board');
    await page.keyboard.press('Enter');
    await expect(page.locator('.swarm-panel')).toBeVisible();
    expect(await bodiesOf(page, 'POST', /\/gui\/messages$/)).toEqual([]);

    // Anything else under /swarm is agy's.
    await composer(page).fill('/swarm board the train');
    await page.keyboard.press('Enter');
    await expect.poll(() => bodiesOf(page, 'POST', /\/gui\/messages$/)).toHaveLength(1);
  });

  test('while only the swarm works: messages send, but rewind and /resume wait and a relaunch is held', async ({
    page,
  }) => {
    await openSwarm(page);
    const note =
      'Agents in the swarm are still working. Stop the swarm or wait for them to finish.';
    await expect(
      page.getByRole('button', { name: 'Edit from here', includeHidden: true }).first(),
    ).toBeDisabled();
    await composer(page).click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('.composer-note')).toHaveText(note);
    await expect(page.locator('.rewind-strip')).toHaveCount(0);

    await composer(page).fill('/resume');
    await page.keyboard.press('Enter');
    await expect(page.locator('.resume-pop-busy-title')).toBeVisible();
    await expect(page.locator('.resume-pop-whisper').first()).toContainText('swarm');
    await page.keyboard.press('Escape');

    await page.evaluate(() =>
      window.guiChat!.push({
        _tag: 'SettingsChanged',
        settings: {
          model: 'model-a',
          effort: 'medium',
          options: { approvalMode: 'bypass' },
          effectiveOptions: { approvalMode: 'ask' },
          pendingOptions: { approvalMode: 'bypass' },
          plan: false,
          pendingPlan: null,
        },
      } as never),
    );
    await expect(page.locator('.mode-when')).toHaveText('· when the swarm is quiet · relaunch');

    await composer(page).fill('How is it going?');
    await page.keyboard.press('Enter');
    await expect.poll(() => bodiesOf(page, 'POST', /\/gui\/messages$/)).toHaveLength(1);
  });

  test('the rewind refusal goes away once the swarm is quiet', async ({ page }) => {
    await openSwarm(page);
    await composer(page).click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('.composer-note')).toContainText('still working');
    await updateSwarm(page, { status: 'idle' });
    await expect(page.locator('.composer-note')).toHaveCount(0);
  });

  test('narrow: the panel is a sheet that fits', async ({ page }) => {
    await openPanel(page, 'swarmLarge', '&width=520');
    await expect(page.locator('.side-scrim')).toBeVisible();
    for (const part of ['.swarm-side', '.swarm-agents', '.swarm-messages', '.swarm-row']) {
      expect(
        await page.locator(part).evaluate((node) => node.scrollWidth - node.clientWidth),
        part,
      ).toBeLessThanOrEqual(1);
    }
    await page.locator('.side-scrim').click({ position: { x: 10, y: 200 } });
    await expect(split(page)).toHaveAttribute('data-side', 'closed');
  });

  test('losing the swarm closes its view, and a later swarm does not reopen it', async ({
    page,
  }) => {
    await openSwarm(page);
    await page.locator('.swarm-members [data-agent-id="conv-parser"]').click();
    await expect(page.locator('.swarm-layer-log')).toBeVisible();
    await updateSwarm(page, null);
    await expect(split(page)).toHaveAttribute('data-side', 'closed');
    await expect(page.locator('.swarm-row')).toHaveCount(0);
    await updateSwarm(page, { status: 'live' });
    await expect(page.locator('.swarm-row')).toBeVisible();
    await expect(split(page)).toHaveAttribute('data-side', 'closed');
  });

  test('a new session that starts with its own swarm does not open its panel', async ({ page }) => {
    await openSwarm(page);
    await updateSwarm(page, { status: 'idle' });
    await page.locator('.swarm-members [data-agent-id="conv-parser"]').click();
    await expect(page.locator('.swarm-layer-log')).toBeVisible();
    await composer(page).fill('/new');
    await page.keyboard.press('Enter');
    await expect(split(page)).toHaveAttribute('data-side', 'closed');
    await expect(page.locator('.swarm-row')).toBeVisible();
    await expect(split(page)).toHaveAttribute('data-side', 'closed');
  });
});

test.describe('rewind', () => {
  const strip = (page: Page) => page.locator('.rewind-strip');
  const previews = (page: Page) => bodiesOf(page, 'POST', /\/gui\/rewind\/preview$/);
  const rewinds = (page: Page) => bodiesOf(page, 'POST', /\/gui\/rewind$/);
  const answerPreview = (page: Page, id: string | null) =>
    page.evaluate((prompt) => window.guiChat!.answerRewindPreview(prompt), id);

  test('Enter rewinds only once the runtime has said what goes', async ({ page }) => {
    await open(page, '?harness=antigravity');
    await page.evaluate(() => {
      for (const id of ['cut', 'next']) {
        window.guiChat!.push({
          _tag: 'Entry',
          entry: {
            _tag: 'prompt',
            parentToolUseId: null,
            text: `Prompt ${id}`,
            isMeta: false,
            id,
            // As a reopened chat restores one: not a rewind target, but still something to lose.
            ...(id === 'cut' ? { delivery: 'steer' } : {}),
          },
        } as never);
      }
      window.guiChat!.push({ _tag: 'Settled' } as never);
    });
    await expect(page.getByText('Prompt next')).toBeVisible();
    await composer(page).click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(strip(page)).toContainText('Checking what this removes…');
    await expect.poll(() => previews(page)).toEqual([{ targetPromptId: 'next' }]);
    await expect(strip(page).getByRole('button', { name: 'Rewind conversation' })).toBeDisabled();
    await page.keyboard.press('Enter');
    expect(await rewinds(page)).toEqual([]);

    await answerPreview(page, null);
    await expect(strip(page)).toContainText("Couldn't check what this removes.");
    await expect(strip(page).getByRole('button', { name: 'Rewind conversation' })).toHaveCount(0);
    await page.keyboard.press('Enter');
    await expect.poll(() => previews(page)).toHaveLength(2);
    expect(await rewinds(page)).toEqual([]);

    await answerPreview(page, 'cut');
    await expect(strip(page)).toContainText('The unanswered prompt before it goes too.');
    await expect(
      page.locator('.transcript-discard-preview', { hasText: 'Prompt cut' }),
    ).toBeVisible();
    await page.keyboard.press('Enter');
    await expect.poll(() => rewinds(page)).toMatchObject([{ targetPromptId: 'next' }]);
    await expect(composer(page)).toHaveValue('Prompt next');
  });
});
