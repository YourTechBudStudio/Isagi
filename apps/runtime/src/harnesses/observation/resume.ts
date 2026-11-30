/**
 * The resume decision (program design §8.3): seven rows in order, no harness branch, no first-use evidence. The view's
 * resume hint and the launch's plan both call it, over cached and fresh sources respectively.
 */
import type { IdentityRead, ResumePlan } from '../contract.js';
import type { MarkerRead } from '../ledger.js';

export interface ResumeEvidence {
  readonly marker: MarkerRead;
  readonly identity: IdentityRead;
}

export function decideResumePlan(evidence: ResumeEvidence): ResumePlan {
  const { marker, identity } = evidence;
  if (marker.status === 'missing') return { _tag: 'Unknown', code: 'harness_metadata_missing' };
  if (marker.status === 'invalid') return { _tag: 'Unknown', code: 'harness_metadata_invalid' };
  if (identity.latest !== null && identity.current) {
    return { _tag: 'Resume', native: identity.latest.native };
  }
  if (identity.unreadable.length > 0 || identity.lost) {
    return { _tag: 'Unknown', code: 'harness_metadata_invalid' };
  }
  if (identity.resetSinceLatest) return { _tag: 'Fresh' };
  if (identity.latest === null) return { _tag: 'Fresh' };
  return { _tag: 'Unknown', code: 'harness_metadata_invalid' };
}
