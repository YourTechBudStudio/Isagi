import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildPiDriverCapabilities,
  contextFromPiSessionStats,
  mapPiModels,
  mapPiSkills,
  parsePiAvailableModels,
  parsePiCommands,
  parsePiSessionStats,
  parsePiStateData,
  resolvePiModelId,
  resolvePiStartupSettings,
  splitPiModelId,
} from './capabilities.js';

test('parsePiAvailableModels filters unknown/unknown placeholder and mapPiModels splits OpenRouter IDs on first /', () => {
  const raw = parsePiAvailableModels({
    models: [
      { id: 'unknown', provider: 'unknown', reasoning: false },
      {
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        provider: 'openrouter',
        reasoning: true,
        thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
        input: ['text', 'image'],
        contextWindow: 200000,
      },
      {
        id: 'mock-plain',
        name: 'Mock Plain',
        provider: 'mock',
        reasoning: false,
        input: ['text'],
        contextWindow: 100000,
      },
    ],
  });

  assert.equal(raw.length, 2);
  const models = mapPiModels(raw, 'openrouter/anthropic/claude-sonnet-4', ['off', 'low', 'high']);
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'openrouter/anthropic/claude-sonnet-4');
  assert.deepEqual(models[0]?.supportedEfforts, ['off', 'low', 'high']);
  assert.equal(models[0]?.supportsImages, true);
  assert.deepEqual(models[1]?.supportedEfforts, []);
  assert.equal(models[1]?.supportsImages, false);

  assert.deepEqual(splitPiModelId('openrouter/anthropic/claude-sonnet-4'), {
    provider: 'openrouter',
    modelId: 'anthropic/claude-sonnet-4',
  });
  assert.equal(
    resolvePiModelId('anthropic/claude-sonnet-4', models),
    'openrouter/anthropic/claude-sonnet-4',
  );
  assert.equal(
    resolvePiModelId('openrouter/anthropic/claude-sonnet-4', models),
    'openrouter/anthropic/claude-sonnet-4',
  );
});

test('buildPiDriverCapabilities declares empty optionGroups, conversation-only rewind, and skills strip skill: prefix', () => {
  const caps = buildPiDriverCapabilities([], '2026-12-18T00:00:00.000Z');
  assert.equal(caps.harness, 'pi');
  assert.equal(caps.protocolLabel, 'Pi RPC');
  assert.deepEqual(caps.optionGroups, []);
  assert.deepEqual(caps.plan, { supported: false, applies: 'now' });
  assert.deepEqual(caps.rewind, { conversation: true, files: false });
  assert.equal(caps.supportsSteer, true);
  assert.equal(caps.supportsInterrupt, true);

  const commands = parsePiCommands({
    commands: [
      { name: 'skill:create-github-release', description: 'Draft release notes', source: 'skill' },
      { name: 'subagents', description: 'Ext cmd', source: 'extension' },
    ],
  });
  const skills = mapPiSkills(commands);
  assert.deepEqual(skills, [{ name: 'create-github-release', description: 'Draft release notes' }]);
});

test('resolvePiStartupSettings follows Tier-1 precedence: initialSettings > Isagi lastUsed > get_state', () => {
  const raw = parsePiAvailableModels([
    { id: 'm1', provider: 'p', reasoning: true, thinkingLevelMap: { max: 'max' } },
    { id: 'm2', provider: 'p', reasoning: true },
  ]);
  const models = mapPiModels(raw, 'p/m1', ['off', 'low', 'medium', 'high']);
  const state = parsePiStateData({
    model: { id: 'm1', provider: 'p', reasoning: true },
    thinkingLevel: 'low',
    sessionId: 's1',
  });

  // get_state default when no initialSettings or lastUsed
  const fromState = resolvePiStartupSettings({ isResume: false, state, models });
  assert.equal(fromState.model, 'p/m1');
  assert.equal(fromState.effort, 'low');

  // Isagi lastUsed beats get_state
  const fromLastUsed = resolvePiStartupSettings({
    isResume: false,
    state,
    models,
    lastUsedSettings: {
      model: { value: 'p/m2', updatedAtMs: 100 },
      effort: { value: 'high', updatedAtMs: 100 },
    },
  });
  assert.equal(fromLastUsed.model, 'p/m2');
  assert.equal(fromLastUsed.effort, 'high');

  // initialSettings beats Isagi lastUsed
  const fromInitial = resolvePiStartupSettings({
    isResume: false,
    state,
    models,
    initialSettings: { model: 'p/m1', effort: 'medium' },
    lastUsedSettings: {
      model: { value: 'p/m2', updatedAtMs: 100 },
      effort: { value: 'high', updatedAtMs: 100 },
    },
  });
  assert.equal(fromInitial.model, 'p/m1');
  assert.equal(fromInitial.effort, 'medium');
});

test('contextFromPiSessionStats never turns post-compaction contextUsage.tokens === null into 0', () => {
  const stats = parsePiSessionStats({
    sessionId: 's1',
    tokens: { input: 500, output: 100, cacheRead: 200, cacheWrite: 0, total: 800 },
    cost: 0.05,
    contextUsage: { tokens: null, contextWindow: 200000, percent: null },
  });
  assert.ok(stats !== null);
  const ctx = contextFromPiSessionStats(stats, 200000);
  assert.ok(ctx !== null);
  assert.equal(ctx.context.usedTokens, null);
  assert.equal(ctx.context.percentage, null);
  assert.equal(ctx.context.maxTokens, 200000);
  assert.equal(ctx.sessionCostUsd, 0.05);

  const withFallback = contextFromPiSessionStats(stats, 200000, {
    fallbackEstimatedTokens: 1759,
  });
  assert.ok(withFallback !== null);
  assert.equal(withFallback.context.usedTokens, 1759);
  assert.equal(withFallback.context.estimated, true);
});
