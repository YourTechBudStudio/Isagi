import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildSlashOptions,
  findSlashToken,
  fuzzyMatch,
  highlightIndices,
  isSwarmBoardCommand,
  matchLeadingLocalCommand,
  MAX_SLASH_OPTIONS,
  removeSlashToken,
  resolveComposerKeyAction,
} from './slash-menu.js';

const localCommands = {
  new: { name: '/new', description: 'Start a fresh conversation' },
  clear: { name: '/clear', description: 'Alias for /new' },
  model: { name: '/model', description: 'Open the model and reasoning selector' },
  usage: { name: '/usage', description: 'Show usage' },
  context: { name: '/context', description: 'Show context' },
  plan: { name: '/plan', description: 'Toggle plan mode' },
  resume: { name: '/resume', description: 'Resume an existing conversation' },
  delete: { name: '/delete', description: 'Close this pane' },
};

describe('slash-menu', () => {
  test('`/swarm board` is local only when it is the whole draft, typed or with a menu chip', () => {
    const is = (text: string, ...skills: readonly string[]) =>
      isSwarmBoardCommand({ text, skills });
    assert.equal(is('/swarm board'), true);
    assert.equal(is('  /Swarm   Board \n'), true);
    assert.equal(is('board', 'swarm'), true);
    assert.equal(is('board', '/swarm'), true);
    for (const text of [
      '/swarm',
      '/swarm boards',
      '/swarm board game',
      'see /swarm board',
      'board',
    ]) {
      assert.equal(is(text), false, text);
    }
    assert.equal(is('board the plane', 'swarm'), false);
    assert.equal(is('board', 'review'), false);
    assert.equal(is('/swarm board', 'review'), false);
    assert.equal(is('', 'swarm'), false);
  });

  test('extracts and strips trailing, leading, and caret-positioned slash tokens while preserving surrounding text', () => {
    assert.deepEqual(findSlashToken('/'), { token: '/', start: 0, end: 1 });
    assert.deepEqual(findSlashToken('/pla'), { token: '/pla', start: 0, end: 4 });
    assert.deepEqual(findSlashToken('check this /rev'), { token: '/rev', start: 11, end: 15 });
    assert.equal(findSlashToken('check this /rev '), null);
    assert.equal(findSlashToken('/rev '), null);
    assert.equal(findSlashToken('hello'), null);
    // Without an explicit caret, caret defaults to end-of-text (no leading-fallback mismatch).
    assert.equal(findSlashToken('/rev fix this bug'), null);

    assert.deepEqual(removeSlashToken('/pla', { token: '/pla', start: 0, end: 4 }), {
      text: '',
      caret: 0,
    });
    assert.deepEqual(removeSlashToken('check this /rev', { token: '/rev', start: 11, end: 15 }), {
      text: 'check this',
      caret: 10,
    });

    // Caret-scoped detection handles typing `/` directly before existing text with or without a space.
    assert.deepEqual(findSlashToken('/ fix this bug', 1), { token: '/', start: 0, end: 1 });
    assert.deepEqual(findSlashToken('/rev fix this bug', 4), { token: '/rev', start: 0, end: 4 });
    assert.deepEqual(findSlashToken('/fix this bug', 1), { token: '/', start: 0, end: 1 });
    assert.deepEqual(findSlashToken('/revfix this bug', 4), { token: '/rev', start: 0, end: 4 });
    assert.deepEqual(
      removeSlashToken('/revfix this bug', { token: '/rev', start: 0, end: 4 }, '/review'),
      { text: 'fix this bug', caret: 0 },
    );
    assert.deepEqual(
      removeSlashToken('/rev fix this bug', { token: '/rev', start: 0, end: 4 }, '/review'),
      { text: 'fix this bug', caret: 0 },
    );
    assert.deepEqual(
      removeSlashToken('hello /rev world', { token: '/rev', start: 6, end: 10 }, '/review'),
      { text: 'hello world', caret: 6 },
    );

    // Editing mid-token inside an existing command/skill strips the whole matched token cleanly.
    const midToken = findSlashToken('/review fix', 3);
    assert.deepEqual(midToken, { token: '/re', start: 0, end: 3 });
    assert.deepEqual(removeSlashToken('/review fix', midToken, '/review'), {
      text: 'fix',
      caret: 0,
    });

    // Moving the caret past a space or away from the leading token closes the menu.
    assert.equal(findSlashToken('/rev fix this bug', 5), null);
    assert.equal(findSlashToken('/rev fix this bug', 17), null);
    // File paths are not slash tokens.
    assert.equal(findSlashToken('src/app.ts', 10), null);
  });

  test('matches enabled leading local commands even when followed by draft text', () => {
    assert.deepEqual(
      matchLeadingLocalCommand({
        text: '/new fix this bug',
        planSupported: true,
        resumeSupported: true,
        localCommands,
      }),
      { command: 'new', match: { token: '/new', start: 0, end: 4 } },
    );
    assert.equal(
      matchLeadingLocalCommand({
        text: '/plan fix this bug',
        planSupported: false,
        resumeSupported: false,
        localCommands,
      }),
      null,
    );
    assert.deepEqual(
      matchLeadingLocalCommand({
        text: '/model',
        planSupported: false,
        resumeSupported: false,
        localCommands,
      }),
      { command: 'model', match: { token: '/model', start: 0, end: 6 } },
    );
    assert.deepEqual(
      matchLeadingLocalCommand({
        text: '/delete',
        planSupported: false,
        resumeSupported: false,
        localCommands,
      }),
      { command: 'delete', match: { token: '/delete', start: 0, end: 7 } },
    );
    // Destructive `/delete` only matches when it is the entire draft; trailing text sends to the agent.
    assert.equal(
      matchLeadingLocalCommand({
        text: '/delete the stale fixtures',
        planSupported: false,
        resumeSupported: false,
        localCommands,
      }),
      null,
    );
    assert.equal(
      matchLeadingLocalCommand({
        text: '/review fix this bug',
        planSupported: true,
        resumeSupported: true,
        localCommands,
      }),
      null,
    );
  });

  test('deduplicates skills case-insensitively with local commands winning and tagged as command', () => {
    const options = buildSlashOptions({
      query: '',
      planSupported: true,
      resumeSupported: true,
      localCommands,
      skills: [
        { name: 'plan', description: 'Harness plan command' },
        { name: '/Plan', description: 'Duplicate plan' },
        { name: 'resume', description: 'Harness resume command' },
        { name: 'review', description: 'Review diff (first)' },
        { name: '/review', description: 'Review diff (second)' },
      ],
    });
    assert.deepEqual(
      options.map((o) => ({
        name: o.name,
        kind: o.kind,
        local: o.local,
        description: o.description,
      })),
      [
        { name: '/new', kind: 'command', local: 'new', description: 'Start a fresh conversation' },
        { name: '/clear', kind: 'command', local: 'clear', description: 'Alias for /new' },
        {
          name: '/model',
          kind: 'command',
          local: 'model',
          description: 'Open the model and reasoning selector',
        },
        { name: '/usage', kind: 'command', local: 'usage', description: 'Show usage' },
        { name: '/context', kind: 'command', local: 'context', description: 'Show context' },
        { name: '/plan', kind: 'command', local: 'plan', description: 'Toggle plan mode' },
        {
          name: '/resume',
          kind: 'command',
          local: 'resume',
          description: 'Resume an existing conversation',
        },
        { name: '/delete', kind: 'command', local: 'delete', description: 'Close this pane' },
        { name: '/review', kind: 'skill', local: null, description: 'Review diff (first)' },
      ],
    );
  });

  test('keeps harness plan and resume skills when unsupported', () => {
    const planOptions = buildSlashOptions({
      query: 'plan',
      planSupported: false,
      resumeSupported: false,
      localCommands,
      skills: [{ name: 'plan', description: 'Harness plan command' }],
    });
    assert.deepEqual(
      planOptions.map((o) => ({ name: o.name, kind: o.kind, local: o.local })),
      [{ name: '/plan', kind: 'skill', local: null }],
    );

    const resumeOptions = buildSlashOptions({
      query: 'resume',
      planSupported: false,
      resumeSupported: false,
      localCommands,
      skills: [{ name: 'resume', description: 'Harness resume command' }],
    });
    assert.deepEqual(
      resumeOptions.map((o) => ({ name: o.name, kind: o.kind, local: o.local })),
      [{ name: '/resume', kind: 'skill', local: null }],
    );
  });

  test('caps both unfiltered and filtered lists to MAX_SLASH_OPTIONS (10)', () => {
    const manySkills = Array.from({ length: 20 }, (_, i) => ({
      name: `plan-step-${i + 1}`,
      description: `Step ${i + 1}`,
    }));
    const bare = buildSlashOptions({
      query: '',
      planSupported: true,
      resumeSupported: true,
      localCommands,
      skills: manySkills,
    });
    assert.equal(bare.length, MAX_SLASH_OPTIONS);

    const filtered = buildSlashOptions({
      query: 'plan',
      planSupported: true,
      resumeSupported: true,
      localCommands,
      skills: manySkills,
    });
    assert.equal(filtered.length, MAX_SLASH_OPTIONS);
  });

  test('performs VS Code-style fuzzy matching on word boundaries and ranks exact > prefix > substring > fuzzy', () => {
    const cip = fuzzyMatch('create-implementation-plan', 'cip');
    assert.ok(cip !== null);
    assert.deepEqual(cip.indices, [0, 7, 22]);

    const options = buildSlashOptions({
      query: 'plan',
      planSupported: false,
      resumeSupported: false,
      localCommands,
      skills: [
        { name: 'perform-live-audit-now', description: 'Fuzzy' },
        { name: 'create-implementation-plan', description: 'Substring' },
        { name: 'plan-review', description: 'Prefix' },
        { name: 'plan', description: 'Exact' },
      ],
    });
    assert.deepEqual(
      options.map((o) => o.name),
      ['/plan', '/plan-review', '/create-implementation-plan', '/perform-live-audit-now'],
    );
  });

  test('keeps commands grouped before skills and supports skill:/cmd: scope prefixes', () => {
    const both = buildSlashOptions({
      query: 'p',
      planSupported: true,
      resumeSupported: false,
      localCommands,
      skills: [{ name: 'perform-code-review', description: 'Review' }],
    });
    assert.deepEqual(
      both.map((o) => ({ name: o.name, kind: o.kind })),
      [
        { name: '/plan', kind: 'command' },
        { name: '/perform-code-review', kind: 'skill' },
      ],
    );

    const skillsOnly = buildSlashOptions({
      query: 'skills:p',
      planSupported: true,
      resumeSupported: false,
      localCommands,
      skills: [{ name: 'perform-code-review', description: 'Review' }],
    });
    assert.deepEqual(
      skillsOnly.map((o) => o.name),
      ['/perform-code-review'],
    );

    const cmdsOnly = buildSlashOptions({
      query: 'cmd:p',
      planSupported: true,
      resumeSupported: false,
      localCommands,
      skills: [{ name: 'perform-code-review', description: 'Review' }],
    });
    assert.deepEqual(
      cmdsOnly.map((o) => o.name),
      ['/plan'],
    );
  });

  test('merges adjacent matched indices into contiguous highlight segments', () => {
    assert.deepEqual(highlightIndices('plan-review', [0, 1, 2]), [
      { text: 'pla', matched: true },
      { text: 'n-review', matched: false },
    ]);
    assert.deepEqual(highlightIndices('create-implementation-plan', [0, 7, 22]), [
      { text: 'c', matched: true },
      { text: 'reate-', matched: false },
      { text: 'i', matched: true },
      { text: 'mplementation-', matched: false },
      { text: 'p', matched: true },
      { text: 'lan', matched: false },
    ]);
    assert.deepEqual(highlightIndices('plan', []), [{ text: 'plan', matched: false }]);
  });

  test('Enter sends verbatim when trailing /token is only a loose fuzzy match (e.g. "please clean up /tmp")', () => {
    const token = findSlashToken('please clean up /tmp')?.token ?? null;
    assert.equal(token, '/tmp');
    const options = buildSlashOptions({
      query: token.slice(1),
      planSupported: true,
      resumeSupported: false,
      localCommands,
      skills: [
        { name: 'create-implementation-plan', description: 'Draft a plan' },
        { name: 'test-map-preview', description: 'Preview map' },
      ],
    });
    assert.equal(options[0]?.matchKind, 'fuzzy');
    assert.equal(options.length, 2);

    const base = {
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      slashOpen: true,
      options,
      activeIndex: 0,
      explicitNavigation: false,
      isBareToken: false,
      skillCount: 0,
      selectionStart: 20,
      selectionEnd: 20,
      canCycleEffort: false,
    } as const;

    // Implicit Enter on a loose fuzzy match falls through to send verbatim.
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'Enter' }), {
      type: 'send',
      queue: false,
    });
    // Pointer hover moves activeIndex without setting explicitNavigation; Enter still sends.
    assert.deepEqual(resolveComposerKeyAction({ ...base, activeIndex: 1, key: 'Enter' }), {
      type: 'send',
      queue: false,
    });
    // Tab still accepts the highlighted fuzzy match.
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'Tab' }), {
      type: 'select',
      option: options[0]!,
    });
    // Explicit arrow navigation lets Enter accept the fuzzy match.
    assert.deepEqual(
      resolveComposerKeyAction({ ...base, activeIndex: 1, key: 'Enter', explicitNavigation: true }),
      { type: 'select', option: options[1]! },
    );
  });

  test('Enter accepts exact and prefix matches, while arrows, Escape, and Backspace map cleanly', () => {
    const options = buildSlashOptions({
      query: 'pla',
      planSupported: true,
      resumeSupported: false,
      localCommands,
      skills: [{ name: 'plan-review', description: 'Review plan' }],
    });
    const base = {
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      slashOpen: true,
      options,
      activeIndex: 0,
      explicitNavigation: false,
      isBareToken: true,
      skillCount: 1,
      selectionStart: 4,
      selectionEnd: 4,
      canCycleEffort: false,
    } as const;

    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'Enter' }), {
      type: 'select',
      option: options[0]!,
    });
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'ArrowDown' }), {
      type: 'move',
      delta: 1,
    });
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'ArrowUp' }), {
      type: 'move',
      delta: -1,
    });
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'Escape' }), {
      type: 'dismiss',
    });
    assert.deepEqual(
      resolveComposerKeyAction({
        ...base,
        slashOpen: false,
        key: 'Backspace',
        selectionStart: 0,
        selectionEnd: 0,
      }),
      { type: 'removeLastSkill' },
    );
    assert.deepEqual(
      resolveComposerKeyAction({
        ...base,
        slashOpen: false,
        key: 'Backspace',
        selectionStart: 2,
        selectionEnd: 2,
      }),
      { type: 'noop' },
    );
    assert.deepEqual(
      resolveComposerKeyAction({ ...base, slashOpen: false, key: 'Enter', metaKey: true }),
      { type: 'send', queue: true },
    );
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'Enter', isComposing: true }), {
      type: 'noop',
    });
  });

  test('Enter only runs /delete on an exact bare token or explicit navigation', () => {
    const prefixOptions = buildSlashOptions({
      query: 'de',
      planSupported: false,
      resumeSupported: false,
      localCommands,
      skills: [],
    });
    assert.equal(prefixOptions[0]?.local, 'delete');
    assert.equal(prefixOptions[0]?.matchKind, 'prefix');

    const exactOptions = buildSlashOptions({
      query: 'delete',
      planSupported: false,
      resumeSupported: false,
      localCommands,
      skills: [],
    });
    assert.equal(exactOptions[0]?.local, 'delete');
    assert.equal(exactOptions[0]?.matchKind, 'exact');

    const base = {
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      slashOpen: true,
      activeIndex: 0,
      explicitNavigation: false,
      isBareToken: false,
      skillCount: 0,
      selectionStart: 7,
      selectionEnd: 7,
      canCycleEffort: false,
    } as const;

    // Typing `/de` + Enter falls through to send rather than deleting the pane.
    assert.deepEqual(
      resolveComposerKeyAction({ ...base, options: prefixOptions, isBareToken: true }),
      { type: 'send', queue: false },
    );
    // Typing `fix POST /delete` + Enter (non-bare token) falls through to send.
    assert.deepEqual(
      resolveComposerKeyAction({ ...base, options: exactOptions, isBareToken: false }),
      { type: 'send', queue: false },
    );
    // Typing bare `/delete` + Enter selects `/delete`.
    assert.deepEqual(
      resolveComposerKeyAction({ ...base, options: exactOptions, isBareToken: true }),
      { type: 'select', option: exactOptions[0]! },
    );
    // Explicitly navigating to `/delete` + Enter selects `/delete`.
    assert.deepEqual(
      resolveComposerKeyAction({
        ...base,
        options: prefixOptions,
        explicitNavigation: true,
        isBareToken: true,
      }),
      { type: 'select', option: prefixOptions[0]! },
    );
  });

  test('Shift+ArrowUp and Shift+ArrowDown cycle effort when the slash menu is closed', () => {
    const options = buildSlashOptions({
      query: 'mo',
      planSupported: false,
      resumeSupported: false,
      localCommands,
      skills: [],
    });
    const base = {
      key: 'ArrowUp',
      shiftKey: true,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      slashOpen: false,
      options: [],
      activeIndex: null,
      explicitNavigation: false,
      isBareToken: false,
      skillCount: 0,
      selectionStart: 0,
      selectionEnd: 0,
      canCycleEffort: true,
    } as const;

    assert.deepEqual(resolveComposerKeyAction(base), { type: 'cycleEffort', delta: 1 });
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'ArrowDown' }), {
      type: 'cycleEffort',
      delta: -1,
    });
    // Key auto-repeat is consumed without firing another effort change or letting selection run.
    assert.deepEqual(resolveComposerKeyAction({ ...base, repeat: true }), { type: 'consume' });
    assert.deepEqual(resolveComposerKeyAction({ ...base, key: 'ArrowDown', repeat: true }), {
      type: 'consume',
    });
    // Without Shift, arrows are normal caret movement.
    assert.deepEqual(resolveComposerKeyAction({ ...base, shiftKey: false }), { type: 'noop' });
    // Extra modifiers yield to OS/editor shortcuts.
    assert.deepEqual(resolveComposerKeyAction({ ...base, metaKey: true }), { type: 'noop' });
    assert.deepEqual(resolveComposerKeyAction({ ...base, ctrlKey: true }), { type: 'noop' });
    assert.deepEqual(resolveComposerKeyAction({ ...base, altKey: true }), { type: 'noop' });
    // Composing or disabled effort cycling yields.
    assert.deepEqual(resolveComposerKeyAction({ ...base, isComposing: true }), { type: 'noop' });
    assert.deepEqual(resolveComposerKeyAction({ ...base, canCycleEffort: false }), {
      type: 'noop',
    });
    // When the slash menu is open, arrows navigate the menu instead.
    assert.deepEqual(
      resolveComposerKeyAction({ ...base, slashOpen: true, options, activeIndex: 0 }),
      { type: 'move', delta: -1 },
    );
  });

  test('matches /compact with optional instructions only when compactSupported is true', () => {
    const withCompact = {
      ...localCommands,
      compact: { name: '/compact', description: 'Compact conversation context' },
    };
    assert.equal(
      matchLeadingLocalCommand({
        text: '/compact focus on auth',
        planSupported: false,
        resumeSupported: false,
        compactSupported: false,
        localCommands: withCompact,
      }),
      null,
    );
    assert.deepEqual(
      matchLeadingLocalCommand({
        text: '/compact',
        planSupported: false,
        resumeSupported: false,
        compactSupported: true,
        localCommands: withCompact,
      }),
      { command: 'compact', match: { token: '/compact', start: 0, end: 8 } },
    );
    assert.deepEqual(
      matchLeadingLocalCommand({
        text: '/compact focus on auth',
        planSupported: false,
        resumeSupported: false,
        compactSupported: true,
        localCommands: withCompact,
      }),
      {
        command: 'compact',
        match: { token: '/compact', start: 0, end: 8 },
        argument: 'focus on auth',
      },
    );
  });
});
