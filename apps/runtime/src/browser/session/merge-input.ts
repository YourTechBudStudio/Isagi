import type { BrowserStreamClientMessage } from '@isagi/shared/contracts';

/** One message that leaves the page where `first` then `second` would, or `null` when both are needed. */
function mergePair(
  first: BrowserStreamClientMessage,
  second: BrowserStreamClientMessage,
): BrowserStreamClientMessage | null {
  if (first.type === 'wheel' && second.type === 'wheel' && first.modifiers === second.modifiers) {
    return {
      ...second,
      deltaX: first.deltaX + second.deltaX,
      deltaY: first.deltaY + second.deltaY,
    };
  }
  if (
    first.type === 'mouse' &&
    second.type === 'mouse' &&
    first.action === 'move' &&
    second.action === 'move' &&
    first.buttons === second.buttons &&
    first.modifiers === second.modifiers
  ) {
    return second;
  }
  return null;
}

/**
 * Joins the scrolls and pointer moves that piled up behind a busy page, so it catches up in one step instead of
 * replaying them late. Nothing moves across a click, a key or any other input.
 */
export function mergeWaitingInput(
  messages: readonly BrowserStreamClientMessage[],
): readonly BrowserStreamClientMessage[] {
  const merged: BrowserStreamClientMessage[] = [];
  for (const message of messages) {
    const last = merged.at(-1);
    const joined = last === undefined ? null : mergePair(last, message);
    if (joined === null) merged.push(message);
    else merged[merged.length - 1] = joined;
  }
  return merged;
}
