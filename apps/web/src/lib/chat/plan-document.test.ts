import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parsePlanDocument, planDocumentHeading } from './plan-document.js';

const plan = `# Swap controllers without restarting

Switching a pane restarts the agent today. When the driver doesn't change, swap in place.

## Context

The worker lives in \`apps/runtime/src/harnesses/drivers/sdk/live-session.ts\`.

## 1. Worker: attach and detach

1. Add \`attach\` to \`harnesses/types.ts\`.
2. Keep the handle alive.
   1. A nested item is not a step.
3. Replay buffered events.

\`\`\`ts
## not a heading
1. not a step
\`\`\`

## Tests

1. Mid-turn swap keeps the pid (\`apps/runtime/src/controllers/registry.test.ts:12\`).
2. Version \`0.3.0\` is not a file.

## Tests
`;

describe('parsePlanDocument', () => {
  test('sections are the headings under the lone title, numbered prefixes dropped', () => {
    const view = parsePlanDocument(plan);
    assert.deepEqual(
      view.sections.map((section) => [section.id, section.title, section.steps]),
      [
        ['context', 'Context', 0],
        ['worker-attach-and-detach', 'Worker: attach and detach', 3],
        ['tests', 'Tests', 2],
        ['tests-2', 'Tests', 0],
      ],
    );
    assert.equal(view.steps, 5);
  });

  test('the summary is what precedes the first section', () => {
    assert.equal(
      parsePlanDocument(plan).summary,
      "Switching a pane restarts the agent today. When the driver doesn't change, swap in place.",
    );
  });

  test('files are path-like inline code, deduplicated, without line suffixes or versions', () => {
    assert.deepEqual(parsePlanDocument(plan).files, [
      'apps/runtime/src/harnesses/drivers/sdk/live-session.ts',
      'harnesses/types.ts',
      'apps/runtime/src/controllers/registry.test.ts',
    ]);
  });

  test('files from a real Claude plan: ./ prefixes folded, identifiers and negated files dropped', () => {
    const claude = `# Plan: add \`subtract\` to math.js and tests for it

## Context

\`math.js\` exports \`add\` today. No \`package.json\` or other files are needed.

## Changes

1. Add \`subtract(a, b)\` to \`math.js\` next to \`add\`.
2. Create \`math.test.mjs\` using \`node:test\` and \`assert.equal\`, importing from \`./math.js\`.

## Verification

Run \`node --test math.test.mjs\`.
`;
    const view = parsePlanDocument(claude);
    assert.deepEqual(view.files, ['math.js', 'math.test.mjs']);
  });

  test('files from a real Codex plan are deduplicated across ./ prefixes', () => {
    const codex = `# Tiny Bash Greeting Script

## Summary
Create a small \`greet.sh\` script that prints a greeting.

## Implementation Changes
- Add \`greet.sh\` with a \`#!/usr/bin/env bash\` shebang.
- Make it executable and call it as \`./greet.sh\`.

## Test Plan
- Run \`./greet.sh\` and \`./greet.sh Ada\`.
`;
    assert.deepEqual(parsePlanDocument(codex).files, ['greet.sh']);
  });

  test('identifiers, packages and refs are not files; real paths and dotfiles are', () => {
    const view = parsePlanDocument(
      'Touch `console.log`, `array.map`, `node:test`, `@isagi/shared`, `origin/main`, `https://x.dev/a.ts`, `Makefile`, `.gitignore`, `apps/runtime/src`, `apps/web/` and `src/a.ts#L3`.',
    );
    assert.deepEqual(view.files, [
      'Makefile',
      '.gitignore',
      'apps/runtime/src',
      'apps/web/',
      'src/a.ts',
    ]);
  });

  test('a negation after the span counts only when it is about the file', () => {
    const view = parsePlanDocument(
      'Update `a.ts` so it does not throw. `b.ts` stays unchanged. Leave `c.ts` as-is? No: edit `d.ts`.',
    );
    assert.deepEqual(view.files, ['a.ts', 'd.ts']);
  });

  test('a Files section is the list; reference-only files are dropped unless nothing is left', () => {
    assert.deepEqual(
      parsePlanDocument('## Steps\n\n1. Edit `a.ts`.\n\n## Files\n\n- `b.ts`\n- `c.ts`').files,
      ['b.ts', 'c.ts'],
    );
    assert.deepEqual(
      parsePlanDocument('## Steps\n\n1. Edit `a.ts`.\n\n## Risks\n\n`b.ts` may break.').files,
      ['a.ts'],
    );
    assert.deepEqual(parsePlanDocument('## Verification\n\nRun `b.ts`.').files, ['b.ts']);
  });

  test('fenced code never adds sections or steps', () => {
    const worker = parsePlanDocument(plan).sections[1];
    assert.ok(worker?.markdown.includes('## not a heading'));
  });

  test('a plan without headings is a summary and one section', () => {
    const view = parsePlanDocument('Do the thing.\n\n1. First\n2. Second');
    assert.equal(view.summary, 'Do the thing.');
    assert.deepEqual(
      view.sections.map((section) => [section.id, section.steps]),
      [['plan', 2]],
    );
  });

  test('reading time is at least a minute', () => {
    assert.equal(parsePlanDocument('Short.').readMinutes, 1);
    assert.equal(parsePlanDocument('word '.repeat(690)).readMinutes, 3);
  });
});

describe('planDocumentHeading', () => {
  test('is the first heading of a document that continues past it, and what follows', () => {
    assert.deepEqual(planDocumentHeading('# Tiny Bash Greeting Script\n\n## Summary\nCreate it.'), {
      title: 'Tiny Bash Greeting Script',
      body: '## Summary\nCreate it.',
    });
    assert.deepEqual(planDocumentHeading('Intro.\n\n## Steps\n1. Go'), {
      title: 'Steps',
      body: 'Intro.\n\n## Steps\n1. Go',
    });
    assert.equal(planDocumentHeading('Conversation compacted.'), null);
    assert.equal(planDocumentHeading('[pending] Add greet.sh\n[completed] Test it'), null);
    assert.equal(planDocumentHeading('## Lonely heading'), null);
    assert.equal(planDocumentHeading('```\n# not a heading\nx\n```'), null);
  });
});
