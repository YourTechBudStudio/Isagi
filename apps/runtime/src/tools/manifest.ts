import process from 'node:process';

import { Schema } from 'effect';

// Shared manifest schema for pinned runtime tools.
//
// Each tool's manifest is repository-owned JSON copied verbatim into the
// runtime asset root at build time. Everything here is decoded at module load
// so a malformed or missing manifest fails fast during import.

/**
 * The three targets `.github/workflows/release.yml` actually builds. Anything
 * else resolves to `null` and becomes the modelled `unsupported_platform` state
 * rather than a crash.
 */
export type ToolPlatformKey = 'darwin-arm64' | 'darwin-x64' | 'linux-x64';

const sha256Pattern = /^[0-9a-f]{64}$/;

export const toolArtifactSchema = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1)),
  /** Lowercase hex, because that is what `crypto.Hash.digest('hex')` produces
   *  and the comparison in `install.ts` is an exact string equality. */
  sha256: Schema.String.check(Schema.isPattern(sha256Pattern)),
  stripComponents: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** POSIX-relative to the install root. An absolute path would break the
   *  moment the data directory moves. */
  executablePath: Schema.String.check(Schema.isMinLength(1)),
});

export const toolManifestSchema = Schema.Struct({
  manifestVersion: Schema.Literal(1),
  version: Schema.String.check(Schema.isMinLength(1)),
  // A struct with three required members rather than a record: the supported
  // matrix is a closed set that must match the release workflow, and stating it
  // structurally means a missing target fails at import.
  artifacts: Schema.Struct({
    'darwin-arm64': toolArtifactSchema,
    'darwin-x64': toolArtifactSchema,
    'linux-x64': toolArtifactSchema,
  }),
});

export type ToolArtifact = typeof toolArtifactSchema.Type;
export type ToolManifest = typeof toolManifestSchema.Type;

export function decodeToolManifest(source: string): ToolManifest {
  return Schema.decodeUnknownSync(toolManifestSchema)(JSON.parse(source));
}

export function artifactForPlatform(manifest: ToolManifest, key: ToolPlatformKey): ToolArtifact {
  return manifest.artifacts[key];
}

/**
 * Maps a host to its release target, or `null` for anything Isagi does not ship.
 *
 * Takes its input rather than reading `process` so the mapping is testable
 * without touching a process global — `hostToolPlatformKey` is the only place
 * the real platform is read.
 */
export function toolPlatformKey(input: {
  readonly platform: string;
  readonly arch: string;
}): ToolPlatformKey | null {
  if (input.platform === 'darwin' && input.arch === 'arm64') return 'darwin-arm64';
  if (input.platform === 'darwin' && input.arch === 'x64') return 'darwin-x64';
  if (input.platform === 'linux' && input.arch === 'x64') return 'linux-x64';
  return null;
}

export function hostToolPlatformKey(): ToolPlatformKey | null {
  return toolPlatformKey({ platform: process.platform, arch: process.arch });
}
