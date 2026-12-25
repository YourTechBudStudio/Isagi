import type {
  AgentHarness,
  HarnessCapabilitiesWire,
  HarnessQuotaSnapshot,
  LiveSdkEntryWire,
  LiveSdkEventWire,
  LiveSdkSnapshotWire,
  SpawnRecordWire,
  SwarmMemberWire,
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
  | 'fault'
  | 'conditionalForm'
  | 'piConfirm'
  | 'piSelect'
  | 'piInput'
  | 'piEditor'
  | 'piWorkflow'
  | 'swarm'
  | 'swarmLarge';

type ComposerOption = HarnessCapabilitiesWire['optionGroups'][number]['options'][number];

const option = (
  id: string,
  label: string,
  tone: ComposerOption['tone'],
  extra: Partial<ComposerOption> = {},
): ComposerOption => ({
  id,
  label,
  description: `${label} mode`,
  tone,
  applies: 'now',
  isHarnessDefault: false,
  available: true,
  disabledReason: null,
  ...extra,
});

/** What each harness's driver declares: an approval-mode picker, OpenCode's agents, Pi nothing. */
const optionGroups = (harness: AgentHarness): HarnessCapabilitiesWire['optionGroups'] => {
  switch (harness) {
    case 'pi':
      return [];
    case 'opencode':
      return [
        {
          key: 'agent',
          widget: 'picker',
          label: 'Agent',
          applies: 'next-turn',
          rememberLastUsed: false,
          options: [
            option('build', 'build', 'neutral', {
              description: 'The default agent. Executes tools based on configured permissions.',
              applies: 'next-turn',
              isHarnessDefault: true,
            }),
            option('plan', 'plan', 'neutral', {
              description: 'Plan mode. Disallows all edit tools.',
              applies: 'next-turn',
            }),
            option('docs-writer', 'docs-writer', 'neutral', {
              description: 'Writes and edits project documentation.',
              applies: 'next-turn',
            }),
          ],
        },
      ];
    case 'codex':
      return [
        {
          key: 'approvalMode',
          widget: 'picker',
          label: 'Approval Mode',
          applies: 'next-turn',
          rememberLastUsed: true,
          options: [
            option('ask', 'Ask', 'safe', {
              applies: 'next-turn',
              isHarnessDefault: true,
            }),
            option('auto', 'Auto', 'caution', { applies: 'next-turn' }),
            option('bypass', 'Full access', 'danger', { applies: 'next-turn' }),
          ],
        },
      ];
    case 'claude':
    case 'antigravity':
      return [
        {
          key: 'approvalMode',
          widget: 'picker',
          label: 'Approval Mode',
          applies: 'now',
          rememberLastUsed: true,
          options: [
            option('ask', 'Ask', 'safe', { isHarnessDefault: true }),
            option('auto-edit', 'Auto-edit', 'caution'),
            option('auto', 'Auto', 'caution'),
            option('bypass', 'Bypass', 'danger', {
              applies: harness === 'antigravity' ? 'relaunch' : 'now',
            }),
          ],
        },
      ];
  }
};

const protocolLabels: Record<AgentHarness, string> = {
  claude: 'Claude Agent SDK',
  codex: 'Codex app-server',
  antigravity: 'agy ACP',
  opencode: 'OpenCode server',
  pi: 'Pi RPC',
};

/** The starting options a driver reports, keyed by its groups. */
const startingOptions = (harness: AgentHarness): Record<string, string> =>
  harness === 'pi' ? {} : harness === 'opencode' ? { agent: 'build' } : { approvalMode: 'ask' };

export function capabilitiesFor(harness: AgentHarness): HarnessCapabilitiesWire {
  return {
    harness,
    protocolLabel: protocolLabels[harness],
    models: [
      {
        id: 'model-a',
        displayName: 'Model A',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsImages: true,
      },
    ],
    optionGroups: optionGroups(harness),
    plan: {
      supported: harness !== 'opencode' && harness !== 'pi',
      applies: 'next-turn',
    },
    supportsSteer: harness !== 'antigravity',
    supportsInterrupt: true,
    supportsImages: true,
    supportsResume: true,
    compact: {
      supported: true,
      supportsInstructions: harness === 'claude' || harness === 'pi',
    },
    ...(harness === 'antigravity' ? { rewind: { conversation: true, files: false } } : {}),
    skills: [
      { name: 'review', description: 'Review the current diff' },
      // agy reports its own `/swarm` as a skill, so the slash menu offers it as a chip.
      ...(harness === 'antigravity'
        ? [{ name: 'swarm', description: 'Several agents working on one task' }]
        : []),
    ],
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
      options: startingOptions(harness),
      effectiveOptions: startingOptions(harness),
      pendingOptions: {},
      plan: false,
      pendingPlan: null,
    },
    context: {
      usedTokens: 42_000,
      estimated: false,
      maxTokens: 200_000,
      percentage: 21,
      groups: null,
      autoCompactAtTokens: 160_000,
      mayCompactSooner: false,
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
  stretches: [{ state: 'running', startedAt: T0 }],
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
  stretches: [{ state: 'running', startedAt: T0 }],
  canReply: false,
  canStop: true,
  outputTail: 'vite v7 ready in 312 ms\n➜ Local: http://127.0.0.1:5173/\n',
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
  // Pi's optional `pi-subagents` reports runs without a script, and can stop them.
  const noScript = harness === 'pi';
  return {
    id: 'wf-1',
    kind: 'workflow',
    title: 'Handoff verification',
    subtitle: null,
    status: 'running',
    parentToolUseId: null,
    stretches: [{ state: 'running', startedAt: T0 }],
    canReply: false,
    canStop: noScript,
    workflow: {
      runId: 'run-1',
      taskId: null,
      workflowName: 'Handoff verification',
      tabs: scriptOnly
        ? ['script']
        : noScript
          ? ['ledger', 'timeline']
          : ['ledger', 'timeline', 'script'],
      script: noScript
        ? null
        : scriptOnly
          ? 'from antigravity.workflow import agent\nadr = agent("Inspect ADR 0007")'
          : 'const adr = await agent("Inspect ADR 0007");\nawait parallel([agent("Driver"), agent("Config")]);',
      scriptLanguage: noScript ? 'text' : scriptOnly ? 'python' : 'javascript',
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
      totalTokens: null,
      totalToolCalls: null,
      summary: null,
    },
  };
}

export const WORKFLOW_AGENT_TRANSCRIPT: readonly LiveSdkEntryWire[] = [
  reply('Driver handoff: rebinding keeps the same worker pid.', 'agent-1'),
];

type PendingInteraction = Extract<
  LiveSdkEventWire,
  { _tag: 'InteractionRequested' }
>['interaction'];
type QuestionItem = Extract<PendingInteraction, { kind: 'question' }>['questions'][number];

const interactionEvent = (interaction: PendingInteraction): LiveSdkEventWire => ({
  _tag: 'InteractionRequested',
  interaction,
});

/** A Pi `select` / `input` / `editor` dialog: one question, titled by the dialog. */
const piDialog = (
  requestId: string,
  title: string,
  overrides: Partial<QuestionItem>,
): LiveSdkEventWire =>
  interactionEvent({
    kind: 'question',
    requestId,
    title,
    requestedAt: T0,
    questions: [
      {
        id: 'value',
        tabLabel: title,
        question: title,
        multiSelect: false,
        allowCustomAnswer: false,
        isSecret: false,
        options: [],
        ...overrides,
      },
    ],
  });

/**
 * An OpenCode form with a conditional field: `steps` shows only for a bug, `notes` is optional.
 * Shaped like `opencode-v2-form-validation.json` after the driver's mapping.
 */
function openCodeForm(): PendingInteraction {
  return {
    kind: 'question',
    requestId: 'oc-form-1',
    title: 'File an issue',
    requestedAt: T0,
    questions: [
      {
        id: 'kind',
        tabLabel: 'Kind',
        question: 'What kind of issue?',
        multiSelect: false,
        allowCustomAnswer: false,
        isSecret: false,
        options: [
          { id: 'bug', label: 'Bug', description: null, recommended: false },
          {
            id: 'feature',
            label: 'Feature',
            description: null,
            recommended: false,
          },
        ],
      },
      {
        id: 'steps',
        tabLabel: 'Steps',
        question: 'How do we reproduce it?',
        multiSelect: false,
        allowCustomAnswer: false,
        isSecret: false,
        options: [],
        visibleWhen: [{ questionId: 'kind', op: 'eq', value: 'bug' }],
      },
      {
        id: 'notes',
        tabLabel: 'Notes',
        question: 'Anything else?',
        multiSelect: false,
        allowCustomAnswer: false,
        isSecret: false,
        options: [],
        allowEmpty: true,
        placeholder: 'Optional',
      },
    ],
  };
}

const swarmMember = (
  name: string,
  state: SwarmMemberWire['state'],
  overrides: Partial<SwarmMemberWire> = {},
): SwarmMemberWire => ({
  name,
  conversationId: `conv-${name}`,
  role: 'agent',
  job: null,
  model: 'model-a',
  state,
  startedAt: T0,
  briefSeq: null,
  workingSince: state === 'working' ? T0 + 30_000 : null,
  ...overrides,
});

/**
 * A live swarm in a chat that has settled: the call that started it, a later one, three agents and
 * a monitor, enough board to scroll, and one agent with a log.
 */
function swarmEvents(large: boolean): readonly LiveSdkEventWire[] {
  const entry = (value: LiveSdkEntryWire): LiveSdkEventWire => ({
    _tag: 'Entry',
    entry: value,
  });
  const members = large
    ? Array.from({ length: 12 }, (_, at) =>
        swarmMember(`agent-${at + 1}`, at < 3 ? 'working' : 'waiting'),
      )
    : [
        swarmMember('parser', 'working', {
          job: 'Write the OFX parser',
          briefSeq: 1,
        }),
        swarmMember('api', 'waiting', {
          job: 'Add the import endpoint',
          briefSeq: 2,
        }),
        swarmMember('verifier', 'waiting'),
      ];
  return [
    entry(prompt('/swarm Import OFX files', 'p-swarm')),
    entry(
      call('swarm-1', 'Set swarm title: OFX import', {
        name: 'swarm',
        category: 'cmd',
      }),
    ),
    entry(result('swarm-1')),
    entry(call('swarm-2', 'Add @api', { name: 'swarm', category: 'cmd' })),
    entry(result('swarm-2')),
    entry(reply('The agents are on it.')),
    entry({ _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' }),
    { _tag: 'Settled' },
    {
      _tag: 'SwarmUpdated',
      swarm: {
        title: 'OFX import',
        anchorToolUseId: 'swarm-1',
        status: 'live',
        working: true,
        span: { state: 'running', startedAt: T0 },
        members: [...members, swarmMember('monitor', 'waiting', { role: 'monitor' })],
      },
    },
    {
      _tag: 'SwarmMessages',
      messages: [
        {
          seq: 1,
          author: 'coordinator',
          text: '@parser Write an OFX parser.',
          at: T0,
        },
        {
          seq: 2,
          author: 'coordinator',
          text: '@api Add POST /imports/ofx.',
          at: T0 + 1_000,
        },
        ...Array.from({ length: 24 }, (_, at) => ({
          seq: at + 3,
          author: at % 2 === 0 ? 'parser' : 'api',
          text: `Update ${at + 1}: \`parseOfx\` handles case ${at + 1}.`,
          at: T0 + 2_000 + at * 1_000,
        })),
      ],
    },
    ...(large
      ? []
      : [
          entry(
            call('conv-parser:1:0', 'Read src/import/types.ts', {
              parentToolUseId: 'conv-parser',
            }),
          ),
          entry(result('conv-parser:1:0', 'conv-parser')),
          entry(reply('OFX 1.x is SGML, so both versions go into one tree.', 'conv-parser')),
        ]),
  ];
}

/** What a scenario pushes on top of the base snapshot. */
export function scenarioEvents(
  name: ScenarioName,
  harness: AgentHarness,
): readonly LiveSdkEventWire[] {
  switch (name) {
    case 'swarm':
      return swarmEvents(false);
    case 'swarmLarge':
      return swarmEvents(true);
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
              {
                id: 'allow_once',
                label: 'Allow once',
                kind: 'allow_once',
                shortcutDigit: 1,
              },
              {
                id: 'allow_always',
                label: 'Always allow',
                kind: 'allow_always',
                shortcutDigit: 2,
              },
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
                  {
                    id: 'web',
                    label: 'Web',
                    description: 'apps/web only',
                    recommended: false,
                  },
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
                  {
                    id: 'lint',
                    label: 'Lint',
                    description: null,
                    recommended: false,
                  },
                  {
                    id: 'unit',
                    label: 'Unit',
                    description: null,
                    recommended: false,
                  },
                  {
                    id: 'e2e',
                    label: 'E2E',
                    description: null,
                    recommended: false,
                  },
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
    case 'conditionalForm':
      return [interactionEvent(openCodeForm())];
    case 'piConfirm':
      return [
        interactionEvent({
          kind: 'approval',
          requestId: 'pi-confirm-1',
          toolName: 'confirm',
          title: 'Delete the generated fixtures?',
          command: null,
          cwd: null,
          detail: 'This removes 3 files under test/fixtures.',
          options: [
            { id: 'yes', label: 'Yes', kind: 'allow_once', shortcutDigit: 1 },
            { id: 'no', label: 'No', kind: 'deny', shortcutDigit: 2 },
          ],
          requestedAt: T0,
        }),
      ];
    case 'piSelect':
      return [
        piDialog('pi-select-1', 'Pick a model', {
          options: [
            {
              id: 'sonnet',
              label: 'sonnet',
              description: null,
              recommended: false,
            },
            {
              id: 'opus',
              label: 'opus',
              description: null,
              recommended: false,
            },
            {
              id: 'haiku',
              label: 'haiku',
              description: null,
              recommended: false,
            },
          ],
        }),
      ];
    case 'piInput':
      return [
        piDialog('pi-input-1', 'Name the session', {
          allowEmpty: true,
          placeholder: 'untitled',
        }),
      ];
    case 'piEditor':
      return [
        piDialog('pi-editor-1', 'Edit the commit message', {
          multiline: true,
          allowEmpty: true,
          defaultValue: 'fix: settle held turns\n\nBody line.',
        }),
      ];
    case 'spawns':
    case 'agyWorkflow':
    case 'piWorkflow': {
      const spawns =
        name === 'agyWorkflow' || name === 'piWorkflow'
          ? [workflowSpawn(harness)]
          : [subagent, shell, workflowSpawn(harness)];
      return [
        {
          _tag: 'Entry',
          entry: prompt('Verify the handoff in parallel.', 'p-2'),
        },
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
      return [
        {
          _tag: 'SessionFaulted',
          code: 'sdk_process_exited',
          diagnostic: 'exit 1',
        },
      ];
  }
}

export function quotaSnapshots(): readonly HarnessQuotaSnapshot[] {
  const bucket = (id: string, label: string, usedPercent: number) => ({
    id,
    label,
    window: '5h' as const,
    windowMinutes: 300,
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
      groups: [
        {
          id: 'all',
          label: 'All models',
          buckets: [bucket('session', 'Session', 64)],
        },
      ],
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
        {
          id: 'gemini',
          label: 'Gemini Models',
          buckets: [bucket('g', 'Gemini', 20)],
        },
        {
          id: 'other',
          label: 'Claude & GPT Models',
          buckets: [bucket('c', 'Claude & GPT', 91)],
        },
      ],
      fetchedAt: at,
      lastAttemptAt: at,
      consecutiveFailures: 0,
      diagnostic: null,
    },
  ];
}
