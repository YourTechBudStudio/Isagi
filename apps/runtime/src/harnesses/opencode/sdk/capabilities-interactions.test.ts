import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import {
  buildAgentModelMap,
  buildAgentOptionGroup,
  buildOpenCodeDriverCapabilities,
  contextFromStepEnded,
  contextFromUsageEndpoint,
  filterSelectableAgents,
  mapOpenCodeModels,
  normalizeStoredAliasModel,
  pollOpenCodeCatalogWarmup,
} from './capabilities.js';
import type { OpenCodeAgentInfo, OpenCodeFormInfo, OpenCodeModelInfo } from './client.js';
import {
  coerceAndPruneFormAnswers,
  projectFormToInteraction,
  projectPermissionToInteraction,
} from './interactions.js';

const SAMPLE_AGENTS: readonly OpenCodeAgentInfo[] = [
  {
    id: 'build',
    name: 'Build',
    mode: 'primary',
    hidden: false,
    description: 'Default agent',
    model: null,
  },
  {
    id: 'general',
    name: 'General',
    mode: 'subagent',
    hidden: false,
    description: 'Subagent',
    model: null,
  },
  {
    id: 'compaction',
    name: 'Compaction',
    mode: 'primary',
    hidden: true,
    description: '',
    model: null,
  },
  {
    id: 'plan',
    name: 'Plan',
    mode: 'primary',
    hidden: false,
    description: 'Read-only planner',
    model: null,
  },
  {
    id: 'reviewer',
    name: 'reviewer',
    mode: 'primary',
    hidden: false,
    description: 'Reviews code without editing',
    model: { providerID: 'mock', id: 'm2', variant: 'high' },
  },
  {
    id: 'both',
    name: 'AllMode',
    mode: 'all',
    hidden: false,
    description: 'Primary and sub',
    model: null,
  },
];

const SAMPLE_MODELS: readonly OpenCodeModelInfo[] = [
  {
    id: 'm1',
    providerID: 'mock',
    name: 'Mock M1',
    enabled: true,
    limitContext: 100_000,
    limitOutput: 4_000,
    supportsImages: true,
    variants: ['low', 'medium', 'high'],
  },
  {
    id: 'm2',
    providerID: 'mock',
    name: 'Mock M2',
    enabled: true,
    limitContext: 200_000,
    limitOutput: 8_000,
    supportsImages: false,
    variants: [],
  },
  {
    id: 'disabled-m',
    providerID: 'mock',
    name: 'Disabled',
    enabled: false,
    limitContext: 50_000,
    limitOutput: 1_000,
    supportsImages: false,
    variants: [],
  },
];

test('agent option group filters to (primary | all) && !hidden with neutral tone, rememberLastUsed: false, and pinned model map', () => {
  const selectable = filterSelectableAgents(SAMPLE_AGENTS);
  assert.deepEqual(
    selectable.map((a) => a.id),
    ['build', 'plan', 'reviewer', 'both'],
  );

  const group = buildAgentOptionGroup(selectable);
  assert.equal(group.key, 'agent');
  assert.equal(group.label, 'Agent');
  assert.equal(group.rememberLastUsed, false);
  assert.equal(group.applies, 'now');
  assert.equal(group.options[0]?.isHarnessDefault, true);
  assert.equal(group.options[0]?.tone, 'neutral');
  assert.equal(group.options[2]?.description, 'Reviews code without editing');

  const modelMap = buildAgentModelMap(selectable);
  assert.deepEqual(modelMap.get('reviewer'), { providerID: 'mock', id: 'm2', variant: 'high' });
  assert.equal(modelMap.get('build'), undefined);

  const models = mapOpenCodeModels(SAMPLE_MODELS, [
    { id: 'mock', name: 'Mock Provider', enabled: true },
  ]);
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'mock/m1');
  assert.equal(models[0]?.description, 'Mock Provider');
  assert.equal(models[0]?.supportsImages, true);

  const caps = buildOpenCodeDriverCapabilities(models, group);
  assert.equal(caps.plan.supported, false);
  assert.deepEqual(caps.rewind, { conversation: true, files: true });
  assert.equal(caps.supportsSteer, true);
  assert.equal(caps.supportsImages, true);
});

