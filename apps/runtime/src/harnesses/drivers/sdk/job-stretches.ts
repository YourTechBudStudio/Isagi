/**
 * How a background job's work is timed, for every SDK driver. Pure.
 *
 * Every time passed in is evidence: the harness's own record, or the moment a live event reached
 * Isagi. Pass `null` where there is none. Nothing here reads the clock, so a replay that has no
 * evidence says so instead of recording when it was read.
 *
 * The harness's record wins over the live event, because Isagi can hear of an end long after it
 * happened. The gaps between stretches are not work and are never counted.
 */
import type { JobStretch } from './contract.js';

export type JobStretches = readonly JobStretch[];

/** A job that started at `startedAt` and is working. */
export const beginWork = (startedAt: number | null): JobStretches => [
  { state: 'running', startedAt },
];

const closeWork = (
  stretches: JobStretches,
  close: (startedAt: number | null) => JobStretch,
): JobStretches => {
  const last = stretches.at(-1);
  // The first recorded end of a stretch stands: a repeated or later report does not move it.
  return last?.state === 'running' ? [...stretches.slice(0, -1), close(last.startedAt)] : stretches;
};

/** The job stopped working at `endedAt`; `null` when nothing recorded when. */
export const endWork = (stretches: JobStretches, endedAt: number | null): JobStretches =>
  endedAt === null
    ? cutOffWork(stretches, null)
    : closeWork(stretches, (startedAt) => ({ state: 'ended', startedAt, endedAt }));

/** The job is over but its end is unrecorded; `lastSeenAt` is the last sign of work. */
export const cutOffWork = (stretches: JobStretches, lastSeenAt: number | null): JobStretches =>
  closeWork(stretches, (startedAt) => ({ state: 'endUnknown', startedAt, lastSeenAt }));

/** The job went back to work at `startedAt`; no change while it is already working. */
export const resumeWork = (stretches: JobStretches, startedAt: number | null): JobStretches =>
  isWorking(stretches) ? stretches : [...stretches, { state: 'running', startedAt }];

export const isWorking = (stretches: JobStretches): boolean =>
  stretches.at(-1)?.state === 'running';

export const sameStretches = (left: JobStretches, right: JobStretches): boolean =>
  left === right ||
  (left.length === right.length &&
    left.every((stretch, index) => sameStretch(stretch, right[index]!)));

const sameStretch = (left: JobStretch, right: JobStretch): boolean =>
  left.state === right.state &&
  left.startedAt === right.startedAt &&
  (left.state !== 'ended' || (right.state === 'ended' && left.endedAt === right.endedAt)) &&
  (left.state !== 'endUnknown' ||
    (right.state === 'endUnknown' && left.lastSeenAt === right.lastSeenAt));
