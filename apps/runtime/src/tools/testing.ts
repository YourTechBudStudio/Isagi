import { Effect, Layer } from 'effect';

import type { ToolId, ToolsState } from '@isagi/shared/contracts';

import type { ResolvedTool } from './install.js';
import { ToolProvisioning, ToolUnavailable } from './service.js';

export { writeToolInstallReceipt } from './receipt.js';

const defaultUnavailableToolsState: ToolsState = {
  codeServer: { status: 'checking', version: '4.135.0' },
  chromium: { status: 'checking', version: '159.0.8154.112' },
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
const defaultReadyInstallations: Record<ToolId, ResolvedTool> = {
  codeServer: {
    version: '4.135.0',
    installRoot: '/tmp/test-tools/code-server/4.135.0',
    executablePath: '/tmp/test-tools/code-server/4.135.0/bin/code-server',
  },
  chromium: {
    version: '159.0.8154.112',
    installRoot: '/tmp/test-tools/chrome-headless-shell/159.0.8154.112',
    executablePath: '/tmp/test-tools/chrome-headless-shell/159.0.8154.112/chrome-headless-shell',
  },
};

export function readyToolProvisioningLayer(
  installations: Partial<Record<ToolId, ResolvedTool>>,
): Layer.Layer<ToolProvisioning> {
  const merged: Record<ToolId, ResolvedTool> = {
    codeServer: installations.codeServer ?? defaultReadyInstallations.codeServer,
    chromium: installations.chromium ?? defaultReadyInstallations.chromium,
  };
  const readyState: ToolsState = {
    codeServer: { status: 'ready', version: merged.codeServer.version },
    chromium: { status: 'ready', version: merged.chromium.version },
  };
  return Layer.succeed(ToolProvisioning, {
    start: Effect.void,
    state: Effect.succeed(readyState),
    retry: (toolId) => Effect.succeed(readyState[toolId]),
    requireReady: (toolId) => Effect.succeed(merged[toolId]),
  });
}