test('pollOpenCodeCatalogWarmup retries when /api/model initially returns empty', async () => {
  let modelCalls = 0;
  let providerCalls = 0;
  const snap = await Effect.runPromise(
    pollOpenCodeCatalogWarmup(
      {
        getModels: () =>
          Effect.sync(() => {
            modelCalls += 1;
            return modelCalls < 3 ? [] : SAMPLE_MODELS;
          }),
        getProviders: () =>
          Effect.sync(() => {
            providerCalls += 1;
            return [{ id: 'mock', name: 'Mock', enabled: true }];
          }),
        getDefaultModel: () => Effect.succeed(SAMPLE_MODELS[0]!),
        getAgents: () => Effect.succeed(SAMPLE_AGENTS),
      },
      { delaysMs: [1, 1, 1] },
    ),
  );
  assert.equal(snap.warmedUp, true);
  assert.equal(modelCalls, 3);
  assert.equal(providerCalls, 2);
  assert.equal(snap.rawModels.length, 3);
});

test('pollOpenCodeCatalogWarmup also retries when /api/agent initially returns empty during cold boot', async () => {
  let modelCalls = 0;
  let agentCalls = 0;
  const snap = await Effect.runPromise(
    pollOpenCodeCatalogWarmup(
      {
        getModels: () =>
          Effect.sync(() => {
            modelCalls += 1;
            return modelCalls < 2 ? [] : SAMPLE_MODELS;
          }),
        getProviders: () => Effect.succeed([{ id: 'mock', name: 'Mock', enabled: true }]),
        getDefaultModel: () => Effect.succeed(SAMPLE_MODELS[0]!),
        getAgents: () =>
          Effect.sync(() => {
            agentCalls += 1;
            return agentCalls < 2 ? [] : SAMPLE_AGENTS;
          }),
      },
      { delaysMs: [1, 1, 1] },
    ),
  );
  assert.equal(snap.warmedUp, true);
  assert.equal(agentCalls, 2);
  assert.equal(snap.agents.length, SAMPLE_AGENTS.length);
});

test('normalizeStoredAliasModel strips @isagi-<n> and drops unrecognized variants like TUI thinking', () => {
  const models = mapOpenCodeModels(SAMPLE_MODELS, []);
  const validVariant = normalizeStoredAliasModel(
    { providerID: 'mock', id: 'm1@isagi-7', variant: 'high' },
    models,
  );
  assert.deepEqual(validVariant, {
    normalized: { providerID: 'mock', id: 'm1', variant: 'high' },
    wasAlias: true,
  });

  const unsupportedThinking = normalizeStoredAliasModel(
    { providerID: 'mock', id: 'm2@isagi-9', variant: 'thinking' },
    models,
  );
  assert.deepEqual(unsupportedThinking, {
    normalized: { providerID: 'mock', id: 'm2' },
    wasAlias: true,
  });

  const nonAlias = normalizeStoredAliasModel(
    { providerID: 'mock', id: 'm1', variant: 'low' },
    models,
  );
  assert.equal(nonAlias?.wasAlias, false);
});

