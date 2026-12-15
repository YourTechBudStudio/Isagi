import type {
  AgentHarness,
  HarnessCapabilitiesWire,
  HarnessQuotaSnapshot,
  LiveSdkEntryWire,
  LiveSdkEventWire,
  LiveSdkSnapshotWire,
  SpawnRecordWire,
} from '@isagi/shared/contracts';

/**
 * The scripted sessions the Chat UI harness plays. Each scenario is what the runtime would push:
 * observations in wire shape, applied in order. They are small on purpose; each one exists for a
 * browser behavior a spec checks.
 */

/** A minute before the page loaded, so running durations read as seconds, not hours. */
export const T0 = Date.now() - 60_000;

export type ScenarioName =
  | 'approval'
  | 'questions'
  | 'plan'
  | 'spawns'
  | 'agyWorkflow'
  | 'busy'
  | 'fault';

const approvalModes = (harness: AgentHarness): HarnessCapabilitiesWire['approvalModes'] => {
  const mode = (
    id: 'ask' | 'auto-edit' | 'auto' | 'bypass',
    label: string,
    tone: 'safe' | 'caution' | 'danger',
  ) => ({
    id,
    label,
    description: `${label} mode`,
    tone,
    applies: 'now' as const,
    isHarnessDefault: id === 'ask',
    available: true,
    disabledReason: null,
  });
  return harness === 'codex'
    ? [
        mode('ask', 'Ask', 'safe'),
        mode('auto', 'Auto', 'caution'),
        mode('bypass', 'Full access', 'danger'),
      ]
    : [
        mode('ask', 'Ask', 'safe'),
        mode('auto-edit', 'Auto-edit', 'caution'),
        mode('auto', 'Auto', 'caution'),
        mode('bypass', 'Bypass', 'danger'),
      ];
};

export function capabilitiesFor(harness: AgentHarness): HarnessCapabilitiesWire {
  return {
    harness,
    protocolLabel:
      harness === 'claude'
        ? 'Claude Agent SDK'
        : harness === 'codex'
          ? 'Codex app-server'
          : 'agy ACP',
    models: [
      {
        id: 'model-a',
        displayName: 'Model A',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsImages: true,
      },
    ],
    approvalModes: approvalModes(harness),
    plan: { supported: true, applies: 'next-turn' },
    supportsSteer: harness !== 'antigravity',
    supportsInterrupt: true,
    supportsImages: true,
    supportsResume: true,
    skills: [{ name: 'review', description: 'Review the current diff' }],
    updatedAt: '2026-12-13T09:00:00.000Z',
  };
}

const prompt = (text: string, id: string): LiveSdkEntryWire => ({
  _tag: 'prompt',
  parentToolUseId: null,
  text,
  isMeta: false,
  id,
  createdAt: T0,
});
const reply = (text: string, parentToolUseId: string | null = null): LiveSdkEntryWire => ({
  _tag: 'text',
  parentToolUseId,
  text,
  createdAt: T0 + 2_000,
});
const call = (
  toolUseId: string,
  summary: string,
  extra: Partial<Extract<LiveSdkEntryWire, { _tag: 'toolCall' }>> = {},
): LiveSdkEntryWire => ({
  _tag: 'toolCall',
  parentToolUseId: null,
  toolUseId,
  name: 'Read',
  input: '{}',
  truncated: false,
  category: 'explore',
  summary,
  startedAt: T0 + 500,
  ...extra,
});
const result = (toolUseId: string, parentToolUseId: string | null = null): LiveSdkEntryWire => ({
  _tag: 'toolResult',
  parentToolUseId,
  toolUseId,
  content: 'ok',
  truncated: false,
  isError: false,
  finishedAt: T0 + 900,
});

