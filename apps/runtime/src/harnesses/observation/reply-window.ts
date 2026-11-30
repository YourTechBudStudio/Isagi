/**
 * Reply windows (program design §9.7): where a harness looks for a turn's completion record. Reply anchors are native
 * records on the host clock; turn times are runtime receipt times. The window widens the turn by a slack and is
 * clipped by the neighbouring turns, so it never reaches a neighbour's records.
 */
import type { ConversationTurn } from '../contract.js';

/**
 * Slack around a turn, in milliseconds. The fixtures measured every anchor within tens of milliseconds of its report
 * (Codex `task_started` ≤ 23.3 ms after `working`, `done` ≤ 2.4 ms after `task_complete`; Pi `done` 51 ms after the
 * assistant `message_end`; Claude about 65 ms from the last assistant entry to `done`), so 2 s is a wide margin.
 */
export const replyWindowSlackMs = 2000;

export interface ReplyWindow {
  readonly lo: string;
  readonly hi: string;
  /** False when `lo` is the previous turn's bound, which belongs to that turn. */
  readonly loInclusive: boolean;
  /** False when `hi` is the next turn's start. */
  readonly hiInclusive: boolean;
}

export function replyWindow(turn: ConversationTurn): ReplyWindow {
  const slackLo = Date.parse(turn.startedAt) - replyWindowSlackMs;
  const slackHi = Date.parse(turn.endedAt) + replyWindowSlackMs;
  const notBefore = turn.notBefore === null ? null : Date.parse(turn.notBefore);
  const notAfter = turn.notAfter === null ? null : Date.parse(turn.notAfter);
  const clippedLo = notBefore !== null && notBefore >= slackLo;
  const clippedHi = notAfter !== null && notAfter <= slackHi;
  return {
    lo: new Date(clippedLo ? notBefore : slackLo).toISOString(),
    hi: new Date(clippedHi ? notAfter : slackHi).toISOString(),
    loInclusive: !clippedLo,
    hiInclusive: !clippedHi,
  };
}

/** Whether a native timestamp lies in the window. An unparseable timestamp never does. */
export function inReplyWindow(window: ReplyWindow, at: string): boolean {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return false;
  const lo = Date.parse(window.lo);
  const hi = Date.parse(window.hi);
  return (
    (window.loInclusive ? time >= lo : time > lo) && (window.hiInclusive ? time <= hi : time < hi)
  );
}
