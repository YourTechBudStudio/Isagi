import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect, Result } from 'effect';

import { ClaudeWorkflowTracker, restoreClaudeWorkflowSpawnsWithMeta } from './workflow-tracker.js';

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
              {
                type: 'tool_use',
                id: 'toolu_wf_done',
                name: 'Workflow',
                input: { name: 'Ship Check' },
              },
              {
                type: 'tool_use',
                id: 'toolu_wf_interrupted',
                name: 'Workflow',
                input: { name: 'Halfway', script: 'run()' },
              },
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

      // Non-workflow tasks (mcp_task, local_agent) are ignored by ClaudeWorkflowTracker
      // (ClaudeBackgroundWork owns sub-agents and background shells).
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

      const subIgnored = tracker.onFrame(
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
      assert.equal(subIgnored, null);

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
                {
                  type: 'tool_use',
                  id: 'toolu_scan_1',
                  name: 'Workflow',
                  input: { name: 'Nightly Audit' },
                },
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

/**
 * `fixtures/workflow-count-lines/` is a trimmed copy of one real Claude Code 2.1.346 session
 * (`~/.claude/projects/<cwd>/`) that ran a two-agent `Workflow` to completion: the Workflow
 * `tool_use` and its `tool_result` line (with `toolUseResult`), `workflows/<runId>.json`, the script,
 * and `subagents/workflows/<runId>/` (journal, agent metas, agent transcripts reduced to their
 * `user`/`assistant` lines). `<CLAUDE_PROJECT_DIR>` stands for the session's project directory and
 * `/work/accept-project` for its cwd.
 */
const FIXTURE = fileURLToPath(new URL('./fixtures/workflow-count-lines/', import.meta.url));
const SESSION_ID = '0794cd62-036e-42cd-8c17-e4c943b5791a';
const RUN_ID = 'wf_6edf7eeb-82d';
const TASK_ID = 'wmujekgsh';
const TOOL_USE_ID = 'toolu_01Xut9BdDSApW8MxX74bMReY';
const CWD = '/work/accept-project';
const AGENT_MATH = 'ab0a821c48ecf1613';
const AGENT_README = 'aa0c1f5d63083582b';

interface InstalledFixture {
  readonly configDir: string;
  readonly projectDir: string;
  readonly transcriptDir: string;
  readonly finalRecordPath: string;
  readonly journalLines: readonly string[];
  readonly sessionLines: readonly Record<string, unknown>[];
}

/** Copies the fixture into `<root>/claude/projects/-work-accept-project/` with real paths filled in. */
function installFixture(root: string): InstalledFixture {
  const configDir = join(root, 'claude');
  const projectDir = join(configDir, 'projects', CWD.replace(/[^A-Za-z0-9]/g, '-'));
  cpSync(FIXTURE, projectDir, { recursive: true });
  const fill = (path: string): void => {
    if (statSync(path).isDirectory()) {
      for (const entry of readdirSync(path)) fill(join(path, entry));
      return;
    }
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('<CLAUDE_PROJECT_DIR>', projectDir));
  };
  fill(projectDir);
  const transcriptDir = join(projectDir, SESSION_ID, 'subagents', 'workflows', RUN_ID);
  const sessionLines = readFileSync(join(projectDir, `${SESSION_ID}.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    configDir,
    projectDir,
    transcriptDir,
    finalRecordPath: join(projectDir, SESSION_ID, 'workflows', `${RUN_ID}.json`),
    journalLines: readFileSync(join(transcriptDir, 'journal.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0),
    sessionLines,
  };
}

/** What `getSessionMessages` returns: the stored lines without `toolUseResult`. */
function sdkSessionMessages(fixture: InstalledFixture): SessionMessage[] {
  return fixture.sessionLines.map((line) => {
    const { toolUseResult: _omitted, ...rest } = line;
    return rest as unknown as SessionMessage;
  });
}

/** The live `user` frame carrying the Workflow tool result, as the SDK streams it. */
function toolResultFrame(fixture: InstalledFixture): SDKMessage {
  const line = fixture.sessionLines.find((entry) => entry['toolUseResult'] !== undefined)!;
  return {
    type: 'user',
    message: line['message'],
    parent_tool_use_id: null,
    tool_use_result: line['toolUseResult'],
  } as unknown as SDKMessage;
}

// Frames shaped as the installed SDK types them (`SDKTaskStartedMessage` etc.): no workflow payload
const taskStarted = {
  type: 'system',
  subtype: 'task_started',
  task_id: TASK_ID,
  tool_use_id: TOOL_USE_ID,
  description: 'Count lines in math.js and README.md with two parallel agents',
  task_type: 'local_workflow',
  workflow_name: 'count-lines',
} as unknown as SDKMessage;

const taskProgress = (totalTokens: number, toolUses: number): SDKMessage =>
  ({
    type: 'system',
    subtype: 'task_progress',
    task_id: TASK_ID,
    tool_use_id: TOOL_USE_ID,
    description: 'Count lines in math.js and README.md with two parallel agents',
    usage: { total_tokens: totalTokens, tool_uses: toolUses, duration_ms: 3000 },
    summary: 'Count lines in math.js and README.md with two parallel agents',
  }) as unknown as SDKMessage;

const taskNotification = {
  type: 'system',
  subtype: 'task_notification',
  task_id: TASK_ID,
  tool_use_id: TOOL_USE_ID,
  status: 'completed',
  output_file: '/tmp/wmujekgsh.output',
  summary:
    'Dynamic workflow "Count lines in math.js and README.md with two parallel agents" completed',
} as unknown as SDKMessage;

describe('ClaudeWorkflowTracker with a real Claude Code workflow run', () => {
  it('restores a completed run from workflows/<runId>.json with both agents, phases, times and drill-down', async () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-claude-wf-real-'));
    try {
      const fixture = installFixture(root);
      const restored = restoreClaudeWorkflowSpawnsWithMeta({
        sessionId: SESSION_ID,
        cwd: CWD,
        mainMessages: sdkSessionMessages(fixture),
        environment: { CLAUDE_CONFIG_DIR: fixture.configDir },
      });
      assert.equal(restored.spawns.length, 1);
      const workflow = restored.spawns[0]?.workflow;
      assert.ok(workflow);
      assert.equal(restored.spawns[0]?.status, 'completed');
      assert.equal(workflow.runId, RUN_ID);
      assert.equal(workflow.workflowName, 'count-lines');
      assert.deepEqual(workflow.tabs, ['ledger', 'timeline', 'script']);
      assert.deepEqual(
        workflow.agents.map((agent) => [agent.agentId, agent.label, agent.phaseIndex, agent.state]),
        [
          [AGENT_MATH, 'count:math.js', 1, 'completed'],
          [AGENT_README, 'count:README.md', 1, 'completed'],
        ],
      );
      assert.deepEqual(workflow.phases, [{ index: 1, title: 'Count', kind: null }]);
      assert.deepEqual(restored.spawns[0]?.stretches, [
        { state: 'ended', startedAt: 1797265550759, endedAt: 1797265550759 + 5888 },
      ]);
      assert.equal(workflow.totalTokens, 35102);
      assert.equal(workflow.totalToolCalls, 4);
      const math = workflow.agents[0]!;
      assert.equal(math.startedAt, 1797265550777);
      assert.equal(math.endedAt, 1797265550777 + 4537);
      assert.equal(math.tokens, 17565);
      assert.equal(math.canDrillDown, true);
      assert.deepEqual(restored.meta, [
        {
          spawnId: TOOL_USE_ID,
          transcriptDir: fixture.transcriptDir,
          scriptPath: join(
            fixture.projectDir,
            SESSION_ID,
            'workflows',
            'scripts',
            `count-lines-${RUN_ID}.js`,
          ),
        },
      ]);

      const tracker = new ClaudeWorkflowTracker(restored.spawns, restored.meta);
      const entries = await Effect.runPromise(
        tracker.readAgentTranscript(TOOL_USE_ID, AGENT_README),
      );
      assert.ok(
        entries.some((entry) => entry._tag === 'toolCall' && entry.name === 'Bash'),
        "drill-down shows the agent's Bash call",
      );
      const traversal = await Effect.runPromise(
        Effect.result(tracker.readAgentTranscript(TOOL_USE_ID, `../${AGENT_README}`)),
      );
      assert.ok(Result.isFailure(traversal));
      assert.equal(traversal.failure.reason, 'InvalidWorkflowAgentId');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores an interrupted run (no final record) from the journal: one row per agent, not per line', () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-claude-wf-real-'));
    try {
      const fixture = installFixture(root);
      rmSync(fixture.finalRecordPath);
      // math.js settled; README.md had only started when the session went away
      writeFileSync(
        join(fixture.transcriptDir, 'journal.jsonl'),
        `${fixture.journalLines.filter((line) => !line.includes(`"result"`) || line.includes(AGENT_MATH)).join('\n')}\n`,
      );
      const restored = restoreClaudeWorkflowSpawnsWithMeta({
        sessionId: SESSION_ID,
        cwd: CWD,
        mainMessages: sdkSessionMessages(fixture),
        environment: { CLAUDE_CONFIG_DIR: fixture.configDir },
      });
      const workflow = restored.spawns[0]?.workflow;
      assert.ok(workflow);
      assert.equal(restored.spawns[0]?.status, 'stopped');
      assert.equal(restored.spawns[0]?.stretches.at(-1)?.state, 'endUnknown');
      assert.deepEqual(workflow.tabs, ['ledger', 'timeline', 'script']);
      assert.deepEqual(workflow.phases, [{ index: 1, title: 'Count', kind: null }]);
      assert.deepEqual(
        workflow.agents.map((agent) => [
          agent.agentId,
          agent.label,
          agent.state,
          agent.canDrillDown,
        ]),
        [
          [AGENT_MATH, 'count:math.js', 'completed', true],
          [AGENT_README, 'count:README.md', 'failed', true],
        ],
      );
      assert.equal(workflow.agents[0]?.model, 'claude-opus-5-5');
      assert.match(workflow.agents[0]?.resultPreview ?? '', /"lines":7/);
      assert.ok(workflow.agents[0]?.startedAt !== null);
      assert.match(workflow.agents[1]?.error ?? '', /before this agent reported a result/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('tracks a live run from typed SDK frames via the journal, then settles from the final record', async () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-claude-wf-real-'));
    try {
      const fixture = installFixture(root);
      const fullJournal = `${fixture.journalLines.join('\n')}\n`;
      const finalRecord = readFileSync(fixture.finalRecordPath, 'utf8');
      rmSync(fixture.finalRecordPath); // written only as the run settles
      const startedOnly = fixture.journalLines.filter((line) => !line.includes('"result"'));
      writeFileSync(join(fixture.transcriptDir, 'journal.jsonl'), `${startedOnly.join('\n')}\n`);

      const tracker = new ClaudeWorkflowTracker();
      assert.equal(tracker.onFrame(taskStarted, 1797265550760)?._tag, 'SpawnUpserted');
      const linked = tracker.onFrame(toolResultFrame(fixture), 1797265550763);
      assert.equal(linked?._tag, 'WorkflowUpdated');
      assert.equal(linked?.workflow.runId, RUN_ID);

      const running = tracker.onFrame(taskProgress(9000, 1), 1797265553000);
      assert.equal(running?._tag, 'WorkflowUpdated');
      assert.deepEqual(
        running?.workflow.agents.map((agent) => [agent.agentId, agent.label, agent.state]),
        [
          [AGENT_MATH, 'count:math.js', 'running'],
          [AGENT_README, 'count:README.md', 'running'],
        ],
      );
      assert.ok(running?.workflow.agents.every((agent) => agent.startedAt !== null));
      assert.ok(running?.workflow.agents.every((agent) => agent.canDrillDown));
      assert.equal(running?.workflow.totalTokens, 9000);

      // An unchanged journal with unchanged totals is not a state change
      assert.equal(tracker.onFrame(taskProgress(9000, 1), 1797265553100), null);

      writeFileSync(join(fixture.transcriptDir, 'journal.jsonl'), fullJournal);
      const done = tracker.onFrame(taskProgress(35102, 4), 1797265556600);
      assert.deepEqual(
        done?._tag === 'WorkflowUpdated' && done.workflow.agents.map((agent) => agent.state),
        ['completed', 'completed'],
      );

      // The live mid-run drill-down resolves the same transcript file
      const entries = await Effect.runPromise(tracker.readAgentTranscript(TOOL_USE_ID, AGENT_MATH));
      assert.ok(entries.length > 0);

      writeFileSync(fixture.finalRecordPath, finalRecord);
      const settled = tracker.onFrame(taskNotification, 1797265556658);
      assert.equal(settled?._tag, 'WorkflowUpdated');
      if (settled?._tag !== 'WorkflowUpdated') return;
      const { workflow } = settled;
      assert.equal(settled.status, 'completed');
      assert.deepEqual(settled.stretches, [
        { state: 'ended', startedAt: 1797265550759, endedAt: 1797265550759 + 5888 },
      ]);
      assert.deepEqual(workflow.phases, [{ index: 1, title: 'Count', kind: null }]);
      assert.deepEqual(
        workflow.agents.map((agent) => [
          agent.agentId,
          agent.state,
          agent.startedAt,
          agent.durationMs,
        ]),
        [
          [AGENT_MATH, 'completed', 1797265550777, 4537],
          [AGENT_README, 'completed', 1797265550777, 4172],
        ],
      );
      assert.ok(workflow.agents.every((agent) => agent.canDrillDown));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("merges workflow_progress event arrays (the final record's event shape) by index", () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-claude-wf-real-'));
    try {
      const fixture = installFixture(root);
      const events = (
        JSON.parse(readFileSync(fixture.finalRecordPath, 'utf8')) as {
          workflowProgress: Record<string, unknown>[];
        }
      ).workflowProgress;
      const tracker = new ClaudeWorkflowTracker();
      tracker.onFrame(taskStarted, 1000);
      tracker.onFrame(toolResultFrame(fixture), 1001);
      const progress = (workflow_progress: unknown): SDKMessage =>
        ({
          type: 'system',
          subtype: 'task_progress',
          task_id: TASK_ID,
          tool_use_id: TOOL_USE_ID,
          workflow_progress,
        }) as unknown as SDKMessage;

      const first = tracker.onFrame(
        progress([events[0], { ...events[1], state: 'running', durationMs: undefined }]),
        1002,
      );
      assert.equal(first?._tag, 'WorkflowUpdated');
      assert.deepEqual(
        first?._tag === 'WorkflowUpdated' &&
          first.workflow.agents.map((agent) => [agent.index, agent.agentId, agent.state]),
        [[1, AGENT_MATH, 'running']],
      );
      // A later delta naming only agent 2 keeps agent 1
      const second = tracker.onFrame(progress([events[2]]), 1003);
      assert.deepEqual(
        second?._tag === 'WorkflowUpdated' &&
          second.workflow.agents.map((agent) => [agent.index, agent.agentId, agent.state]),
        [
          [1, AGENT_MATH, 'running'],
          [2, AGENT_README, 'completed'],
        ],
      );
      assert.equal(second?._tag === 'WorkflowUpdated' && second.workflow.phases[0]?.title, 'Count');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a traversing transcriptDir from the tool result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-claude-wf-real-'));
    try {
      const fixture = installFixture(root);
      const tracker = new ClaudeWorkflowTracker();
      tracker.onFrame(taskStarted, 1000);
      const frame = toolResultFrame(fixture) as unknown as Record<string, Record<string, unknown>>;
      tracker.onFrame(
        {
          ...frame,
          // Resolves to the real run directory, but only through `..`
          tool_use_result: {
            ...frame['tool_use_result'],
            transcriptDir: `${fixture.transcriptDir}/../${RUN_ID}`,
          },
        } as unknown as SDKMessage,
        1001,
      );
      const progressed = tracker.onFrame(taskProgress(1, 1), 1002);
      assert.deepEqual(progressed?._tag === 'WorkflowUpdated' && progressed.workflow.agents, []);
      const drill = await Effect.runPromise(
        Effect.result(tracker.readAgentTranscript(TOOL_USE_ID, AGENT_MATH)),
      );
      assert.ok(Result.isFailure(drill));
      assert.equal(drill.failure.reason, 'WorkflowTranscriptUnavailable');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('a live workflow without a final record', () => {
  const settle = (frames: ReadonlyArray<readonly [number, Readonly<Record<string, unknown>>]>) => {
    const tracker = new ClaudeWorkflowTracker();
    const task = { type: 'system', task_id: 'wf-task', tool_use_id: 'wf-call' };
    let stretches: unknown;
    for (const [at, value] of [
      [1_000, { subtype: 'task_started', task_type: 'local_workflow', description: 'Audit' }],
      ...frames,
    ] as const) {
      const event = tracker.onFrame({ ...task, ...value } as unknown as SDKMessage, at);
      if (event?._tag === 'WorkflowUpdated') stretches = event.stretches;
    }
    return stretches;
  };
  const notice = { subtype: 'task_notification', status: 'completed', summary: 'Done' };

  it("ends at Claude's recorded end or duration, not when the notice arrives", () => {
    const recorded = { subtype: 'task_updated', patch: { end_time: 51_000 } };
    assert.deepEqual(
      settle([
        [3_600_000, recorded],
        [3_600_000, notice],
      ]),
      [{ state: 'ended', startedAt: 1_000, endedAt: 51_000 }],
    );
    assert.deepEqual(settle([[3_600_000, { ...notice, usage: { duration_ms: 60_000 } }]]), [
      { state: 'ended', startedAt: 1_000, endedAt: 61_000 },
    ]);
  });
});
