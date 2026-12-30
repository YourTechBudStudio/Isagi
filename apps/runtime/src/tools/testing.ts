import { Effect, Layer } from 'effect';

import type { ToolId, ToolsState } from '@isagi/shared/contracts';

import type { ResolvedTool } from './install.js';
import { ToolProvisioning, ToolUnavailable } from './service.js';

export { writeToolInstallReceipt } from './receipt.js';

const defaultUnavailableToolsState: ToolsState = {
  codeServer: { status: 'checking', version: '4.135.0' },
};

/**
 * A `ToolProvisioning` layer where every tool is still checking and unavailable.
 * Use in tests that never launch a tool or that assert the unavailable refusal.
 */
export const UnavailableToolProvisioningLayer: Layer.Layer<ToolProvisioning> = Layer.succeed(
  ToolProvisioning,
  {
    start: Effect.void,
    state: Effect.succeed(defaultUnavailableToolsState),
    retry: (toolId) => Effect.succeed(defaultUnavailableToolsState[toolId]),
    requireReady: (toolId) => Effect.fail(new ToolUnavailable({ toolId, diagnostic: null })),
  },
);

/**
 * A `ToolProvisioning` layer reporting a fixed `ToolsState` projection.
 */
export function toolProvisioningStateLayer(state: ToolsState): Layer.Layer<ToolProvisioning> {
  return Layer.succeed(ToolProvisioning, {
    start: Effect.void,
    state: Effect.succeed(state),
    retry: (toolId) => Effect.succeed(state[toolId]),
    requireReady: (toolId) =>
      Effect.fail(
        new ToolUnavailable({
          toolId,
          diagnostic: state[toolId].status === 'failed' ? state[toolId].diagnostic : null,
        }),
      ),
  });
}

/**
 * A `ToolProvisioning` layer where the supplied tools are ready and return their
 * resolved installations.
 */
export function readyToolProvisioningLayer(
  installations: Record<ToolId, ResolvedTool>,
): Layer.Layer<ToolProvisioning> {
  const readyState = Object.fromEntries(
    Object.entries(installations).map(([id, installation]) => [
      id,
      { status: 'ready', version: (installation as ResolvedTool).version },
    ]),
  ) as ToolsState;
  return Layer.succeed(ToolProvisioning, {
    start: Effect.void,
    state: Effect.succeed(readyState),
    retry: (toolId) => Effect.succeed(readyState[toolId]),
    requireReady: (toolId) => Effect.succeed(installations[toolId]),
  });
}
