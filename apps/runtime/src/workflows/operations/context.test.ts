import assert from 'node:assert/strict';
import test from 'node:test';

import {
  complete,
  createGraph,
  defineWorkflow,
  edge,
  operation,
  outcome,
  reduce,
  type OperationContext,
} from '@yourtechbudstudio/isagi-workflow-sdk';
import { eq } from 'drizzle-orm';

import { withEngine, type EngineHarness } from '../engine/test-support.js';
import type { AnyWorkflowDefinition } from '../structure/loader.js';
import { workflowOperations, workflowRuns } from '../tables.js';

/**
 * Launch options in the operation context (program design §4.11): the one harness-named branch in workflows.
 * A refused option rejects the author's promise before any operation row exists; an accepted one is recorded in the
 * request and passed to the spawn or headless port.
 */

type Call = (ctx: OperationContext) => Promise<unknown>;

/** Runs one operation node that makes `call`, and returns what the author's promise did. */
async function runCall(harness: EngineHarness, call: Call) {
  let outcomeOfCall: { readonly ok: true } | { readonly ok: false; readonly message: string } = {
    ok: true,
  };
  harness.registry.publish(
    'one',
    defineWorkflow({
      command: () => ({ title: 'Test workflow' }),
      parse: (_origin, inputs) => inputs,
      graph: createGraph<{ n: number }>({
        key: 'one',
        title: 'One',
        init: () => ({ n: 0 }),
        state: { n: reduce.replace<number>() } as never,
        entry: 'work',
        nodes: {
          work: operation(async (ctx) => {
            try {
              await call(ctx);
            } catch (error) {
              outcomeOfCall = { ok: false, message: (error as Error).message };
            }
            return complete();
          }),
        },
        edges: { out: edge({ from: 'work', to: ['done'], choose: () => ({ to: 'done' }) }) },
        outcomes: { done: outcome({ kind: 'success', output: () => null }) },
      }) as never,
    }) as unknown as AnyWorkflowDefinition,
  );
  const runId = await harness.launch('one');
  const run = harness.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get()!;
  assert.equal(run.status, 'completed', run.errorJson ?? '');
  const operations = harness.db
    .select()
    .from(workflowOperations)
    .where(eq(workflowOperations.runId, runId))
    .all();
  return { outcome: outcomeOfCall, operations };
}

const spawn =
  (input: Record<string, unknown>): Call =>
  (ctx) =>
    ctx.spawnAgentSession({ prompt: 'Write it.', ...input } as never);
const headless =
  (input: Record<string, unknown>): Call =>
  (ctx) =>
    ctx.runHeadlessAgent({ prompt: 'Classify.', ...input } as never);

const refusals: readonly {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly message: string;
}[] = [
  {
    name: 'opencode options on another harness',
    input: { harness: 'claude', opencode: { agent: 'plan' } },
    message:
      'The opencode options apply only to the OpenCode harness; this claude launch was refused.',
  },
  {
    name: 'an empty opencode options object on another harness',
    input: { harness: 'codex', opencode: {} },
    message:
      'The opencode options apply only to the OpenCode harness; this codex launch was refused.',
  },
  {
    name: 'an OpenCode effort without a model',
    input: { harness: 'opencode', effort: 'high' },
    message: 'An OpenCode effort needs a model: pass model as "provider/model" with effort "high".',
  },
  ...[{ agent: '' }, { agent: 'my agent' }, { agent: 7 }, 'build', null, ['build']].map(
    (opencode) => ({
      name: `opencode ${JSON.stringify(opencode)}`,
      input: { harness: 'opencode', opencode },
      message: '`opencode.agent` must be an OpenCode agent ID, such as build.',
    }),
  ),
];

for (const [kind, make] of [
  ['spawn', spawn],
  ['headless', headless],
] as const) {
  for (const refusal of refusals) {
    test(`${kind}: ${refusal.name} is refused before any operation row or launch`, async () => {
      await withEngine(async (harness) => {
        const { outcome: result, operations } = await runCall(harness, make(refusal.input));
        assert.deepEqual(result, { ok: false, message: refusal.message });
        assert.deepEqual(operations, []);
        assert.deepEqual(harness.agents.launchOptions, []);
        assert.deepEqual(harness.headless.launchOptions, []);
      });
    });
  }
}

test('spawn: an OpenCode session defaults to the build agent, records it and passes it with model and effort', async () => {
  await withEngine(async (harness) => {
    const { outcome: result, operations } = await runCall(
      harness,
      spawn({ harness: 'opencode', model: 'openai/gpt-5', effort: 'high' }),
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(operations.length, 1);
    assert.deepEqual(JSON.parse(operations[0]!.requestJson), {
      prompt: 'Write it.',
      authoredPrompt: 'Write it.',
      harness: 'opencode',
      model: 'openai/gpt-5',
      effort: 'high',
      opencode: { agent: 'build' },
    });
    assert.deepEqual(harness.agents.launchOptions, [
      { model: 'openai/gpt-5', effort: 'high', opencode: { agent: 'build' } },
    ]);
  });
});

test('headless: an OpenCode run records and passes the agent it names', async () => {
  await withEngine(async (harness) => {
    const { outcome: result, operations } = await runCall(
      harness,
      headless({ harness: 'opencode', opencode: { agent: 'plan' } }),
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(operations.length, 1);
    assert.deepEqual(JSON.parse(operations[0]!.requestJson).opencode, { agent: 'plan' });
    assert.deepEqual(harness.headless.launchOptions, [
      { model: undefined, effort: undefined, opencode: { agent: 'plan' } },
    ]);
  });
});

test('another harness records no opencode and passes its model and effort alone', async () => {
  await withEngine(async (harness) => {
    const { operations } = await runCall(harness, async (ctx) => {
      await ctx.spawnAgentSession({ harness: 'claude', prompt: 'Go.', effort: 'high' });
      await ctx.runHeadlessAgent({ harness: 'codex', prompt: 'Go.', model: 'gpt-5' });
    });
    assert.deepEqual(
      operations.map((row) => 'opencode' in JSON.parse(row.requestJson)),
      [false, false],
    );
    assert.deepEqual(harness.agents.launchOptions, [
      { model: undefined, effort: 'high', opencode: undefined },
    ]);
    assert.deepEqual(harness.headless.launchOptions, [
      { model: 'gpt-5', effort: undefined, opencode: undefined },
    ]);
  });
});
