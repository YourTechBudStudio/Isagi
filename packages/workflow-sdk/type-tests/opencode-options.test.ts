import type {
  OperationContext,
  WorkflowHeadlessAgentInput,
  WorkflowOpenCodeOptions,
} from '../src/index.js';

type SpawnInput = Parameters<OperationContext['spawnAgentSession']>[0];

const plan = { agent: 'plan' } satisfies WorkflowOpenCodeOptions;
const defaultAgent = {} satisfies WorkflowOpenCodeOptions;

const spawnWithAgent = {
  harness: 'opencode',
  model: 'openai/gpt-5',
  effort: 'high',
  opencode: plan,
  prompt: 'Plan the change.',
} satisfies SpawnInput;
const spawnWithDefaultAgent = {
  harness: 'opencode',
  opencode: defaultAgent,
  prompt: 'Build it.',
} satisfies SpawnInput;
const spawnWithoutOptions = { harness: 'opencode', prompt: 'Build it.' } satisfies SpawnInput;

const headlessWithAgent = {
  harness: 'opencode',
  model: 'openai/gpt-5',
  opencode: { agent: 'plan' },
  prompt: 'Classify.',
} satisfies WorkflowHeadlessAgentInput;

// @ts-expect-error The agent is an ID string.
const numericAgent = { agent: 1 } satisfies WorkflowOpenCodeOptions;

void [spawnWithAgent, spawnWithDefaultAgent, spawnWithoutOptions, headlessWithAgent, numericAgent];
