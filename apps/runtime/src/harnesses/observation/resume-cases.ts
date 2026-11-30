/**
 * Test support: one evidence case per resume-decision row (program design §8.3), shared by `resume.test.ts` and the
 * view's hint-parity test so both read the same sources. Not exported from the module index.
 */
import type { IdentityRead, ResumePlan } from '../contract.js';
import { buildIdentityRead, type IdentityFacts } from '../identity-timeline.js';
import type { MarkerRead } from '../ledger.js';
import { nativeRef } from '../native-ref.js';
import { sdkIdentityEvidence } from './sdk-events.js';

export const caseAt = (second: number) =>
  new Date(Date.UTC(2026, 10, 29, 21, 0, second)).toISOString();

const v2: MarkerRead = { status: 'valid', version: 2 };

const identity = (facts: Partial<IdentityFacts>): IdentityRead =>
  buildIdentityRead({
    legacySeed: null,
    native: [],
    resets: [],
    sdk: sdkIdentityEvidence([]),
    unreadable: [],
    ...facts,
  });

export interface ResumeCase {
  readonly name: string;
  readonly marker: MarkerRead;
  readonly identity: IdentityRead;
  readonly plan: ResumePlan['_tag'];
  readonly code?: 'harness_metadata_missing' | 'harness_metadata_invalid';
  readonly native?: string;
}

export const resumeCases: readonly ResumeCase[] = [
  {
    name: 'row 1: a missing folder or marker',
    marker: { status: 'missing', path: '/sessions/7/harness.json' },
    identity: identity({ native: [{ native: nativeRef('s-1'), at: caseAt(1) }] }),
    plan: 'Unknown',
    code: 'harness_metadata_missing',
  },
  {
    name: 'row 2: an invalid marker',
    marker: {
      status: 'invalid',
      path: '/sessions/7/harness.json',
      diagnostic: 'Invalid harness metadata.',
    },
    identity: identity({ native: [{ native: nativeRef('s-1'), at: caseAt(1) }] }),
    plan: 'Unknown',
    code: 'harness_metadata_invalid',
  },
  {
    name: 'row 3: a current identity resumes',
    marker: v2,
    identity: identity({ native: [{ native: nativeRef('s-1'), at: caseAt(1) }] }),
    plan: 'Resume',
    native: 's-1',
  },
  {
    name: 'row 3: an upgraded v1 session with a seed resumes',
    marker: { status: 'valid', version: 1, legacySeed: 'legacy-1' },
    identity: identity({ legacySeed: 'legacy-1' }),
    plan: 'Resume',
    native: 'legacy-1',
  },
  {
    name: 'row 4: an unreadable hook ledger',
    marker: v2,
    identity: identity({
      native: [{ native: nativeRef('s-1'), at: caseAt(1) }],
      unreadable: ['/sessions/7/73.harness.jsonl'],
    }),
    plan: 'Unknown',
    code: 'harness_metadata_invalid',
  },
  {
    name: 'row 4: an SDK gap in the incarnation carrying SessionStarted',
    marker: v2,
    identity: identity({
      sdk: sdkIdentityEvidence([
        {
          incarnation: 'sdk:a',
          receivedAt: caseAt(1),
          line: { _tag: 'Event', event: { _tag: 'SessionStarted', sessionId: 't-1' } },
        },
        {
          incarnation: 'sdk:a',
          receivedAt: caseAt(2),
          line: { _tag: 'Event', event: { _tag: 'Consumed', ids: [] } },
        },
        { incarnation: 'sdk:a', receivedAt: caseAt(3), line: { _tag: 'Gap', lost: 1 } },
      ]),
    }),
    plan: 'Unknown',
    code: 'harness_metadata_invalid',
  },
  {
    name: 'row 5: a reset after the latest identity',
    marker: v2,
    identity: identity({
      native: [{ native: nativeRef('s-1'), at: caseAt(1) }],
      resets: [caseAt(5)],
    }),
    plan: 'Fresh',
  },
  {
    name: 'row 5: a reset with no identity at all',
    marker: v2,
    identity: identity({ resets: [caseAt(5)] }),
    plan: 'Fresh',
  },
  {
    name: 'row 6: a new v2 session with no identity',
    marker: v2,
    identity: identity({}),
    plan: 'Fresh',
  },
  {
    name: 'row 6: a v1 null seed',
    marker: { status: 'valid', version: 1, legacySeed: null },
    identity: identity({}),
    plan: 'Fresh',
  },
  {
    name: 'row 6: input received but no ID recorded (the accepted residual)',
    marker: v2,
    identity: identity({}),
    plan: 'Fresh',
  },
  {
    name: 'row 7: a Codex newer thread with no task_started yet',
    marker: v2,
    identity: identity({
      native: [{ native: nativeRef('thread-1'), at: caseAt(1) }],
      unresolvedAfter: () => true,
    }),
    plan: 'Unknown',
    code: 'harness_metadata_invalid',
  },
];
