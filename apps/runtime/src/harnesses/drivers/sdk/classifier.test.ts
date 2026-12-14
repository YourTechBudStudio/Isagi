import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyToolCall, extractToolResultDetail } from './classifier.js';

test('Stage 1 intercepts workflows, subagents, background shells, and named markdown artifacts', () => {
  const claudeWf = classifyToolCall({
    toolUseId: 'wf-1',
    name: 'Workflow',
    rawInput: { description: 'Review PR', script: 'await agent("check")' },
    parentToolUseId: null,
    startedAt: 1000,
  });
  assert.equal(claudeWf.interceptedOnly, true);
  assert.equal(claudeWf.spawn?.kind, 'workflow');
  assert.deepEqual(claudeWf.spawn?.workflow?.tabs, ['ledger', 'timeline', 'script']);
  assert.equal(claudeWf.spawn?.canStop, true);

  const agyWf = classifyToolCall({
    toolUseId: 'wf-2',
    name: 'run_workflow',
    rawInput: { Description: 'Fan out', Script: 'print("hi")' },
    parentToolUseId: null,
    startedAt: 1000,
  });
  assert.equal(agyWf.interceptedOnly, true);
  assert.equal(agyWf.spawn?.kind, 'workflow');
  assert.deepEqual(agyWf.spawn?.workflow?.tabs, ['script']);
  assert.equal(agyWf.spawn?.workflow?.scriptLanguage, 'python');
  assert.equal(agyWf.spawn?.canStop, false);

  const bgShell = classifyToolCall({
    toolUseId: 'sh-1',
    name: 'Bash',
    rawInput: { command: 'pnpm dev', run_in_background: true },
    parentToolUseId: null,
    startedAt: 1000,
  });
  assert.equal(bgShell.interceptedOnly, true);
  assert.equal(bgShell.spawn?.kind, 'shell');
  assert.equal(bgShell.spawn?.canStop, true);

  const artifact = classifyToolCall({
    toolUseId: 'art-1',
    name: 'write_file',
    rawInput: { Path: '/repo/docs/guide.md', Content: '# Guide' },
    parentToolUseId: null,
    startedAt: 1000,
  });
  assert.equal(artifact.interceptedOnly, false);
  assert.equal(artifact.category, 'write');
  assert.equal(artifact.spawn?.kind, 'artifact');
  assert.equal(artifact.spawn?.artifactPath, '/repo/docs/guide.md');
});

test('Stage 2 classifies explore -> write -> cmd deterministically and Stage 3 extracts typed detail', () => {
  assert.equal(
    classifyToolCall({
      toolUseId: '1',
      name: 'Read',
      rawInput: { file_path: '/repo/src/index.ts' },
      parentToolUseId: null,
      startedAt: 1,
    }).category,
    'explore',
  );
  assert.equal(
    classifyToolCall({
      toolUseId: '2',
      name: 'Edit',
      rawInput: { file_path: '/repo/src/index.ts', old_string: 'a', new_string: 'b' },
      parentToolUseId: null,
      startedAt: 1,
    }).category,
    'write',
  );
  assert.equal(
    classifyToolCall({
      toolUseId: '3',
      name: 'Bash',
      rawInput: { command: 'pnpm test' },
      parentToolUseId: null,
      startedAt: 1,
    }).category,
    'cmd',
  );

  const diffDetail = extractToolResultDetail({
    category: 'write',
    toolName: 'Edit',
    rawInput: { file_path: '/repo/src/a.ts', old_string: 'old', new_string: 'new' },
    content: 'ok',
  });
  assert.equal(diffDetail.kind, 'diff');
  if (diffDetail.kind === 'diff') {
    assert.equal(diffDetail.label, 'a.ts');
    assert.equal(diffDetail.before, 'old');
    assert.equal(diffDetail.after, 'new');
  }

  const cmdDetail = extractToolResultDetail({
    category: 'cmd',
    toolName: 'Bash',
    rawInput: { command: 'echo hi' },
    content: 'hi\n',
    exitCode: 0,
  });
  assert.equal(cmdDetail.kind, 'command');
  if (cmdDetail.kind === 'command') {
    assert.equal(cmdDetail.exitCode, 0);
    assert.equal(cmdDetail.stdout, 'hi\n');
  }
});

test('a question to the user counts with explore, not as a command, and summarizes its first question', () => {
  const ask = classifyToolCall({
    toolUseId: 'ask-1',
    name: 'AskUserQuestion',
    rawInput: {
      questions: [
        { header: 'Language', question: 'Which language should the greeting script use?' },
        { header: 'Greeting', question: 'Which greeting?' },
      ],
    },
    parentToolUseId: null,
    startedAt: 1000,
  });
  assert.equal(ask.category, 'explore');
  assert.equal(ask.summary, 'Which language should the greeting script use?');
  assert.equal(ask.spawn, null);
});
