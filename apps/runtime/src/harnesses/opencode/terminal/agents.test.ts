/** The OpenCode agent check's parse and decision (program design §4.3, P1-Q4). It never spawns OpenCode. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { fixturesDirectory } from '../../capture-fixtures.js';
import { decideOpenCodeAgent, parseOpenCodeAgents } from './agents.js';

const captured = (variant: 'a' | 'b') =>
  readFileSync(join(fixturesDirectory('opencode'), 'agents', `rc-noise-${variant}.stdout`), 'utf8');

const projectAgents = [
  ['build', 'primary', false],
  ['compaction', 'primary', true],
  ['explore', 'subagent', false],
  ['general', 'subagent', false],
  ['plan', 'primary', false],
  ['projagent', 'primary', false],
  ['projall', 'all', false],
  ['projhidden', 'primary', true],
  ['projjson', 'all', false],
  ['projsub', 'subagent', false],
  ['summary', 'primary', true],
  ['title', 'primary', true],
] as const;

test('parses the captured list after login-shell noise, including a bare [ line before it', () => {
  for (const variant of ['a', 'b'] as const) {
    assert.deepEqual(
      parseOpenCodeAgents(captured(variant))?.map((agent) => [agent.id, agent.mode, agent.hidden]),
      projectAgents,
      variant,
    );
  }
});

test('tolerates output after the array and fills absent fields', () => {
  assert.deepEqual(
    parseOpenCodeAgents('noise\n[\n  {"id": "build"},\n  {"name": "no id"}\n]\n[zlogout] bye\n]\n'),
    [{ id: 'build', mode: '', hidden: false }],
  );
});

test('null for output with no parsable array: empty, truncated or not an array', () => {
  const truncated = captured('a').slice(0, captured('a').length / 2);
  for (const stdout of ['', truncated, '[zshrc] only noise\n', '{\n"id": "build"\n}\n']) {
    assert.equal(parseOpenCodeAgents(stdout), null);
  }
});

test('decision: primary and all are usable; unknown, subagent and hidden are refused', () => {
  const agents = parseOpenCodeAgents(captured('a')) ?? [];
  assert.deepEqual(decideOpenCodeAgent(agents, 'build'), { _tag: 'Usable' });
  assert.deepEqual(decideOpenCodeAgent(agents, 'projagent'), { _tag: 'Usable' });
  assert.deepEqual(decideOpenCodeAgent(agents, 'projall'), { _tag: 'Usable' });
  assert.deepEqual(decideOpenCodeAgent(agents, 'missing'), { _tag: 'Refused', reason: 'unknown' });
  assert.deepEqual(decideOpenCodeAgent(agents, 'projsub'), { _tag: 'Refused', reason: 'subagent' });
  assert.deepEqual(decideOpenCodeAgent(agents, 'projhidden'), {
    _tag: 'Refused',
    reason: 'hidden',
  });
});
