import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { nativeClaudeTranscriptPath } from '../conversation.js';
import { readClaudeSubagentRun } from './subagent-run.js';

const cwd = '/work/invented';
const sessionId = 'session';

const reply = (model: string, effort: Readonly<Record<string, unknown>> = {}) =>
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', model, content: [] },
    ...effort,
  });
const toolResult = (bytes: number) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(bytes) } });

describe('readClaudeSubagentRun', () => {
  let claudeDirectory: string;
  beforeEach(() => {
    claudeDirectory = mkdtempSync(join(tmpdir(), 'isagi-subagent-run-'));
  });
  afterEach(() => rmSync(claudeDirectory, { recursive: true, force: true }));

  const read = (agentId = 'a1') =>
    readClaudeSubagentRun({
      sessionId,
      agentId,
      cwd,
      environment: { CLAUDE_CONFIG_DIR: claudeDirectory },
    });
  const write = (...lines: ReadonlyArray<string>) => {
    const main = nativeClaudeTranscriptPath({ claudeDirectory, cwd, harnessSessionId: sessionId });
    const directory = join(dirname(main), sessionId, 'subagents');
    mkdirSync(directory, { recursive: true });
    writeFileSync(main, '');
    writeFileSync(join(directory, 'agent-a1.jsonl'), lines.join('\n'));
  };

  it('takes model and effort from the same, latest reply', () => {
    write(
      reply('claude-opus-5-6', { effort: 'high' }),
      reply('claude-haiku-5-5', { effort: 'high', perTurnEffort: 'medium' }),
      toolResult(10),
    );
    assert.deepEqual(read(), { model: 'claude-haiku-5-5', effort: 'medium' });
  });

  it("does not lend an earlier reply's effort to a latest reply without one", () => {
    write(reply('claude-opus-5-6', { effort: 'high' }), reply('claude-haiku-5-5'));
    assert.deepEqual(read(), { model: 'claude-haiku-5-5', effort: null });
  });

  it('skips synthetic replies and lines still being written', () => {
    write(
      reply('claude-opus-5-6', { effort: 'high' }),
      reply('<synthetic>'),
      reply('claude-haiku-5-5', { effort: 'low' }).slice(0, -5),
    );
    assert.deepEqual(read(), { model: 'claude-opus-5-6', effort: 'high' });
  });

  it('looks past large tool results that follow the reply', () => {
    write(reply('claude-opus-5-6', { effort: 'high' }), toolResult(200 * 1024));
    assert.deepEqual(read(), { model: 'claude-opus-5-6', effort: 'high' });
  });

  it('is null when there is nothing to read', () => {
    assert.equal(read(), null);
    write(toolResult(10));
    assert.equal(read(), null);
    assert.equal(read('../a1'), null);
  });

  it('ignores an effort that is not a name', () => {
    write(reply('claude-opus-5-6', { effort: { level: 'high' } }));
    assert.deepEqual(read(), { model: 'claude-opus-5-6', effort: null });
  });
});