test('context formulas compute input + cache.read, scaled groups, and compactionTrigger tokens', () => {
  const stepCtx = contextFromStepEnded({
    inputTokens: 1_000,
    cacheReadTokens: 200,
    outputTokens: 50,
    maxTokens: 100_000,
    autoCompactAtTokens: 80_000,
  });
  assert.equal(stepCtx.usedTokens, 1_200);
  assert.equal(stepCtx.percentage, 1.2);
  assert.equal(stepCtx.autoCompactAtTokens, 80_000);

  const endpoint = contextFromUsageEndpoint(
    {
      windowMeasured: 15_000,
      windowLimit: 100_000,
      estimatedTotal: 17_000,
      compacted: false,
      compactionTrigger: 80_000,
      promptSource: 'live',
      promptToolsTokens: 4_000,
      promptSystemTokens: 5_000,
      buckets: [
        { name: 'agents_global', tokens: 1_000 },
        { name: 'chat', tokens: 7_000 },
      ],
      lastOutput: 120,
      lastInput: 5_000,
      lastCacheRead: 10_000,
      sessionInput: 10_000,
      sessionCacheRead: 30_000,
    },
    50_000,
  );
  assert.equal(endpoint.context.usedTokens, 15_000);
  assert.equal(endpoint.context.percentage, 15);
  assert.equal(endpoint.autoCompactAtTokens, 80_000);
  assert.equal(endpoint.cacheHitRate, 0.75);
  assert.equal(
    endpoint.context.groups?.items.reduce((sum, g) => sum + g.tokens, 0),
    15_000,
  );

  // Straight after compaction: windowMeasured is 0 → scaled estimate (never 0!)
  const afterCompact = contextFromUsageEndpoint(
    {
      windowMeasured: 0,
      windowLimit: 100_000,
      estimatedTotal: 10_155,
      compacted: true,
      compactionTrigger: 80_000,
      promptSource: 'live',
      promptToolsTokens: 3_323,
      promptSystemTokens: 5_000,
      buckets: [{ name: 'compaction', tokens: 1_832 }],
      lastOutput: 0,
      lastInput: 0,
      lastCacheRead: 0,
      sessionInput: 10_000,
      sessionCacheRead: 30_000,
    },
    50_000,
    { measuredBefore: 8_460, estimatedTotalBefore: 9_953 },
  );
  assert.equal(afterCompact.context.usedTokens, 8_632);
  assert.equal(afterCompact.context.estimated, true);
  assert.equal(
    afterCompact.context.groups?.items.reduce((sum, g) => sum + g.tokens, 0),
    8_632,
  );

  // Post-restart with unknown windowLimit (0): percentage is null, never 0%.
  const unknownLimit = contextFromUsageEndpoint(
    {
      windowMeasured: 0,
      windowLimit: 0,
      estimatedTotal: 500,
      compacted: true,
      compactionTrigger: null,
      promptSource: 'none',
      promptToolsTokens: 0,
      promptSystemTokens: 0,
      buckets: [],
      lastOutput: 0,
      lastInput: 0,
      lastCacheRead: 0,
      sessionInput: null,
      sessionCacheRead: null,
    },
    0,
  );
  assert.equal(unknownLimit.context.percentage, null);

  // Post-restart tiny positive estimate in a large window: keep real fractional percentage (0.1), never round to 0 or floor to 1.
  const tinyEstimate = contextFromUsageEndpoint(
    {
      windowMeasured: 0,
      windowLimit: 272_000,
      estimatedTotal: 400,
      compacted: true,
      compactionTrigger: null,
      promptSource: 'none',
      promptToolsTokens: 0,
      promptSystemTokens: 0,
      buckets: [],
      lastOutput: 0,
      lastInput: 0,
      lastCacheRead: 0,
      sessionInput: null,
      sessionCacheRead: null,
    },
    0,
  );
  assert.equal(tinyEstimate.context.usedTokens, 400);
  assert.equal(tinyEstimate.context.percentage, 0.1);
});

test('projectPermissionToInteraction joins rootToolMeta and includes Always allow only when save is non-empty', () => {
  const withSave = projectPermissionToInteraction(
    {
      id: 'per_1',
      sessionID: 'ses_1',
      action: 'shell',
      resources: ['echo hi'],
      save: ['echo *'],
      message: null,
      sourceId: 'call_1',
      sourceMessageId: 'msg_1',
    },
    {
      name: 'shell',
      inputJson: '{"command":"echo hi","cwd":"/work"}',
      rawInput: { command: 'echo hi', cwd: '/work' },
      startedAt: 100,
    },
    200,
  );
  assert.equal(withSave.kind, 'approval');
  assert.equal(withSave.command, 'echo hi');
  assert.equal(withSave.cwd, '/work');
  assert.deepEqual(
    withSave.options.map((o) => [o.id, o.shortcutDigit]),
    [
      ['once', 1],
      ['always', 2],
      ['reject', 3],
    ],
  );

  const withoutSave = projectPermissionToInteraction(
    {
      id: 'per_2',
      sessionID: 'ses_1',
      action: 'read',
      resources: ['.env'],
      save: [],
      message: 'Allow reading .env?',
      sourceId: null,
      sourceMessageId: null,
    },
    undefined,
    201,
  );
  assert.equal(withoutSave.kind, 'approval');
  assert.deepEqual(
    withoutSave.options.map((o) => [o.id, o.shortcutDigit]),
    [
      ['once', 1],
      ['reject', 2],
    ],
  );
});

