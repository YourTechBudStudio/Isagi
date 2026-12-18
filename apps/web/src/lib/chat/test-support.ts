// Builders for Chat UI tests: a hosted session's snapshot and entries, shaped like the wire.
import type {
  HarnessCapabilitiesWire,
  LiveSdkEntryWire,
  LiveSdkSnapshotWire,
  ToolCategoryWire,
} from '@isagi/shared/contracts';

import type { KeptStorage } from './persisted.js';

export const capabilities = (
  overrides: Partial<HarnessCapabilitiesWire> = {},
): HarnessCapabilitiesWire => ({
  harness: 'claude',
  protocolLabel: 'Claude Agent SDK',
  models: [
    {
      id: 'opus',
      displayName: 'Opus',
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsImages: true,
    },
  ],
  optionGroups: [
    {
      key: 'approvalMode',
      widget: 'picker',
      label: 'Approval Mode',
      applies: 'now',
      rememberLastUsed: true,
      options: [
        {
          id: 'ask',
          label: 'Ask',
          description: 'Asks before edits and commands.',
          tone: 'safe',
          applies: 'now',
          isHarnessDefault: true,
          available: true,
          disabledReason: null,
        },
      ],
    },
  ],
  plan: { supported: true, applies: 'next-turn' },
  supportsSteer: true,
  supportsInterrupt: true,
  supportsImages: true,
  supportsResume: true,
  skills: [],
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

export const snapshot = (overrides: Partial<LiveSdkSnapshotWire> = {}): LiveSdkSnapshotWire => ({
  _tag: 'Snapshot',
  sessionId: 'native-1',
  busy: false,
  backgroundTasks: 0,
  history: [],
  capabilities: capabilities(),
  settings: {
    model: 'opus',
    effort: 'medium',
    options: { approvalMode: 'ask' },
    effectiveOptions: { approvalMode: 'ask' },
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  },
  context: null,
  spawns: [],
  activeInteraction: null,
  lastOutcome: null,
  lastError: null,
  usageLimitResetsAt: null,
  sessionCostUsd: null,
  cacheHitRate: null,
  thinkingStartedAt: null,
  approvedPlan: null,
  markers: [],
  ...overrides,
});

export const prompt = (text: string, id?: string): LiveSdkEntryWire => ({
  _tag: 'prompt',
  parentToolUseId: null,
  text,
  isMeta: false,
  ...(id === undefined ? {} : { id }),
});

export const text = (value: string, parentToolUseId: string | null = null): LiveSdkEntryWire => ({
  _tag: 'text',
  parentToolUseId,
  text: value,
});

export const toolCall = (
  toolUseId: string,
  category: ToolCategoryWire = 'explore',
  startedAt = 1_000,
): LiveSdkEntryWire => ({
  _tag: 'toolCall',
  parentToolUseId: null,
  toolUseId,
  name: 'Read',
  input: `{"path":"${toolUseId}"}`,
  truncated: false,
  category,
  summary: `Read ${toolUseId}`,
  startedAt,
});

export const toolResult = (
  toolUseId: string,
  isError = false,
  finishedAt = 2_000,
): LiveSdkEntryWire => ({
  _tag: 'toolResult',
  parentToolUseId: null,
  toolUseId,
  content: 'ok',
  truncated: false,
  isError,
  finishedAt,
});

export const memoryStorage = (): KeptStorage & { readonly data: Map<string, string> } => {
  const data = new Map<string, string>();
  return {
    data,
    get: (key) => data.get(key) ?? null,
    set: (key, value) => void data.set(key, value),
    remove: (key) => void data.delete(key),
  };
};
