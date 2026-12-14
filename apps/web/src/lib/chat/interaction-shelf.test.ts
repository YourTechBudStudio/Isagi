import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { PendingInteractionWire } from '@isagi/shared/contracts';

import {
  answeredCount,
  approvalPreview,
  customValue,
  initialQuestionProgress,
  movesFocusToField,
  pickOption,
  reviewText,
  saveText,
  shelfKeyAction,
  submittedAnswers,
  takesKeyboardOnArrival,
  type QuestionInteraction,
  type QuestionItem,
} from './interaction-shelf.js';

const option = (id: string, label = id) => ({ id, label, description: null, recommended: false });

const single: QuestionItem = {
  id: 'scope',
  tabLabel: 'Scope',
  question: 'Which scope?',
  multiSelect: false,
  allowCustomAnswer: true,
  isSecret: false,
  options: [option('a', 'Alpha'), option('b', 'Beta')],
};
const multi: QuestionItem = {
  id: 'checks',
  tabLabel: 'Checks',
  question: 'Which checks?',
  multiSelect: true,
  allowCustomAnswer: false,
  isSecret: false,
  options: [option('lint'), option('test'), option('e2e')],
};
const secret: QuestionItem = {
  id: 'token',
  tabLabel: 'Token',
  question: 'Paste the token',
  multiSelect: false,
  allowCustomAnswer: false,
  isSecret: true,
  options: [],
};
const questions = [single, multi, secret];
const interaction: QuestionInteraction = {
  kind: 'question',
  requestId: 'q1',
  title: 'Scope',
  questions,
  requestedAt: 1,
};

describe('question progress', () => {
  test('a single-select pick answers and moves to the next unanswered tab', () => {
    const next = pickOption(questions, initialQuestionProgress, 1);
    assert.deepEqual(next, { tab: 1, answers: { scope: ['b'] } });
  });

  test('a multi-select pick toggles and stays', () => {
    const at = { tab: 1, answers: {} };
    const once = pickOption(questions, at, 0);
    const twice = pickOption(questions, pickOption(questions, once, 2), 0);
    assert.deepEqual(once, { tab: 1, answers: { checks: ['lint'] } });
    assert.deepEqual(twice.answers, { checks: ['e2e'] });
    assert.equal(twice.tab, 1);
  });

  test('a write-in replaces the choice; free text answers a 0-option question', () => {
    const withOther = saveText(questions, { tab: 0, answers: { scope: ['a'] } }, '  Gamma ');
    assert.deepEqual(withOther.answers.scope, ['Gamma']);
    assert.equal(customValue(single, withOther.answers.scope), 'Gamma');
    const typed = saveText(questions, { tab: 2, answers: {} }, 'sk-123');
    assert.deepEqual(typed.answers.token, ['sk-123']);
    assert.equal(saveText(questions, { tab: 1, answers: {} }, 'nope').answers.checks, undefined);
  });

  test('after the last unanswered question the Submit tab is next', () => {
    const answers = { scope: ['a'], checks: ['lint'] };
    assert.equal(saveText(questions, { tab: 2, answers }, 'x').tab, 3);
    assert.equal(answeredCount(questions, { ...answers, token: ['x'] }), 3);
  });

  test('review masks secrets and shows labels; submitted answers drop blanks', () => {
    assert.equal(reviewText(secret, ['sk-123'], '•••'), '•••');
    assert.equal(reviewText(single, ['b'], '•••'), 'Beta');
    assert.deepEqual(submittedAnswers(questions, { scope: ['a'], checks: [], token: [' '] }), {
      scope: ['a'],
    });
  });
});

