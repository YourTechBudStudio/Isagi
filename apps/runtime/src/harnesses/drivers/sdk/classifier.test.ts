import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyStreamingToolCall,
  classifyToolCall,
  extractToolResultDetail,
  isSpawnToolName,
  parsePartialToolInput,
} from './classifier.js';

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
    rawInput: { command: 'pnpm dev', description: 'Dev server', run_in_background: true },
    parentToolUseId: null,
    startedAt: 1000,
  });
  assert.equal(bgShell.interceptedOnly, true);
  assert.equal(bgShell.spawn?.kind, 'shell');
  assert.equal(bgShell.spawn?.title, 'Dev server');
  assert.equal(bgShell.spawn?.command, 'pnpm dev');
  assert.equal(bgShell.spawn?.subtitle, 'pnpm dev');
  assert.equal(bgShell.spawn?.canStop, true);

  const bgShellWithoutCmd = classifyToolCall({
    toolUseId: 'sh-2',
    name: 'Bash',
    rawInput: { run_in_background: true },
    parentToolUseId: null,
    startedAt: 1000,
  });
  assert.equal(bgShellWithoutCmd.spawn?.title, 'Background shell');
  assert.equal(bgShellWithoutCmd.spawn?.command, undefined);
  assert.equal(bgShellWithoutCmd.spawn?.subtitle, null);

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

