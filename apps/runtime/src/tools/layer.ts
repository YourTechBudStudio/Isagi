import type { Effect } from 'effect';

import type { ToolId } from '@isagi/shared/contracts';

import { ToolProvisioning, type ToolDefinition } from './service.js';

/**
 * Builds the runtime's single `ToolProvisioning` layer from the registered tool
 * definitions. Call once at the composition root (`app/layer.ts`) and share by
 * reference so every domain observes one installer.
 */
export function makeToolsLayer<R = never>(
  definitions: Effect.Effect<Readonly<Record<ToolId, ToolDefinition<ToolId>>>, never, R>,
) {
  return ToolProvisioning.layer(definitions);
}
