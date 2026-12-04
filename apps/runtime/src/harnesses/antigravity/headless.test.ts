/** Headless result parsing over agy 1.5.20 PTY output (program design §3.7, §4.5); provenance in fixtures/README.md. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { fixturesDirectory } from '../capture-fixtures.js';
import { parseAntigravityHeadless } from './headless.js';

const raw = (name: string) =>
  readFileSync(join(fixturesDirectory('antigravity'), 'headless', `${name}.raw`), 'utf8');

test('success: the reply, conversation ID and usage come from the JSON result', () => {
  assert.deepEqual(parseAntigravityHeadless(raw('success')), {
    reply: 'PONG',
    sessionId: 'cc89a432-5641-4d02-90c4-7932a7da7b24',
    usage: {
      inputTokens: 10109,
      outputTokens: 2,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: null,
      costUsd: null,
    },
    error: null,
  });
});

test('the result line starts with the DA2 query, which stripping ANSI leaves as a stray c', () => {
  const output = raw('success');
  assert.ok(output.startsWith('\x1b[>c{'), 'the fixture keeps the query on the JSON line');
  // A parser that only read lines starting with `{` would find no result here and fall back to the raw text.
  assert.equal(parseAntigravityHeadless(output).sessionId, 'cc89a432-5641-4d02-90c4-7932a7da7b24');
  assert.equal(parseAntigravityHeadless(output).reply, 'PONG');
});

test('print timeout: AGY_ERROR wins over the result status', () => {
  const parsed = parseAntigravityHeadless(raw('print_timeout'));
  assert.equal(
    parsed.error,
    'agy_error: print timeout after 4s with the turn still in progress; the response is partial',
  );
  assert.equal(parsed.sessionId, 'd3481feb-6301-4fea-a098-d5118ab92023');
  assert.equal(parsed.reply, '<redacted partial story>');
  assert.equal(parsed.usage?.inputTokens, 0);
});

test('invalid model: status ERROR gives its error text, with no conversation', () => {
  const parsed = parseAntigravityHeadless(raw('invalid_model'));
  assert.match(
    parsed.error ?? '',
    /^agy_error: invalid model selection \(--model "no-such-model-xyz" --effort ""\): model no-such-model-xyz is not recognized/,
  );
  assert.equal(parsed.sessionId, null);
  assert.equal(parsed.reply, '');
});

test('signed out: the sign-in wait times out as an agy error', () => {
  const parsed = parseAntigravityHeadless(raw('signed_out'));
  assert.equal(parsed.error, 'agy_error: authentication failed or timed out');
  assert.equal(parsed.sessionId, null);
});

test('a denied tool with an empty reply fails, naming the tool', () => {
  const parsed = parseAntigravityHeadless(raw('denied_empty'));
  assert.equal(parsed.error, 'agy_tool_denied: Bash');
  assert.equal(parsed.reply, '');
  assert.equal(parsed.sessionId, '6282e387-c7a6-46b1-82b3-7f1ba9417b6a');
});

test('a denied tool after which the model still replied completes (synthetic)', () => {
  const output = `\x1b[>c${JSON.stringify({
    conversation_id: '6282e387-c7a6-46b1-82b3-7f1ba9417b6a',
    status: 'SUCCESS',
    response: 'I could not run it, but here is the answer.\n',
    denied_actions: [{ action: 'command', display_name: 'Bash' }, { action: 'edit' }],
  })}\r\n`;
  const parsed = parseAntigravityHeadless(output);
  assert.equal(parsed.error, null);
  assert.equal(parsed.reply, 'I could not run it, but here is the answer.');
  assert.equal(parsed.usage, null);
  // The names fall back to the action when there is no display name.
  assert.equal(
    parseAntigravityHeadless(output.replace(/"response":"[^"]*"/, '"response":""')).error,
    'agy_tool_denied: Bash, edit',
  );
});

test('no JSON result: the text is the reply, and status ERROR without text is a bare agy_error', () => {
  assert.deepEqual(parseAntigravityHeadless('\x1b[>cPONG\r\n'), {
    reply: 'cPONG',
    sessionId: null,
    usage: null,
    error: null,
  });
  assert.equal(parseAntigravityHeadless('{"status":"ERROR","response":""}\n').error, 'agy_error');
  // A JSON line without a string status is not the result.
  assert.equal(parseAntigravityHeadless('{"note":"x"}\n').reply, '{"note":"x"}');
});