describe('shelfKeyAction', () => {
  test('arrows clamp across the tabs, Submit included', () => {
    assert.equal(shelfKeyAction(interaction, { tab: 0, answers: {} }, 'ArrowLeft'), null);
    assert.deepEqual(shelfKeyAction(interaction, { tab: 2, answers: {} }, 'ArrowRight'), {
      type: 'tab',
      tab: 3,
    });
    assert.equal(shelfKeyAction(interaction, { tab: 3, answers: {} }, 'ArrowRight'), null);
  });

  test('digits pick options, N+1 focuses the write-in only when one is allowed', () => {
    assert.deepEqual(shelfKeyAction(interaction, initialQuestionProgress, '2'), {
      type: 'pick',
      index: 1,
    });
    assert.deepEqual(shelfKeyAction(interaction, initialQuestionProgress, '3'), {
      type: 'focusOther',
    });
    assert.equal(shelfKeyAction(interaction, { tab: 1, answers: {} }, '4'), null);
    assert.equal(shelfKeyAction(interaction, { tab: 2, answers: {} }, '1'), null);
  });

  test('Enter submits only when every question is answered', () => {
    const partial = { tab: 3, answers: { scope: ['a'] } };
    const full = { tab: 3, answers: { scope: ['a'], checks: ['lint'], token: ['x'] } };
    assert.equal(shelfKeyAction(interaction, partial, 'Enter'), null);
    assert.deepEqual(shelfKeyAction(interaction, full, 'Enter'), { type: 'submit' });
  });

  test('Enter on a multi-select tab moves on', () => {
    assert.deepEqual(
      shelfKeyAction(interaction, { tab: 1, answers: { checks: ['lint'] } }, 'Enter'),
      { type: 'tab', tab: 2 },
    );
  });

  test('approval digits follow each option’s shortcut digit', () => {
    const approval: PendingInteractionWire = {
      kind: 'approval',
      requestId: 'a1',
      toolName: 'Bash',
      title: 'Run it',
      command: 'ls',
      cwd: null,
      detail: null,
      options: [
        { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
        { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 2 },
      ],
      requestedAt: 1,
    };
    assert.deepEqual(shelfKeyAction(approval, initialQuestionProgress, '2'), {
      type: 'approve',
      optionId: 'deny',
    });
    assert.equal(shelfKeyAction(approval, initialQuestionProgress, '3'), null);
  });

  test('plan keys: O opens, digits build in each offered mode, the next one requests changes', () => {
    const plan: PendingInteractionWire = {
      kind: 'plan',
      requestId: 'p1',
      plan: { title: 'Plan', markdown: '# Plan', version: 1 },
      buildModes: ['ask', 'auto-edit'],
      requestedAt: 1,
    };
    assert.deepEqual(shelfKeyAction(plan, initialQuestionProgress, 'o'), { type: 'openPlan' });
    assert.deepEqual(shelfKeyAction(plan, initialQuestionProgress, '2'), {
      type: 'build',
      index: 1,
    });
    assert.deepEqual(shelfKeyAction(plan, initialQuestionProgress, '3'), {
      type: 'requestChanges',
    });
    assert.equal(shelfKeyAction(plan, initialQuestionProgress, '4'), null);
  });
});

describe('keys that open a text field', () => {
  test('Request changes and the write-in move focus into a field; answers do not', () => {
    const plan: PendingInteractionWire = {
      kind: 'plan',
      requestId: 'p1',
      plan: { title: 'Plan', markdown: '# Plan', version: 1 },
      buildModes: ['ask', 'auto-edit'],
      requestedAt: 1,
    };
    const changes = shelfKeyAction(plan, initialQuestionProgress, '3');
    const build = shelfKeyAction(plan, initialQuestionProgress, '2');
    const other = shelfKeyAction(interaction, initialQuestionProgress, '3');
    assert.ok(changes && build && other);
    assert.equal(movesFocusToField(changes), true);
    assert.equal(movesFocusToField(other), true);
    assert.equal(movesFocusToField(build), false);
  });
});

describe('takesKeyboardOnArrival', () => {
  test('an idle pane hands a new request the keyboard; someone typing keeps it', () => {
    assert.equal(takesKeyboardOnArrival('idleComposer', true), true);
    assert.equal(takesKeyboardOnArrival('pane', true), true);
    assert.equal(takesKeyboardOnArrival('editing', true), false);
    assert.equal(takesKeyboardOnArrival('outside', true), false);
  });

  test('focus lost with the resolved shelf before it is still the focused pane’s keyboard', () => {
    // Plan built from the reader: the answered shelf unmounted with focus, so it fell to the body.
    assert.equal(takesKeyboardOnArrival('lost', true), true);
    assert.equal(takesKeyboardOnArrival('lost', false), false);
  });
});

describe('approvalPreview', () => {
  const json = (value: unknown) => JSON.stringify(value, null, 2);

  test('an Edit is its path and a diff of old against new', () => {
    const preview = approvalPreview(
      'Edit',
      json({
        file_path: '/repo/src/a.ts',
        old_string: 'const a = 1;\nconst b = 2;',
        new_string: 'const a = 1;\nconst b = 3;',
        replace_all: false,
      }),
    );
    assert.deepEqual(preview, {
      kind: 'diff',
      path: '/repo/src/a.ts',
      lines: [
        { kind: 'ctx', text: 'const a = 1;' },
        { kind: 'del', text: 'const b = 2;' },
        { kind: 'add', text: 'const b = 3;' },
      ],
      more: 0,
    });
  });

  test('unchanged runs far from a change fold to one gap row', () => {
    const body = Array.from({ length: 10 }, (_, index) => `line ${index}`);
    const after = [...body];
    after[8] = 'changed';
    const preview = approvalPreview(
      'Edit',
      json({ file_path: 'a.ts', old_string: body.join('\n'), new_string: after.join('\n') }),
    );
    assert.equal(preview?.kind, 'diff');
    if (preview?.kind !== 'diff') return;
    assert.deepEqual(
      preview.lines.map((line) => (line.kind === 'gap' ? '⋯' : `${line.kind}:${line.text}`)),
      ['⋯', 'ctx:line 6', 'ctx:line 7', 'del:line 8', 'add:changed', 'ctx:line 9'],
    );
  });

  test('a MultiEdit shows each edit, apart', () => {
    const preview = approvalPreview(
      'MultiEdit',
      json({
        file_path: 'a.ts',
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'c', new_string: 'd' },
        ],
      }),
    );
    assert.equal(preview?.kind, 'diff');
    if (preview?.kind !== 'diff') return;
    assert.deepEqual(
      preview.lines.map((line) => line.kind),
      ['del', 'add', 'gap', 'del', 'add'],
    );
  });

  test('a long diff stops at its limit and counts the changed lines left out', () => {
    const lines = Array.from({ length: 100 }, (_, index) => `l${index}`);
    const preview = approvalPreview(
      'Edit',
      json({ file_path: 'a.ts', old_string: '', new_string: lines.join('\n') }),
    );
    assert.equal(preview?.kind, 'diff');
    if (preview?.kind !== 'diff') return;
    assert.equal(preview.lines.length, 60);
    assert.equal(preview.more, 40);
  });

  test('a Write is its path and the start of the content, real lines, not escapes', () => {
    const content = Array.from({ length: 30 }, (_, index) => `row ${index}`).join('\n') + '\n';
    const preview = approvalPreview('Write', json({ file_path: 'notes.md', content }));
    assert.equal(preview?.kind, 'write');
    if (preview?.kind !== 'write') return;
    assert.equal(preview.path, 'notes.md');
    assert.equal(preview.lines[0], 'row 0');
    assert.equal(preview.lines.length, 24);
    assert.equal(preview.more, 6);
  });

  test('anything else is the runtime’s text as given', () => {
    const raw = json({ url: 'https://example.com' });
    assert.deepEqual(approvalPreview('WebFetch', raw), { kind: 'text', text: raw });
    assert.deepEqual(approvalPreview('Edit', 'Edits outside the project need approval'), {
      kind: 'text',
      text: 'Edits outside the project need approval',
    });
    assert.deepEqual(approvalPreview('Edit', json({ file_path: 'a.ts' })), {
      kind: 'text',
      text: json({ file_path: 'a.ts' }),
    });
    assert.equal(approvalPreview('Bash', null), null);
  });
});
