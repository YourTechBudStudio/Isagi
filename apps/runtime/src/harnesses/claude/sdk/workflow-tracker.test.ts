import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect, Result } from 'effect';

import {
  ClaudeWorkflowTracker,
  restoreClaudeWorkflowSpawnsWithMeta,
} from './workflow-tracker.js';

describe('ClaudeWorkflowTracker', () => {
  it('joins strictly via task_id/tool_use_id, applies workflow_agent_tool_calls deltas without clearing agents, and supports validated drill-down', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-claude-wf-'));
    try {
      const tracker = new ClaudeWorkflowTracker();

      const started = tracker.onFrame(
        {
          type: 'system',
          subtype: 'task_started',
          task_type: 'local_workflow',
          task_id: 'task_123',
          tool_use_id: 'toolu_wf_1',
          run_id: 'task-registry-unrelated-id',
          description: 'Review PR',
          prompt: 'export default async function() {}',
        } as unknown as SDKMessage,
        1000,
      );
      assert.equal(started?._tag, 'SpawnUpserted');
      assert.equal(started?.spawn.id, 'toolu_wf_1');
      assert.equal(started?.spawn.canStop, true);

      const linked = tracker.onFrame(
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_wf_1', content: 'started' }],
          },
          tool_use_result: {
            taskId: 'task_123',
            runId: 'wf_abc',
            transcriptDir: dir,
          },
        } as unknown as SDKMessage,
        1050,
      );
      assert.equal(linked?._tag, 'WorkflowUpdated');
      assert.equal(linked?.workflow.runId, 'wf_abc');

      const progress1 = tracker.onFrame(
        {
          type: 'system',
          subtype: 'task_progress',
          task_id: 'task_123',
          tool_use_id: 'toolu_wf_1',
          workflow_progress: {
            phases: [{ index: 0, title: 'Inspect', kind: 'parallel' }],
            agents: [
              {
                index: 0,
                agentId: 'agent_alpha',
                label: 'Alpha',
                phaseIndex: 0,
                phaseTitle: 'Inspect',
                state: 'progress',
                startedAt: 1100,
                toolCalls: 2,
              },
            ],
          },
        } as unknown as SDKMessage,
        1200,
      );
      assert.equal(progress1?._tag, 'WorkflowUpdated');
      assert.equal(progress1?.workflow.agents.length, 1);
      assert.equal(progress1?.workflow.agents[0]?.canDrillDown, true);

      // Tool-call delta without workflow_progress must patch in place without clearing agents
      const delta = tracker.onFrame(
        {
          type: 'system',
          subtype: 'task_progress',
          task_id: 'task_123',
          tool_use_id: 'toolu_wf_1',
          workflow_agent_tool_calls: [{ index: 0, toolCalls: 7 }],
        } as unknown as SDKMessage,
        1250,
      );
      assert.equal(delta?._tag, 'WorkflowUpdated');
      assert.equal(delta?.workflow.agents.length, 1);
      assert.equal(delta?.workflow.agents[0]?.toolCalls, 7);

      // Path traversal must be rejected
      const bad = await Effect.runPromise(
        Effect.result(tracker.readAgentTranscript('toolu_wf_1', '../escape')),
      );
      assert.ok(Result.isFailure(bad));
      assert.equal(bad.failure.reason, 'InvalidWorkflowAgentId');

      // Valid drill-down reads agent-<id>.jsonl
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'agent-agent_alpha.jsonl'),
        `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed.' }] } })}\n`,
      );
      const entries = await Effect.runPromise(
        tracker.readAgentTranscript('toolu_wf_1', 'agent_alpha'),
      );
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?._tag, 'text');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores completed workflow from custom CLAUDE_CONFIG_DIR and supports post-resume drill-down, plus degrades honestly to ledger/script', async () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-claude-restore-'));
    try {
      const configDir = join(root, 'custom-claude');
      const transcriptDir = join(root, 'wf-transcripts');
      const cwd = '/work/my-repo';
      const sessionId = 'sess-restore-1';
      const projectDir = join(configDir, 'projects', '-work-my-repo');
      const wfDir = join(projectDir, sessionId, 'workflows');
      mkdirSync(wfDir, { recursive: true });
      mkdirSync(transcriptDir, { recursive: true });

      writeFileSync(
        join(wfDir, 'wf_done.json'),
        JSON.stringify({
          workflowName: 'Ship Check',
          status: 'completed',
          script: 'export default () => {}',
          startedAt: 100,
          durationMs: 500,
          workflowProgress: {
            phases: [{ index: 0, title: 'Verify', kind: 'serial' }],
            agents: [
              {
                index: 0,
                agentId: 'a1',
                label: 'Verifier',
                phaseIndex: 0,
                phaseTitle: 'Verify',
                state: 'done',
                startedAt: 120,
                durationMs: 200,
              },
            ],
          },
        }),
      );
      writeFileSync(
        join(transcriptDir, 'agent-a1.jsonl'),
        `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All green.' }] } })}\n`,
      );

      // Write the real on-disk session JSONL with `toolUseResult` — SDK `SessionMessage` omits it!
      writeFileSync(
        join(projectDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_wf_done', content: 'ok' }],
          },
          toolUseResult: { taskId: 't_done', runId: 'wf_done', transcriptDir },
        })}\n`,
      );

      // Plain SDK SessionMessages (NO `tool_use_result` field!)
      const mainMessages = [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_wf_done', name: 'Workflow', input: { name: 'Ship Check' } },
              { type: 'tool_use', id: 'toolu_wf_interrupted', name: 'Workflow', input: { name: 'Halfway', script: 'run()' } },
            ],
          },
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_wf_done', content: 'ok' }],
          },
        },
      ] as unknown as SessionMessage[];

      const restored = restoreClaudeWorkflowSpawnsWithMeta({
        sessionId,
        cwd,
        mainMessages,
        environment: { CLAUDE_CONFIG_DIR: configDir },
      });
      assert.equal(restored.spawns.length, 2);
      assert.deepEqual(restored.spawns[0]?.workflow?.tabs, ['ledger', 'timeline', 'script']);
      assert.deepEqual(restored.spawns[1]?.workflow?.tabs, ['script']);

      // Hydrated tracker can drill down immediately after resume
      const tracker = new ClaudeWorkflowTracker(restored.spawns, restored.meta);
      const entries = await Effect.runPromise(tracker.readAgentTranscript('toolu_wf_done', 'a1'));
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?._tag === 'text' && entries[0].text, 'All green.');

      // Non-workflow local_agent task_started + task_notification transitions subagent out of running,
      // while mcp_task is ignored.
      const mcpIgnored = tracker.onFrame(
        {
          type: 'system',
          subtype: 'task_started',
          task_type: 'mcp_task',
          task_id: 'task_mcp_1',
          tool_use_id: 'toolu_mcp_1',
          description: 'Background MCP',
        } as unknown as SDKMessage,
        950,
      );
      assert.equal(mcpIgnored, null);

      const subStart = tracker.onFrame(
        {
          type: 'system',
          subtype: 'task_started',
          task_type: 'local_agent',
          task_id: 'task_sub_1',
          tool_use_id: 'toolu_sub_1',
          description: 'Explore repo',
        } as unknown as SDKMessage,
        1000,
      );
      assert.equal(subStart?._tag, 'SpawnUpserted');
      assert.equal(subStart?.spawn.parentToolUseId, null);
      assert.equal(tracker.taskIdForSpawn('toolu_sub_1'), 'task_sub_1');
      const subDone = tracker.onFrame(
        {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'task_sub_1',
          tool_use_id: 'toolu_sub_1',
          status: 'completed',
        } as unknown as SDKMessage,
        1200,
      );
      assert.equal(subDone?._tag, 'SpawnUpserted');
      assert.equal(subDone?.spawn.status, 'completed');

      // Name-match fallback when JSONL is absent and file name differs from runId, plus projects/* scan
      const scanDir = join(configDir, 'projects', '-alt-hashed-dir', 'sess-scan-2', 'workflows');
      mkdirSync(scanDir, { recursive: true });
      writeFileSync(
        join(scanDir, 'custom-filename.json'),
        JSON.stringify({
          runId: 'run-internal-99',
          workflowName: 'Nightly Audit',
          status: 'completed',
          script: 'audit()',
          startedAt: 10,
          durationMs: 20,
          workflowProgress: { phases: [], agents: [] },
        }),
      );
      const scanned = restoreClaudeWorkflowSpawnsWithMeta({
        sessionId: 'sess-scan-2',
        cwd: '/different/symlinked/path',
        mainMessages: [
          {
            type: 'assistant',
            message: {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'toolu_scan_1', name: 'Workflow', input: { name: 'Nightly Audit' } },
              ],
            },
          },
        ] as unknown as SessionMessage[],
        environment: { CLAUDE_CONFIG_DIR: configDir },
      });
      assert.equal(scanned.spawns.length, 1);
      assert.equal(scanned.spawns[0]?.status, 'completed');
      assert.deepEqual(scanned.spawns[0]?.workflow?.tabs, ['ledger', 'timeline', 'script']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
