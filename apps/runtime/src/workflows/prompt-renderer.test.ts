import assert from 'node:assert/strict';
import test from 'node:test';

import type { WorkflowPromptInput } from '@yourtechbudstudio/isagi-workflow-sdk';

import type { AgentHarness } from '@isagi/shared/contracts';

import { harnessPromptText } from '../harnesses/index.js';
import { renderWorkflowPrompt, WorkflowPromptInputError } from './prompt-renderer.js';

const structured = (harness: AgentHarness, promptInput: WorkflowPromptInput) =>
  renderWorkflowPrompt({ harness, promptInput, operation: 'send_agent_prompt' });

// The one-string form a headless run and the operation log receive.
const render = (harness: AgentHarness, promptInput: WorkflowPromptInput) =>
  harnessPromptText(harness, structured(harness, promptInput));

test('hands invocations to the harness apart from the text', () => {
  assert.deepEqual(
    structured('claude', {
      modifiers: [
        { kind: 'skill', name: 'review' },
        { kind: 'skill', name: 'isagi-docs' },
      ],
      prompt: 'task',
    }),
    {
      invocations: [
        { kind: 'skill', name: 'review' },
        { kind: 'skill', name: 'isagi-docs' },
      ],
      text: 'task',
    },
  );
  assert.deepEqual(
    structured('claude', { modifiers: [{ kind: 'command', name: 'review' }], prompt: ' ' }),
    {
      invocations: [{ kind: 'command', name: 'review' }],
      text: undefined,
    },
  );
});

test('renders harness-native skill and command tokens', () => {
  const cases = [
    ['pi', '/skill:isagi-docs', '/isagi-docs'],
    ['claude', '/isagi-docs', '/isagi-docs'],
    ['codex', '$isagi-docs', '$isagi-docs'],
    ['antigravity', '/isagi-docs', '/isagi-docs'],
  ] as const;
  for (const [harness, skill, command] of cases) {
    assert.equal(render(harness, { modifiers: [{ kind: 'skill', name: 'isagi-docs' }] }), skill);
    assert.equal(
      render(harness, { modifiers: [{ kind: 'command', name: 'isagi-docs' }] }),
      command,
    );
  }
});

test('composes ordered skills and preserves a present prompt verbatim', () => {
  assert.equal(
    render('pi', {
      modifiers: [
        { kind: 'skill', name: 'plugin:first' },
        { kind: 'skill', name: 'second' },
      ],
      prompt: '  task\nnext  ',
    }),
    '/skill:plugin:first /skill:second   task\nnext  ',
  );
  assert.equal(render('codex', { prompt: '\t task  ' }), '\t task  ');
  assert.equal(
    render('antigravity', {
      modifiers: [
        { kind: 'skill', name: 'review' },
        { kind: 'skill', name: 'ship' },
      ],
      prompt: 'task',
    }),
    '/review /ship task',
  );
});

test('an unavailable harness renders a plain prompt and refuses modifiers', () => {
  // Every roster harness is implemented, so the unavailable path is reached through an ID the roster does not know.
  const unknown = 'gemini' as unknown as AgentHarness;
  assert.equal(render(unknown, { prompt: 'task' }), 'task');
  assert.throws(
    () => render(unknown, { modifiers: [{ kind: 'skill', name: 'review' }] }),
    (error) =>
      error instanceof WorkflowPromptInputError &&
      error.reason === 'invalid_modifier' &&
      /not available in this version/.test(error.message),
  );
});

test('OpenCode renders skills and commands as slash invocations', () => {
  assert.equal(
    render('opencode', { modifiers: [{ kind: 'skill', name: 'review' }], prompt: 'task' }),
    '/review task',
  );
});

test('treats omitted modifiers as empty and whitespace-only prompts as absent', () => {
  assert.equal(render('claude', { prompt: 'task' }), 'task');
  assert.equal(
    render('claude', {
      modifiers: [{ kind: 'skill', name: 'review' }],
      prompt: ' \n\t ',
    }),
    '/review',
  );
});

test('accepts unknown modifier properties without changing known semantics', () => {
  assert.equal(
    render('claude', {
      modifiers: [{ kind: 'skill', name: 'review', future: true }] as never,
    }),
    '/review',
  );
});

test('reports only the three coarse validation reasons', () => {
  const cases: readonly [WorkflowPromptInput, WorkflowPromptInputError['reason']][] = [
    [{ prompt: 42 as never }, 'invalid_prompt'],
    [{ modifiers: 'review' as never }, 'invalid_modifier'],
    [{ modifiers: [undefined] as never }, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill' }] as never }, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'other', name: 'review' }] as never }, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: '' }] }, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: 'two words' }] }, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: 'zero\u200bwidth' }] }, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: 'bidi\u2066name' }] }, 'invalid_modifier'],
    [{ modifiers: [{ kind: 'skill', name: '/review' }] }, 'invalid_modifier'],
    [
      {
        modifiers: [
          { kind: 'command', name: 'review' },
          { kind: 'skill', name: 'typescript' },
        ] as never,
      },
      'invalid_modifier',
    ],
    [
      {
        modifiers: [
          { kind: 'command', name: 'review' },
          { kind: 'command', name: 'test' },
        ] as never,
      },
      'invalid_modifier',
    ],
    [{}, 'empty_input'],
    [{ modifiers: [], prompt: ' \n ' }, 'empty_input'],
  ];

  const sparse = new Array(1) as WorkflowPromptInput['modifiers'];
  const allCases: readonly [WorkflowPromptInput, WorkflowPromptInputError['reason']][] = [
    ...cases,
    [{ modifiers: sparse }, 'invalid_modifier'],
  ];
  for (const [promptInput, reason] of allCases) {
    assert.throws(
      () => render('pi', promptInput),
      (error) => {
        assert.ok(error instanceof WorkflowPromptInputError);
        assert.equal(error.reason, reason);
        assert.equal(error.harness, 'pi');
        assert.equal(error.operation, 'send_agent_prompt');
        return true;
      },
    );
  }
});

test('does not normalize author-controlled Unicode modifier names', () => {
  assert.equal(
    render('codex', { modifiers: [{ kind: 'skill', name: 'cafe\u0301' }] }),
    '$cafe\u0301',
  );
});
