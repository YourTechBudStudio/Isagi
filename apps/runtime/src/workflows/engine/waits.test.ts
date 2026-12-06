import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createGraph,
  defineWorkflow,
  edge,
  operation,
  outcome,
  reduce,
  suspend,
  wait,
  type NodeEvent,
} from '@yourtechbudstudio/isagi-workflow-sdk';
import { eq } from 'drizzle-orm';

import { WorkflowEngineError } from '../errors.js';
import type { AnyWorkflowDefinition } from '../structure/loader.js';
import { workflowExecutions, workflowOperations, workflowRuns } from '../tables.js';
import { withEngine, type EngineHarness } from './test-support.js';

/** Agent-turn waits through the engine: the latest-turn rule for waiting, Resume and Retry. */

const runRow = (harness: EngineHarness, runId: number) =>
  harness.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get()!;
const executions = (harness: EngineHarness, runId: number) =>
  harness.db.select().from(workflowExecutions).where(eq(workflowExecutions.runId, runId)).all();

/**
 * Spawns an agent and waits for its turn. The edge fails the run on anything but an ended turn, the
 * old workaround; the latest-turn rule is what lets a Retry recover from it.
 */
function spawnAndWait(seen: NodeEvent[]): AnyWorkflowDefinition {
  return defineWorkflow({
    command: () => ({ title: 'Agent' }),
    parse: (_origin, inputs) => inputs,
    graph: createGraph<{ n: number }>({
      key: 'agent',
      title: 'Agent',
      init: () => ({ n: 0 }),
      state: { n: reduce.replace<number>() } as never,
      entry: 'write',
      nodes: {
        write: operation(async (ctx) => {
          const handle = await ctx.spawnAgentSession({ harness: 'claude', prompt: 'Write.' });
          return suspend({ wait: wait.agentTurn(handle) });
        }),
      },
      edges: {
        out: edge({
          from: 'write',
          to: ['done'],
          choose: (_state, event) => {
            seen.push(event);
            if (event.kind === 'agent_turn' && event.outcome !== 'ended') {
              throw new Error(`the agent turn ${event.outcome}`);
            }
            return { to: 'done' };
          },
        }),
      },
      outcomes: { done: outcome({ kind: 'success', output: () => null }) },
    }) as never,
  }) as unknown as AnyWorkflowDefinition;
}

test('a turn that fails, then a manual continue, is recovered by Retry taking the latest turn', async () => {
  await withEngine(async (harness) => {
    const seen: NodeEvent[] = [];
    harness.registry.publish('agent', spawnAndWait(seen));
    const runId = await harness.launch('agent');
    assert.equal(runRow(harness, runId).status, 'waiting');

    await harness.agents.failTurn(1);
    await harness.settle();
    assert.equal(runRow(harness, runId).status, 'failed');
    const [failed] = executions(harness, runId);
    assert.equal(JSON.parse(failed!.errorJson!).stage, 'edge');

    // The person continues the agent by hand; its new turn ends.
    await harness.agents.endTurn(1, 'Fixed it by hand.');
    await harness.run(harness.engine.retry(runId));

    assert.equal(runRow(harness, runId).status, 'completed');
    assert.equal(harness.agents.prompts.length, 1, 'the saved result is reused: no new spawn');
    assert.deepEqual(
      seen.map((event) => (event.kind === 'agent_turn' ? event.outcome : event.kind)),
      ['failed', 'ended'],
    );
    const retried = executions(harness, runId)[1]!;
    assert.equal(retried.retryOf, failed!.id);
  });
});

test('a turn started while the wait is open is the one followed', async () => {
  await withEngine(async (harness) => {
    const seen: NodeEvent[] = [];
    harness.registry.publish('agent', spawnAndWait(seen));
    const runId = await harness.launch('agent');
    await harness.agents.startTurn(1);
    await harness.agents.startTurn(1);
    await harness.settle();
    assert.equal(runRow(harness, runId).status, 'waiting', 'the latest turn is still running');
    await harness.agents.endTurn(1, 'second');
    await harness.settle();
    assert.equal(runRow(harness, runId).status, 'completed');
  });
});

test('Retry refuses, leaving the run failed, when the agent session cannot be observed again', async () => {
  await withEngine(async (harness) => {
    harness.registry.publish('agent', spawnAndWait([]));
    const runId = await harness.launch('agent');
    await harness.agents.failTurn(1);
    await harness.settle();
    harness.agents.refreshFails = true;
    const refused = await harness.fail(harness.engine.retry(runId));
    assert.ok(refused instanceof WorkflowEngineError);
    assert.equal(refused.code, 'workflow_agent_observation_unavailable');
    assert.equal(runRow(harness, runId).status, 'failed');
    assert.equal(executions(harness, runId).length, 1);
  });
});