export function baseSnapshot(harness: AgentHarness): LiveSdkSnapshotWire {
  return {
    _tag: 'Snapshot',
    sessionId: 'native-1',
    busy: false,
    backgroundTasks: 0,
    history: [
      prompt('Audit how controller handoff works.', 'p-1'),
      call('read-1', 'Read controllers/registry.ts'),
      result('read-1'),
      reply('The registry keeps one live SDK session per agent; a swap rebinds the controller.'),
      { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' },
    ],
    capabilities: capabilitiesFor(harness),
    settings: {
      model: 'model-a',
      effort: 'medium',
      approvalMode: 'ask',
      effectiveApprovalMode: 'ask',
      pendingApprovalMode: null,
      plan: false,
      pendingPlan: null,
    },
    context: {
      usedTokens: 42_000,
      maxTokens: 200_000,
      percentage: 21,
      autoCompactAtPercent: 80,
      inputTokens: 30_000,
      cachedTokens: 10_000,
      outputTokens: 2_000,
    },
    spawns: [],
    activeInteraction: null,
    lastOutcome: 'success',
    lastError: null,
    usageLimitResetsAt: null,
    sessionCostUsd: 0.42,
    cacheHitRate: 0.6,
    thinkingStartedAt: null,
    approvedPlan: null,
    markers: [],
  };
}

/** Long enough that the reader scrolls: the scroll-spy and `j`/`k` need distance. */
export const PLAN_MARKDOWN = [
  '# Swap controllers without restarting',
  '',
  'Switching a pane between Chat UI and Fluidcast restarts the agent today. When the driver does not change, rebind in place.',
  '',
  ...['Context', 'Worker', 'Switch', 'Admission', 'Tests'].flatMap((title, index) => [
    `## ${title}`,
    '',
    ...Array.from(
      { length: 6 },
      (_, step) =>
        `${step + 1}. Step ${step + 1} of ${title.toLowerCase()} touches \`apps/runtime/src/${title.toLowerCase()}.ts\`.`,
    ),
    '',
    ...Array.from(
      { length: 8 },
      () =>
        `${title} detail: the live session keeps running while the controller changes, so nothing restarts. Section ${index + 1}.`,
    ),
    '',
  ]),
].join('\n');

const subagent: SpawnRecordWire = {
  id: 'task-1',
  kind: 'subagent',
  title: 'Audit driver handoff',
  subtitle: 'Reading the registry',
  status: 'running',
  parentToolUseId: null,
  startedAt: T0,
  endedAt: null,
  canReply: true,
  canStop: true,
  entries: [],
};
const shell: SpawnRecordWire = {
  id: 'shell-1',
  kind: 'shell',
  title: 'pnpm dev',
  subtitle: 'pnpm dev',
  status: 'running',
  parentToolUseId: null,
  startedAt: T0,
  endedAt: null,
  canReply: false,
  canStop: true,
  outputTail: 'vite v7 ready in 312 ms\n➜ Local: http://127.0.0.1:5173/\n',
};
const artifact: SpawnRecordWire = {
  id: 'artifact:docs/HANDOFF.md',
  kind: 'artifact',
  title: 'HANDOFF.md',
  subtitle: 'docs/HANDOFF.md',
  status: 'completed',
  parentToolUseId: null,
  startedAt: T0,
  endedAt: T0,
  canReply: false,
  canStop: false,
  artifactPath: 'docs/HANDOFF.md',
  outputTail: '# Controller handoff\n\nKeep the SDK session alive across swaps.',
};

const workflowAgent = (
  index: number,
  label: string,
  phaseIndex: number,
  state: 'queued' | 'running' | 'completed' | 'failed',
  startedAt: number | null,
  endedAt: number | null,
) => ({
  index,
  agentId: `agent-${index}`,
  label,
  phaseIndex,
  phaseTitle: phaseIndex === 0 ? 'Context' : 'Parallel audit',
  model: 'sonnet',
  state,
  queuedAt: T0 + index * 100,
  startedAt,
  lastProgressAt: startedAt,
  endedAt,
  durationMs: startedAt !== null && endedAt !== null ? endedAt - startedAt : null,
  tokens: null,
  toolCalls: 3,
  promptPreview: null,
  resultPreview: null,
  error: null,
  canDrillDown: true,
});

export function workflowSpawn(harness: AgentHarness): SpawnRecordWire {
  const scriptOnly = harness === 'antigravity';
  return {
    id: 'wf-1',
    kind: 'workflow',
    title: 'Handoff verification',
    subtitle: null,
    status: 'running',
    parentToolUseId: null,
    startedAt: T0,
    endedAt: null,
    canReply: false,
    canStop: false,
    workflow: {
      runId: 'run-1',
      taskId: null,
      workflowName: 'Handoff verification',
      status: 'running',
      tabs: scriptOnly ? ['script'] : ['ledger', 'timeline', 'script'],
      script: scriptOnly
        ? 'from antigravity.workflow import agent\nadr = agent("Inspect ADR 0007")'
        : 'const adr = await agent("Inspect ADR 0007");\nawait parallel([agent("Driver"), agent("Config")]);',
      scriptLanguage: scriptOnly ? 'python' : 'javascript',
      phases: scriptOnly
        ? []
        : [
            { index: 0, title: 'Context', kind: null },
            { index: 1, title: 'Parallel audit', kind: 'parallel' },
          ],
      agents: scriptOnly
        ? []
        : [
            workflowAgent(0, 'Inspect ADR 0007', 0, 'completed', T0, T0 + 4_000),
            workflowAgent(1, 'Driver handoff', 1, 'running', T0 + 4_000, null),
            workflowAgent(2, 'Config persistence', 1, 'queued', null, null),
          ],
      startedAt: T0,
      endedAt: null,
      totalTokens: null,
      totalToolCalls: null,
      summary: null,
    },
  };
}

export const WORKFLOW_AGENT_TRANSCRIPT: readonly LiveSdkEntryWire[] = [
  reply('Driver handoff: rebinding keeps the same worker pid.', 'agent-1'),
];

/** What a scenario pushes on top of the base snapshot. */
export function scenarioEvents(
  name: ScenarioName,
  harness: AgentHarness,
): readonly LiveSdkEventWire[] {
  switch (name) {
    case 'approval':
      return [
        {
          _tag: 'InteractionRequested',
          interaction: {
            kind: 'approval',
            requestId: 'approval-1',
            toolName: 'Bash',
            title: 'Run a command',
            command: 'pnpm test --filter runtime',
            cwd: '/work/isagi',
            detail: null,
            options: [
              { id: 'allow_once', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
              { id: 'allow_always', label: 'Always allow', kind: 'allow_always', shortcutDigit: 2 },
              { id: 'deny', label: 'Deny', kind: 'deny', shortcutDigit: 3 },
            ],
            requestedAt: T0,
          },
        },
      ];
    case 'questions':
      return [
        {
          _tag: 'InteractionRequested',
          interaction: {
            kind: 'question',
            requestId: 'question-1',
            title: 'Scope',
            requestedAt: T0,
            questions: [
              {
                id: 'scope',
                tabLabel: 'Scope',
                question: 'Which scope should the audit cover?',
                multiSelect: false,
                allowCustomAnswer: true,
                isSecret: false,
                options: [
                  {
                    id: 'runtime',
                    label: 'Runtime',
                    description: 'apps/runtime only',
                    recommended: true,
                  },
                  { id: 'web', label: 'Web', description: 'apps/web only', recommended: false },
                ],
              },
              {
                id: 'checks',
                tabLabel: 'Checks',
                question: 'Which checks should run?',
                multiSelect: true,
                allowCustomAnswer: false,
                isSecret: false,
                options: [
                  { id: 'lint', label: 'Lint', description: null, recommended: false },
                  { id: 'unit', label: 'Unit', description: null, recommended: false },
                  { id: 'e2e', label: 'E2E', description: null, recommended: false },
                ],
              },
              {
                id: 'branch',
                tabLabel: 'Branch',
                question: 'Name the branch.',
                multiSelect: false,
                allowCustomAnswer: false,
                isSecret: false,
                options: [],
              },
              {
                id: 'token',
                tabLabel: 'Token',
                question: 'Paste the deploy token.',
                multiSelect: false,
                allowCustomAnswer: false,
                isSecret: true,
                options: [],
              },
            ],
          },
        },
      ];
    case 'plan':
      return [
        {
          _tag: 'InteractionRequested',
          interaction: {
            kind: 'plan',
            requestId: 'plan-1',
            plan: {
              title: 'Swap controllers without restarting',
              markdown: PLAN_MARKDOWN,
              version: 1,
            },
            buildModes: ['ask', 'auto-edit'],
            requestedAt: T0,
          },
        },
      ];
    case 'spawns':
    case 'agyWorkflow': {
      const spawns =
        name === 'agyWorkflow'
          ? [workflowSpawn(harness)]
          : [subagent, shell, artifact, workflowSpawn(harness)];
      return [
        { _tag: 'Entry', entry: prompt('Verify the handoff in parallel.', 'p-2') },
        ...spawns.flatMap((spawn): LiveSdkEventWire[] => [
          {
            _tag: 'Entry',
            entry: call(`call-${spawn.id}`, spawn.title, {
              name: 'Task',
              category: 'cmd',
              spawnId: spawn.id,
            }),
          },
          { _tag: 'SpawnUpserted', spawn },
        ]),
        // The sub-agent's own thread hangs from the call that spawned it.
        ...(name === 'spawns'
          ? [
              {
                _tag: 'Entry' as const,
                entry: reply('Sub-agent: the registry rebinds in place.', 'call-task-1'),
              },
            ]
          : []),
      ];
    }
    case 'busy':
      return [
        { _tag: 'Entry', entry: prompt('Keep going.', 'p-3') },
        { _tag: 'Entry', entry: call('read-2', 'Read controllers/gui/api.ts') },
      ];
    case 'fault':
      return [{ _tag: 'SessionFaulted', code: 'sdk_process_exited', diagnostic: 'exit 1' }];
  }
}

export function quotaSnapshots(): readonly HarnessQuotaSnapshot[] {
  const bucket = (id: string, label: string, usedPercent: number) => ({
    id,
    label,
    window: '5h' as const,
    usedPercent,
    resetsAt: new Date(T0 + 3_600_000).toISOString(),
  });
  const at = new Date(T0).toISOString();
  return [
    {
      harness: 'claude',
      status: 'ok',
      planLabel: 'Max',
      sourceLabel: 'get_usage',
      groups: [{ id: 'all', label: 'All models', buckets: [bucket('session', 'Session', 64)] }],
      fetchedAt: at,
      lastAttemptAt: at,
      consecutiveFailures: 0,
      diagnostic: null,
    },
    {
      harness: 'codex',
      status: 'error',
      planLabel: null,
      sourceLabel: 'account/rateLimits/read',
      groups: [],
      fetchedAt: at,
      lastAttemptAt: at,
      consecutiveFailures: 1,
      diagnostic: 'rate limit read failed',
    },
    {
      harness: 'antigravity',
      status: 'ok',
      planLabel: null,
      sourceLabel: 'agy usage --json',
      groups: [
        { id: 'gemini', label: 'Gemini Models', buckets: [bucket('g', 'Gemini', 20)] },
        { id: 'other', label: 'Claude & GPT Models', buckets: [bucket('c', 'Claude & GPT', 91)] },
      ],
      fetchedAt: at,
      lastAttemptAt: at,
      consecutiveFailures: 0,
      diagnostic: null,
    },
  ];
}
