/** OpenCode's pure launch rules (program design §3.3.3, §4.2). */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  aliasOfStoredModel,
  declaredReasoning,
  freshConfigContent,
  openCodeLaunchRequest,
  parseOpenCodeModel,
  resumeConfigContent,
  type OpenCodeLaunchRequest,
} from './launch.js';

const P = '/data/harness-integrations/opencode/plugin';

test('parseOpenCodeModel: provider before the first slash, the rest is the model; no #', () => {
  assert.deepEqual(parseOpenCodeModel('openai/gpt-5'), { provider: 'openai', model: 'gpt-5' });
  assert.deepEqual(parseOpenCodeModel('mockv/vendor/model-x'), {
    provider: 'mockv',
    model: 'vendor/model-x',
  });
  for (const invalid of ['gpt-5', '/gpt-5', 'openai/', '', 'openai/gpt-5#high']) {
    assert.equal(parseOpenCodeModel(invalid), null, invalid);
  }
});

test('launch options: accepted shapes keep the agent, model and effort, defaulting terminal agent to build when model is set', () => {
  assert.deepEqual(openCodeLaunchRequest({}, 'terminal'), {
    _tag: 'Accepted',
    request: { agent: null, model: null, effort: null },
  });
  assert.deepEqual(openCodeLaunchRequest({ model: 'openai/gpt-5' }, 'terminal'), {
    _tag: 'Accepted',
    request: { agent: 'build', model: { provider: 'openai', model: 'gpt-5' }, effort: null },
  });
  assert.deepEqual(openCodeLaunchRequest({ model: 'openai/gpt-5', effort: 'high' }, 'terminal'), {
    _tag: 'Accepted',
    request: { agent: 'build', model: { provider: 'openai', model: 'gpt-5' }, effort: 'high' },
  });
  assert.deepEqual(
    openCodeLaunchRequest(
      { model: 'openai/gpt-5', effort: 'high', opencode: { agent: 'plan' } },
      'terminal',
    ),
    {
      _tag: 'Accepted',
      request: { agent: 'plan', model: { provider: 'openai', model: 'gpt-5' }, effort: 'high' },
    },
  );
  assert.deepEqual(openCodeLaunchRequest({ model: 'openai/gpt-5' }, 'headless'), {
    _tag: 'Accepted',
    request: { agent: null, model: { provider: 'openai', model: 'gpt-5' }, effort: null },
  });
});

test('launch options: refusals carry author-facing messages', () => {
  assert.deepEqual(
    openCodeLaunchRequest({ model: 'gpt-5#high', opencode: { agent: 'build' } }, 'terminal'),
    {
      _tag: 'Refused',
      message:
        'OpenCode model "gpt-5#high" must be "provider/model", with the effort in its own field.',
    },
  );
  assert.deepEqual(openCodeLaunchRequest({ model: 'bad-model' }, 'terminal'), {
    _tag: 'Refused',
    message:
      'OpenCode model "bad-model" must be "provider/model", with the effort in its own field.',
  });
  for (const surface of ['terminal', 'headless'] as const) {
    assert.deepEqual(
      openCodeLaunchRequest({ effort: 'high', opencode: { agent: 'build' } }, surface),
      {
        _tag: 'Refused',
        message:
          'An OpenCode effort needs a model: pass model as "provider/model" with effort "high".',
      },
    );
    assert.deepEqual(openCodeLaunchRequest({ effort: 'high' }, surface), {
      _tag: 'Refused',
      message:
        'An OpenCode effort needs a model: pass model as "provider/model" with effort "high".',
    });
  }
});

const request = (overrides: Partial<OpenCodeLaunchRequest>): OpenCodeLaunchRequest => ({
  agent: null,
  model: null,
  effort: null,
  ...overrides,
});