test('Stage 2 classifies skills (explicit tool or skill.md in path/command) and uses best-effort matching', () => {
  const skillTool = classifyToolCall({
    toolUseId: 'sk-1',
    name: 'Skill',
    rawInput: { skill: 'design-system' },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(skillTool.category, 'skill');
  assert.equal(skillTool.summary, 'design-system');

  const skillRead = classifyToolCall({
    toolUseId: 'sk-2',
    name: 'read_file',
    rawInput: { Path: '/repo/.agents/skills/design-system/SKILL.md' },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(skillRead.category, 'skill');
  assert.equal(skillRead.summary, 'design-system/SKILL.md');

  const skillBash = classifyToolCall({
    toolUseId: 'sk-3',
    name: 'Bash',
    rawInput: { command: 'cat /repo/skills/fix-bug/skill.md' },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(skillBash.category, 'skill');
  assert.equal(skillBash.summary, 'fix-bug/skill.md');

  // Regular bash with rg/grep stays cmd (chained commands could mutate), unless categoryHint says explore
  const bashGrep = classifyToolCall({
    toolUseId: 'cmd-1',
    name: 'Bash',
    rawInput: { command: 'rg foo src/ && echo done > out.txt' },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(bashGrep.category, 'cmd');

  const hintedExplore = classifyToolCall({
    toolUseId: 'cmd-2',
    name: 'Shell',
    rawInput: { command: 'rg foo src/' },
    categoryHint: 'explore',
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(hintedExplore.category, 'explore');

  // Best-effort substring matching for new/unseen tool names
  assert.equal(
    classifyToolCall({
      toolUseId: 'exp-1',
      name: 'ToolSearch',
      rawInput: { query: 'auth' },
      parentToolUseId: null,
      startedAt: 1,
    }).category,
    'explore',
  );
  assert.equal(
    classifyToolCall({
      toolUseId: 'exp-2',
      name: 'ask_question',
      rawInput: { questions: [{ question: 'Continue?' }] },
      parentToolUseId: null,
      startedAt: 1,
    }).category,
    'explore',
  );

  // Writes to SKILL.md (or content mentioning SKILL.md) MUST stay 'write' so diffs & artifacts work
  const editSkill = classifyToolCall({
    toolUseId: 'wr-sk-1',
    name: 'Edit',
    rawInput: {
      file_path: '/repo/apps/runtime/src/harnesses/skill-content/SKILL.md',
      old_string: 'a',
      new_string: 'b',
    },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(editSkill.category, 'write');
  const editSkillDetail = extractToolResultDetail({
    category: editSkill.category,
    toolName: 'Edit',
    rawInput: {
      file_path: '/repo/apps/runtime/src/harnesses/skill-content/SKILL.md',
      old_string: 'a',
      new_string: 'b',
    },
    content: 'ok',
  });
  assert.equal(editSkillDetail.kind, 'diff');

  const writeMentioningSkill = classifyToolCall({
    toolUseId: 'wr-sk-2',
    name: 'Write',
    rawInput: {
      file_path: '/repo/docs/guide.md',
      content: 'Read SKILL.md before editing.',
    },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(writeMentioningSkill.category, 'write');
  assert.equal(writeMentioningSkill.spawn?.kind, 'artifact');

  const codexFileChangeSkill = classifyToolCall({
    toolUseId: 'wr-sk-3',
    name: 'fileChange',
    categoryHint: 'write',
    rawInput: { path: '/repo/.agents/skills/design-system/SKILL.md' },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(codexFileChangeSkill.category, 'write');

  // Whole-token matching prevents substring false positives (spreadsheet, webhook, preview, review, todo)
  for (const name of [
    'mcp__sheets__update_spreadsheet',
    'submit_review',
    'webhook_trigger',
    'preview_deploy',
    'create_thread',
    'TodoWrite',
  ]) {
    assert.equal(
      classifyToolCall({
        toolUseId: `fp-${name}`,
        name,
        rawInput: {},
        parentToolUseId: null,
        startedAt: 1,
      }).category,
      'cmd',
      `${name} should classify as cmd`,
    );
  }
});

test('Stage 1 extracts structured model, effort, and prompt for subagents and Stage 3 handles multi-edit Edits', () => {
  const agy = classifyToolCall({
    toolUseId: 'sub-1',
    name: 'invoke_subagent',
    rawInput: {
      TypeName: 'research',
      Role: 'Codebase Researcher',
      Model: 'pro',
      Prompt: 'Inspect auth routes',
    },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(agy.spawn?.title, 'Codebase Researcher');
  assert.equal(agy.spawn?.subtitle, 'research');
  assert.equal(agy.spawn?.model, 'pro');
  assert.equal(agy.spawn?.prompt, 'Inspect auth routes');

  const agyInherit = classifyToolCall({
    toolUseId: 'sub-2',
    name: 'invoke_subagent',
    rawInput: {
      TypeName: 'self',
      Role: 'Worker',
      Model: 'inherit',
      Prompt: 'Do work',
    },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(agyInherit.spawn?.model, undefined);

  const codex = classifyToolCall({
    toolUseId: 'sub-3',
    name: 'collabAgentToolCall',
    rawInput: {
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      prompt: 'Check types',
    },
    parentToolUseId: null,
    startedAt: 1,
  });
  assert.equal(codex.spawn?.model, 'gpt-6.2-sol');
  assert.equal(codex.spawn?.effort, 'high');
  assert.equal(codex.spawn?.prompt, 'Check types');

  const multiDiff = extractToolResultDetail({
    category: 'write',
    toolName: 'edit_file',
    rawInput: {
      Path: '/repo/src/app.ts',
      Edits: [
        { Target: 'const a = 1;', Replacement: 'const a = 2;' },
        { Target: 'const b = 3;', Replacement: 'const b = 4;' },
      ],
    },
    content: 'Applied 2 edits',
  });
  assert.equal(multiDiff.kind, 'diff');
  if (multiDiff.kind === 'diff') {
    assert.equal(multiDiff.path, '/repo/src/app.ts');
    assert.match(multiDiff.before ?? '', /const a = 1;/);
    assert.match(multiDiff.after ?? '', /const b = 4;/);
  }
});

test('parsePartialToolInput and classifyStreamingToolCall scrape shared classifier fields and unicode escapes', () => {
  assert.deepEqual(parsePartialToolInput('{"command":"pnpm \\u0074est'), {
    command: 'pnpm test',
  });
  assert.deepEqual(parsePartialToolInput('{"name":"design-system'), {
    name: 'design-system',
  });
  const skill = classifyStreamingToolCall('Skill', '{"name":"design-system');
  assert.equal(skill.category, 'skill');
  assert.equal(skill.summary, 'design-system');

  const write = classifyStreamingToolCall('Edit', '{"file_path":"/repo/src/ToolRunBlock.tsx');
  assert.equal(write.category, 'write');
  assert.equal(write.summary, 'ToolRunBlock.tsx');

  assert.equal(isSpawnToolName('Agent'), true);
  assert.equal(isSpawnToolName('Task'), true);
  assert.equal(isSpawnToolName('Workflow'), true);
  assert.equal(isSpawnToolName('Bash'), false);
});
