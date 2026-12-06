import assert from 'node:assert/strict';
import test from 'node:test';

import { Result } from 'effect';

import {
  doubleEscInterrupt,
  modifierGapMs,
  normalizeHarnessPrompt,
  pastedPrompt,
  PromptInputError,
  singleEscInterrupt,
  submitGapMs,
} from './input.js';

test('singleEscInterrupt and doubleEscInterrupt build exact InputStep sequences', () => {
  assert.deepEqual(singleEscInterrupt, [{ write: '\x1b' }]);
  assert.deepEqual(doubleEscInterrupt(200), [
    { write: '\x1b' },
    { pauseMs: 200 },
    { write: '\x1b' },
  ]);
});

test('pastedPrompt separates modifiers with modifierGapMs and submits after submitGapMs', () => {
  const encoding = pastedPrompt(({ name }) => `/${name}`);
  const steps = encoding.prepareInput({
    modifiers: [
      { kind: 'skill', name: 'a' },
      { kind: 'skill', name: 'b' },
    ],
    text: 'run',
  });
  assert.deepEqual(steps, [
    { write: '\x1b[200~/a \x1b[201~' },
    { pauseMs: modifierGapMs },
    { write: '\x1b[200~/b \x1b[201~' },
    { pauseMs: modifierGapMs },
    { write: '\x1b[200~run\x1b[201~' },
    { pauseMs: submitGapMs },
    { write: '\r' },
  ]);
});

test('normalizeHarnessPrompt normalizes valid prompts and modifiers verbatim', () => {
  const withBoth = normalizeHarnessPrompt({
    promptInput: {
      modifiers: [
        { kind: 'skill', name: 'review' },
        { kind: 'skill', name: 'ship' },
      ],
      prompt: '  keep spacing\n',
    },
    harnessAvailable: true,
  });
  assert.ok(Result.isSuccess(withBoth));
  assert.deepEqual(withBoth.success, {
    modifiers: [
      { kind: 'skill', name: 'review' },
      { kind: 'skill', name: 'ship' },
    ],
    text: '  keep spacing\n',
  });

  const whitespacePrompt = normalizeHarnessPrompt({
    promptInput: {
      modifiers: [{ kind: 'command', name: 'compact' }],
      prompt: ' \t\n ',
    },
    harnessAvailable: true,
  });
  assert.ok(Result.isSuccess(whitespacePrompt));
  assert.deepEqual(whitespacePrompt.success, {
    modifiers: [{ kind: 'command', name: 'compact' }],
    text: undefined,
  });

  const unavailablePlainPrompt = normalizeHarnessPrompt({
    promptInput: { prompt: 'plain prompt' },
    harnessAvailable: false,
  });
  assert.ok(Result.isSuccess(unavailablePlainPrompt));
  assert.deepEqual(unavailablePlainPrompt.success, { modifiers: [], text: 'plain prompt' });
});

test('normalizeHarnessPrompt rejects invalid prompts, invalid modifiers, empty input, and unavailable-harness modifiers', () => {
  const cases = [
    [{ prompt: 123 }, true, 'invalid_prompt'],
    [{ modifiers: 'review' }, true, 'invalid_modifier'],
    [{ modifiers: [null] }, true, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'other', name: 'review' }] }, true, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: 42 }] }, true, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: '' }] }, true, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: 'two words' }] }, true, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: 'zero\u200bwidth' }] }, true, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: '/review' }] }, true, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: '$review' }] }, true, 'invalid_modifier'],
    [
      {
        modifiers: [
          { kind: 'command', name: 'review' },
          { kind: 'skill', name: 'extra' },
        ],
      },
      true,
      'invalid_modifier',
    ],
    [{}, true, 'empty_input'],
    [{ modifiers: [], prompt: '   ' }, true, 'empty_input'],
    [{ modifiers: [{ kind: 'skill', name: 'review' }] }, false, 'invalid_modifier'],
  ] as const;

  for (const [promptInput, harnessAvailable, reason] of cases) {
    const result = normalizeHarnessPrompt({ promptInput, harnessAvailable });
    assert.ok(
      Result.isFailure(result),
      `expected failure (${reason}) for ${JSON.stringify(promptInput)}`,
    );
    assert.ok(result.failure instanceof PromptInputError);
    assert.equal(result.failure.reason, reason);
  }

  const commandConflict = normalizeHarnessPrompt({
    promptInput: {
      modifiers: [
        { kind: 'skill', name: 'first' },
        { kind: 'command', name: 'review' },
      ],
    },
    harnessAvailable: true,
  });
  assert.ok(Result.isFailure(commandConflict));
  assert.equal(commandConflict.failure.modifierIndex, 1);
  assert.equal(commandConflict.failure.modifierKind, 'command');
  assert.equal(commandConflict.failure.modifierName, 'review');
});
