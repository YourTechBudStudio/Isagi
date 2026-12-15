import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  buildSlashOptions,
  fuzzyMatch,
  highlightIndices,
  MAX_SLASH_OPTIONS,
  resolveComposerKeyAction,
  slashToken,
  withoutSlashToken,
} from './slash-menu.js';

const localCommands = {
  new: { name: '/new', description: 'Start a fresh conversation' },
  clear: { name: '/clear', description: 'Alias for /new' },
  usage: { name: '/usage', description: 'Show usage' },
  context: { name: '/context', description: 'Show context' },
  plan: { name: '/plan', description: 'Toggle plan mode' },
  resume: { name: '/resume', description: 'Resume an existing conversation' },
};

describe('slash-menu', () => {
  test('extracts and strips trailing slash tokens', () => {
    assert.equal(slashToken('/'), '/');
    assert.equal(slashToken('/pla'), '/pla');
    assert.equal(slashToken('check this /rev'), '/rev');
    assert.equal(slashToken('check this /rev '), null);
    assert.equal(slashToken('hello'), null);
    assert.equal(withoutSlashToken('/pla'), '');
    assert.equal(withoutSlashToken('check this /rev'), 'check this');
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
        { name: '/usage', kind: 'command', local: 'usage', description: 'Show usage' },
        { name: '/context', kind: 'command', local: 'context', description: 'Show context' },
        { name: '/plan', kind: 'command', local: 'plan', description: 'Toggle plan mode' },
        {
          name: '/resume',
          kind: 'command',
          local: 'resume',
          description: 'Resume an existing conversation',
        },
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

  test('caps both unfiltered and filtered lists to MAX_SLASH_OPTIONS (8)', () => {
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
    const token = slashToken('please clean up /tmp');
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
      isComposing: false,
      slashOpen: true,
      options,
      activeIndex: 0,
      explicitNavigation: false,
      skillCount: 0,
      selectionStart: 20,
      selectionEnd: 20,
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
      isComposing: false,
      slashOpen: true,
      options,
      activeIndex: 0,
      explicitNavigation: false,
      skillCount: 1,
      selectionStart: 4,
      selectionEnd: 4,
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
});
