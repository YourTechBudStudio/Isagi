import { join } from 'node:path';

import type { AgentHarness } from '@isagi/shared/contracts';

/** The host environment variables the harness inventory may read: home and PATH, and each harness's config root. */
export const approvedHostEnvironmentKeys = [
  'HOME',
  'PATH',
  'PI_CODING_AGENT_DIR',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
] as const;

export type ApprovedHostEnvironmentKey = (typeof approvedHostEnvironmentKeys)[number];
export type ApprovedHostEnvironment = Readonly<Partial<Record<ApprovedHostEnvironmentKey, string>>>;

/** Where a harness's `isagi-docs` copy goes, or why that cannot be decided. */
export type HarnessDocsTargetResolution =
  | { readonly _tag: 'Resolved'; readonly path: string }
  | {
      readonly _tag: 'MissingEnvironmentRoot';
      readonly harness: AgentHarness;
      readonly required: 'HOME';
    };

export function resolveDocsTarget(input: {
  readonly harness: AgentHarness;
  readonly environment: ApprovedHostEnvironment;
  readonly configuredRoot: keyof Pick<
    ApprovedHostEnvironment,
    'PI_CODING_AGENT_DIR' | 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'
  >;
  readonly defaultSegments: readonly string[];
  readonly targetSegments: readonly string[];
}): HarnessDocsTargetResolution {
  const configuredRoot = input.environment[input.configuredRoot];
  if (configuredRoot) {
    return { _tag: 'Resolved', path: join(configuredRoot, ...input.targetSegments) };
  }
  const home = input.environment.HOME;
  if (!home) return { _tag: 'MissingEnvironmentRoot', harness: input.harness, required: 'HOME' };
  return {
    _tag: 'Resolved',
    path: join(home, ...input.defaultSegments, ...input.targetSegments),
  };
}