test('projectFormToInteraction & coerceAndPruneFormAnswers handle visibleWhen, recommendedOptionLabel, declaration-order pruning, and scalar coercion', () => {
  const form: OpenCodeFormInfo = {
    id: 'frm_1',
    sessionID: 'ses_1',
    title: 'Deploy Options',
    description: null,
    toolUseId: 'call_q',
    fields: [
      {
        key: 'env',
        title: 'Environment',
        description: 'Pick target env',
        type: 'string',
        required: true,
        hidden: false,
        custom: false,
        placeholder: null,
        defaultValue: null,
        url: null,
        options: [
          { value: 'prod', label: 'Production (Recommended)', description: 'Live' },
          { value: 'staging', label: 'Staging', description: null },
        ],
        when: [],
      },
      {
        key: 'confirmProd',
        title: 'Confirm Prod',
        description: 'Are you sure?',
        type: 'boolean',
        required: true,
        hidden: false,
        custom: false,
        placeholder: null,
        defaultValue: null,
        url: null,
        options: [],
        when: [{ key: 'env', op: 'eq', value: 'prod' }],
      },
      {
        key: 'replicas',
        title: 'Replicas',
        description: 'Instance count',
        type: 'integer',
        required: false,
        hidden: false,
        custom: false,
        placeholder: '3',
        defaultValue: 2,
        url: null,
        options: [],
        when: [{ key: 'confirmProd', op: 'eq', value: true }],
      },
      {
        key: 'secretInternal',
        title: 'Hidden',
        description: null,
        type: 'string',
        required: false,
        hidden: true,
        custom: false,
        placeholder: null,
        defaultValue: null,
        url: null,
        options: [],
        when: [],
      },
    ],
  };

  const interaction = projectFormToInteraction(form, 500);
  assert.equal(interaction.kind, 'question');
  assert.equal(interaction.toolUseId, 'call_q');
  assert.equal(interaction.questions.length, 3);
  assert.equal(interaction.questions[0]?.options[0]?.label, 'Production');
  assert.equal(interaction.questions[0]?.options[0]?.recommended, true);
  assert.equal(interaction.questions[0]?.allowEmpty, false);
  assert.deepEqual(interaction.questions[1]?.visibleWhen, [
    { questionId: 'env', op: 'eq', value: 'prod' },
  ]);
  assert.deepEqual(interaction.questions[2]?.visibleWhen, [
    { questionId: 'confirmProd', op: 'eq', value: 'true' },
  ]);
  assert.equal(interaction.questions[2]?.allowEmpty, true);
  assert.equal(interaction.questions[2]?.defaultValue, '2');

  // When env=staging, confirmProd & replicas are pruned even if stale answers were supplied
  const pruned = coerceAndPruneFormAnswers(form, {
    env: ['staging'],
    confirmProd: ['true'],
    replicas: ['5'],
  });
  assert.deepEqual(pruned, { ok: true, answer: { env: 'staging' } });

  // When env=prod & confirmProd=true, replicas coerces to integer
  const active = coerceAndPruneFormAnswers(form, {
    env: ['prod'],
    confirmProd: ['true'],
    replicas: ['5'],
  });
  assert.deepEqual(active, {
    ok: true,
    answer: { env: 'prod', confirmProd: true, replicas: 5 },
  });

  // Non-integer value for integer field fails coercion
  const badInt = coerceAndPruneFormAnswers(form, {
    env: ['prod'],
    confirmProd: ['true'],
    replicas: ['7.5'],
  });
  assert.equal(badInt.ok, false);
});