test('Resume keeps waiting on an agent whose controller is live, and delivers session_died once it is not', async () => {
  await withEngine(async (harness) => {
    const seen: NodeEvent[] = [];
    harness.registry.publish('agent', spawnAndWait(seen));
    const runId = await harness.launch('agent');
    assert.equal(runRow(harness, runId).status, 'waiting');

    // The pane switched to Fluidcast before the turn started: its terminal is stopped, but the
    // controller liveness reads the live worker.
    harness.agents.sessions.get(1)!.alive = true;
    await harness.run(harness.engine.pause(runId));
    await harness.run(harness.engine.resume(runId));
    assert.equal(runRow(harness, runId).status, 'waiting');
    assert.equal(seen.length, 0);

    // The controller is gone: the turn will never start.
    harness.agents.sessions.get(1)!.alive = false;
    await harness.run(harness.engine.pause(runId));
    await harness.run(harness.engine.resume(runId));
    assert.deepEqual(
      seen.map((event) =>
        event.kind === 'agent_turn' && event.outcome === 'interrupted'
          ? [event.outcome, event.reason]
          : event,
      ),
      [['interrupted', 'session_died']],
    );
  });
});

test('a dead agent with lost status since the prompt keeps the wait waiting, until a turn it can trust answers', async () => {
  await withEngine(async (harness) => {
    const seen: NodeEvent[] = [];
    harness.registry.publish('agent', spawnAndWait(seen));
    const runId = await harness.launch('agent');

    // Status was lost after the prompt: a turn may have started unseen, so a dead process proves nothing.
    harness.agents.loseStatus(1);
    harness.agents.sessions.get(1)!.alive = false;
    await harness.run(harness.engine.pause(runId));
    await harness.run(harness.engine.resume(runId));
    assert.equal(runRow(harness, runId).status, 'waiting');
    assert.equal(seen.length, 0);

    // A clean turn after the gap is trusted, and answers.
    await harness.agents.endTurn(1, 'Recovered.');
    await harness.settle();
    assert.deepEqual(
      seen.map((event) => (event.kind === 'agent_turn' ? event.outcome : event.kind)),
      ['ended'],
    );
  });
});

test('workflow wait stays open on an interrupted open turn until a later turn ends (D3 / ADR 0009)', async () => {
  await withEngine(async (harness) => {
    const seen: NodeEvent[] = [];
    harness.registry.publish('agent', spawnAndWait(seen));
    const runId = await harness.launch('agent');
    assert.equal(runRow(harness, runId).status, 'waiting');

    const seq = await harness.agents.startTurn(1);
    const session = harness.agents.sessions.get(1)!;
    const open = session.turns.find((turn) => turn.ref.seq === seq)!;
    session.turns[session.turns.indexOf(open)] = { ...open, interrupted: true };

    await harness.run(harness.engine.pause(runId));
    await harness.run(harness.engine.resume(runId));
    assert.equal(runRow(harness, runId).status, 'waiting');
    assert.equal(seen.length, 0);

    await harness.agents.endTurn(1, 'Steered to completion.');
    await harness.settle();
    assert.equal(runRow(harness, runId).status, 'completed');
    assert.deepEqual(
      seen.map((event) => (event.kind === 'agent_turn' ? event.outcome : event.kind)),
      ['ended'],
    );
  });
});

test('workflow wait stays open on an open turn and records the reply on failed(harness_error)', async () => {
  await withEngine(async (harness) => {
    const seen: NodeEvent[] = [];
    harness.registry.publish('agent', spawnAndWait(seen));
    const runId = await harness.launch('agent');

    // Open turn (e.g. blocked awaiting a human prompt) stays waiting rather than settling.
    const seq = await harness.agents.startTurn(1);
    await harness.settle();
    assert.equal(runRow(harness, runId).status, 'waiting');
    assert.equal(seen.length, 0);

    // When that turn fails with harness_error, the workflow delivers `failed` and records its reply.
    harness.agents.sessions.get(1)!.replies.set(seq, 'Partial diagnostic before error.');
    await harness.agents.failTurn(1, 'harness_error');
    await harness.settle();

    assert.equal(runRow(harness, runId).status, 'failed');
    assert.deepEqual(
      seen.map((event) =>
        event.kind === 'agent_turn' && event.outcome === 'failed'
          ? [event.outcome, event.reason]
          : event,
      ),
      [['failed', 'harness_error']],
    );
    const ops = harness.db
      .select()
      .from(workflowOperations)
      .where(eq(workflowOperations.runId, runId))
      .all();
    assert.equal(ops[0]?.responseText, 'Partial diagnostic before error.');
  });
});
