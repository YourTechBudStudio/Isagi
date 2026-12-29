import type { PreviewGuiRewindOutput } from '@isagi/shared/contracts';

import type { TranscriptItem } from '../../lib/chat/transcript.js';

type UserTranscriptItem = Extract<TranscriptItem, { readonly kind: 'user' }>;

/** Eligible rewind targets: top-level turn-opening user messages (not mid-turn steers/queues). */
export function isRewindEligibleUserItem(item: TranscriptItem): item is UserTranscriptItem {
  return (
    item.kind === 'user' &&
    item.promptId !== null &&
    item.delivery !== 'steer' &&
    item.delivery !== 'queue'
  );
}

/** Where the runtime's answer for one target stands. */
export type RewindPreviewState =
  | { readonly status: 'loading'; readonly targetPromptId: string }
  | { readonly status: 'failed'; readonly targetPromptId: string; readonly message: string }
  | {
      readonly status: 'ready';
      readonly targetPromptId: string;
      readonly output: PreviewGuiRewindOutput;
    };

/** What the strip can say about the selected rewind. Only `ready` states an extent, so only it can be confirmed. */
export type RewindPreviewView =
  | { readonly status: 'loading' }
  /** `message` is null when the runtime answered but named a prompt this chat does not show. */
  | { readonly status: 'failed'; readonly message: string | null }
  | {
      readonly status: 'ready';
      readonly firstRemovedPromptId: string;
      /** Turns that go, the target's included. */
      readonly discardedTurns: number;
      /** Prompts in front of the target that go with it, steers included. */
      readonly promptsBeforeTarget: number;
      readonly filesStatus: PreviewGuiRewindOutput['filesStatus'];
      readonly files: PreviewGuiRewindOutput['files'];
    };

/** Index of the user message holding `promptId`, or -1. */
export function userItemIndex(items: readonly TranscriptItem[], promptId: string | null): number {
  if (promptId === null) return -1;
  return items.findIndex((item) => item.kind === 'user' && item.promptId === promptId);
}

/**
 * Reads the runtime's preview against the whole transcript: the first prompt to go can be a steer,
 * which is not itself a rewind target. A prompt that is not there leaves the extent unknown.
 */
export function rewindPreviewView(
  items: readonly TranscriptItem[],
  targetPromptId: string,
  preview: RewindPreviewState | null,
): RewindPreviewView {
  if (preview === null || preview.targetPromptId !== targetPromptId) return { status: 'loading' };
  if (preview.status === 'loading') return { status: 'loading' };
  if (preview.status === 'failed') return { status: 'failed', message: preview.message };
  const { firstRemovedPromptId, filesStatus, files } = preview.output;
  const target = userItemIndex(items, targetPromptId);
  const first = userItemIndex(items, firstRemovedPromptId);
  if (first === -1 || first > target) return { status: 'failed', message: null };
  return {
    status: 'ready',
    firstRemovedPromptId,
    discardedTurns: items.slice(first).filter(isRewindEligibleUserItem).length,
    promptsBeforeTarget: items.slice(first, target).filter((item) => item.kind === 'user').length,
    filesStatus,
    files,
  };
}

/** What Enter does in the strip: nothing until the extent is known, and a new check once one failed. */
export function rewindEnterAction(view: RewindPreviewView): 'confirm' | 'retry' | null {
  if (view.status === 'loading') return null;
  return view.status === 'ready' ? 'confirm' : 'retry';
}
