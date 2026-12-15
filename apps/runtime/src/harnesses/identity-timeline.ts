/**
 * Builds an `IdentityRead` from a harness's already-interpreted identity facts. Each tracker decides which of its
 * native records are identities and resets; this only orders them with the legacy seed and the SDK evidence, so the
 * three harnesses apply A §9.1's currency rule the same way.
 */
import type { IdentityRead } from './contract.js';
import { nativeRef, nativeValue, type NativeRef } from './native-ref.js';
import { compareTimes } from './observation/reduce.js';
import type { SdkIdentityEvidence } from './observation/sdk-events.js';

/** The legacy seed predates every record, so it sorts first. */
export const legacySeedAt = new Date(0).toISOString();

export interface IdentityFacts {
  readonly legacySeed: string | null;
  /** Identities the harness confirmed from its native records, each at its native time. */
  readonly native: readonly { readonly native: NativeRef; readonly at: string }[];
  /** Times of observed resets (`/clear`, `/new`). */
  readonly resets: readonly string[];
  readonly sdk: SdkIdentityEvidence;
  readonly unreadable: readonly string[];
  /** A newer conversation was announced after the latest identity and is not resolved yet (Codex). */
  readonly unresolvedAfter?:
    | ((latest: { readonly native: NativeRef; readonly at: string }) => boolean)
    | undefined;
}

export function buildIdentityRead(facts: IdentityFacts): IdentityRead {
  const allResets = [...facts.resets, ...facts.sdk.resets].toSorted(compareTimes);
  // Consecutive entries for the same native ID are one conversation unless separated by a reset.
  const timeline = identityChanges(
    [
      ...(facts.legacySeed ? [{ native: nativeRef(facts.legacySeed), at: legacySeedAt }] : []),
      ...facts.native,
      ...facts.sdk.timeline,
    ]
      .toSorted((left, right) => compareTimes(left.at, right.at))
      .map((entry) => ({ id: nativeValue(entry.native), at: entry.at })),
    allResets,
  );
  const latest = timeline.at(-1) ?? null;
  const latestReset = allResets.at(-1) ?? null;
  const resetSinceLatest =
    latestReset !== null && (latest === null || compareTimes(latestReset, latest.at) > 0);
  const unreadable = [...facts.unreadable, ...facts.sdk.unreadable];
  const unresolved = latest !== null && (facts.unresolvedAfter?.(latest) ?? false);
  const since =
    latest === null
      ? latestReset
      : latestReset === null || compareTimes(latest.at, latestReset) >= 0
        ? latest.at
        : latestReset;
  return {
    latest,
    current:
      latest !== null &&
      !resetSinceLatest &&
      !unresolved &&
      unreadable.length === 0 &&
      facts.sdk.current,
    resetSinceLatest,
    unreadable,
    lost: facts.sdk.lost,
    conversationAt: (at) =>
      timeline.findLast((entry) => compareTimes(entry.at, at) <= 0)?.native ?? null,
    conversationSince: since === legacySeedAt ? null : since,
  };
}

/** Identities in order with consecutive repeats of the same native ID dropped (unless separated by a reset). */
export function identityChanges(
  entries: readonly { readonly id: string; readonly at: string }[],
  resets: readonly string[] = [],
): readonly { readonly native: NativeRef; readonly at: string }[] {
  const changes: { native: NativeRef; at: string }[] = [];
  for (const entry of entries) {
    const previous = changes.at(-1);
    const resetBetween =
      previous !== undefined &&
      resets.some(
        (resetAt) => compareTimes(resetAt, previous.at) > 0 && compareTimes(resetAt, entry.at) <= 0,
      );
    if (previous && nativeValue(previous.native) === entry.id && !resetBetween) continue;
    changes.push({ native: nativeRef(entry.id), at: entry.at });
  }
  return changes;
}
