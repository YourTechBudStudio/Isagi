import { Schema } from 'effect';

import { nonEmptyString } from '../scalars.js';

export const toolIdSchema = Schema.Literals(['codeServer', 'chromium']);
export const toolIds = toolIdSchema.literals;

export const toolProvisioningFailureReasonSchema = Schema.Literals([
  'unsupported_platform',
  'release_unavailable',
  'download_failed',
  'integrity_mismatch',
  'extract_failed',
  'install_unusable',
]);

/**
 * `checking | downloading | verifying | extracting` are the transient states the
 * startup gate polls on; `ready` and `failed` are settled.
 */
export const toolStateSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(['checking', 'downloading', 'verifying', 'extracting']),
    version: nonEmptyString,
  }),
  Schema.Struct({ status: Schema.Literal('ready'), version: nonEmptyString }),
  Schema.Struct({
    status: Schema.Literal('failed'),
    version: nonEmptyString,
    reason: toolProvisioningFailureReasonSchema,
    diagnostic: Schema.NullOr(Schema.String),
  }),
]);

export const toolsStateSchema = Schema.Struct({
  codeServer: toolStateSchema,
  chromium: toolStateSchema,
});

export const toolRouteParamsSchema = Schema.Struct({
  toolId: toolIdSchema,
});

export type ToolId = typeof toolIdSchema.Type;
export type ToolProvisioningFailureReason = typeof toolProvisioningFailureReasonSchema.Type;
export type ToolState = typeof toolStateSchema.Type;
export type ToolsState = typeof toolsStateSchema.Type;
export type ToolRouteParams = typeof toolRouteParamsSchema.Type;