test('fresh config content: one shape per row of §3.3.3, keys in order, no top-level model', () => {
  const model = { provider: 'mockv', model: 'mock-r' };
  const cases: readonly [OpenCodeLaunchRequest, string][] = [
    [
      request({ agent: 'build', model, effort: 'high' }),
      `{"plugins":["${P}"],"default_agent":"build","providers":{"mockv":{"models":{"mock-r@isagi-42":{"modelID":"mock-r","capabilities":{"reasoning":{"supported":true,"effort":["high"]}}}}}},"agents":{"build":{"model":"mockv/mock-r@isagi-42#high"}}}`,
    ],
    [
      request({ agent: 'build', model }),
      `{"plugins":["${P}"],"default_agent":"build","agents":{"build":{"model":"mockv/mock-r"}}}`,
    ],
    [request({ agent: 'plan' }), `{"plugins":["${P}"],"default_agent":"plan"}`],
    [request({}), `{"plugins":["${P}"]}`],
  ];
  for (const [input, expected] of cases) {
    assert.equal(
      JSON.stringify(
        freshConfigContent({ pluginDirectory: P, agentSessionId: 42, request: input }),
      ),
      expected,
    );
  }
});

test('fresh config content: a model ID containing a slash, and the thinking toggle', () => {
  assert.equal(
    JSON.stringify(
      freshConfigContent({
        pluginDirectory: P,
        agentSessionId: 7,
        request: request({
          agent: 'build',
          model: { provider: 'mockv', model: 'vendor/model-x' },
          effort: 'thinking',
        }),
      }),
    ),
    `{"plugins":["${P}"],"default_agent":"build","providers":{"mockv":{"models":{"vendor/model-x@isagi-7":{"modelID":"vendor/model-x","capabilities":{"reasoning":{"supported":true,"toggle":true}}}}}},"agents":{"build":{"model":"mockv/vendor/model-x@isagi-7#thinking"}}}`,
  );
});

test('declaredReasoning: an effort list, or a toggle for thinking', () => {
  assert.deepEqual(declaredReasoning('high'), { supported: true, effort: ['high'] });
  assert.deepEqual(declaredReasoning('thinking'), { supported: true, toggle: true });
});

test('stored models: the alias is recognized from the raw session_v2.model, with any session number', () => {
  // Raw texts from P1-Q1 and P3-Q2.
  const bare = JSON.parse('{"id":"mock-r@isagi-42","providerID":"mockv"}') as {
    id: string;
    providerID: string;
  };
  assert.deepEqual(aliasOfStoredModel({ ...bare, variant: null }), {
    provider: 'mockv',
    alias: 'mock-r@isagi-42',
    modelID: 'mock-r',
    reasoning: null,
  });
  assert.deepEqual(
    aliasOfStoredModel({ id: 'vendor/model-x@isagi-9', providerID: 'mockv', variant: 'high' }),
    {
      provider: 'mockv',
      alias: 'vendor/model-x@isagi-9',
      modelID: 'vendor/model-x',
      reasoning: { supported: true, effort: ['high'] },
    },
  );
  assert.equal(aliasOfStoredModel({ id: 'mock-r', providerID: 'mockv', variant: 'high' }), null);
  assert.equal(
    aliasOfStoredModel({ id: 'mock-r@isagi-x', providerID: 'mockv', variant: null }),
    null,
  );
});

test('resume config content: the alias re-declared with the stored variant; plugins only otherwise', () => {
  const resume = (stored: Parameters<typeof resumeConfigContent>[0]['stored']) =>
    JSON.stringify(resumeConfigContent({ pluginDirectory: P, stored }));
  assert.equal(
    resume({ id: 'mock-r@isagi-42', providerID: 'mockv', variant: 'high' }),
    `{"plugins":["${P}"],"providers":{"mockv":{"models":{"mock-r@isagi-42":{"modelID":"mock-r","capabilities":{"reasoning":{"supported":true,"effort":["high"]}}}}}}}`,
  );
  for (const variant of [null, 'default']) {
    assert.equal(
      resume({ id: 'mock-r@isagi-42', providerID: 'mockv', variant }),
      `{"plugins":["${P}"],"providers":{"mockv":{"models":{"mock-r@isagi-42":{"modelID":"mock-r"}}}}}`,
    );
  }
  assert.equal(
    resume({ id: 'mock-r', providerID: 'mockv', variant: 'low' }),
    `{"plugins":["${P}"]}`,
  );
  assert.equal(resume(null), `{"plugins":["${P}"]}`);
});
