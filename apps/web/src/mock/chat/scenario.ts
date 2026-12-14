// Throwaway scenario state for the /__mock/chat review page (Issue #108). A pure reducer plus a
// timeline helper replaying the spec's scripted turn; nothing here talks to the runtime.
import { useCallback, useEffect, useReducer, useRef } from 'react';

import {
  QUESTIONS,
  type SlashCommandName,
  replyBlocks,
  replyUnitDelays,
  SPAWN_ITEMS,
  toolSteps,
} from './fixtures.js';

export type Attention = 'idle' | 'working' | 'waiting';

export type TranscriptExtra =
  | {
      readonly kind: 'band';
      readonly id: number;
      readonly tag: 'steered' | 'queued' | null;
      readonly skills: readonly string[];
      readonly text: string;
      readonly images: readonly string[];
    }
  | { readonly kind: 'usage'; readonly id: number }
  | { readonly kind: 'context'; readonly id: number }
  | {
      readonly kind: 'note';
      readonly id: number;
      readonly tone: 'ok' | 'skip' | 'info' | 'warn';
      readonly text: string;
    };

export type Answer = string | readonly string[];

export type Wait =
  | { readonly kind: 'approval'; readonly collapsed: boolean }
  | { readonly kind: 'plan'; readonly collapsed: boolean }
  | {
      readonly kind: 'question';
      readonly collapsed: boolean;
      /** 0..questions.length-1 are question tabs; questions.length is the Submit tab. */
      readonly idx: number;
      readonly answers: Readonly<Record<number, Answer>>;
      readonly secretRevealed: boolean;
    };

export interface ChatState {
  readonly attention: Attention;
  readonly statusLabel: string;
  readonly thinkingSince: number | null;
  readonly toolRun: {
    readonly withError: boolean;
    readonly revealed: number;
    readonly settled: boolean;
  } | null;
  readonly reply: {
    readonly withError: boolean;
    readonly revealed: number;
    readonly done: boolean;
  } | null;
  readonly spawnCount: number;
  readonly extras: readonly TranscriptExtra[];
  readonly wait: Wait | null;
  /** Bumped whenever the deck's one-shot glow sweep should fire. */
  readonly sweep: number;
  readonly nextId: number;
}

export const initialChatState: ChatState = {
  attention: 'working',
  statusLabel: 'Streaming response…',
  thinkingSince: null,
  toolRun: null,
  reply: null,
  spawnCount: 0,
  extras: [],
  wait: null,
  sweep: 0,
  nextId: 1,
};

export type ChatAction =
  | { readonly type: 'setAttention'; readonly attention: Attention }
  | { readonly type: 'replayStart' }
  | { readonly type: 'thinkOnly' }
  | { readonly type: 'thinkStart' }
  | { readonly type: 'toolStep'; readonly withError: boolean }
  | { readonly type: 'spawn' }
  | { readonly type: 'toolsSettle' }
  | { readonly type: 'replyStart'; readonly withError: boolean }
  | { readonly type: 'replyUnit' }
  | { readonly type: 'replyDone' }
  | { readonly type: 'openApproval' }
  | { readonly type: 'openQuestion' }
  | { readonly type: 'openPlan' }
  | { readonly type: 'updateWait'; readonly wait: Wait }
  | { readonly type: 'resolveWait'; readonly summary: string }
  | { readonly type: 'skipWait' }
  | {
      readonly type: 'appendBand';
      readonly tag: 'steered' | 'queued' | null;
      readonly skills: readonly string[];
      readonly text: string;
      readonly images?: readonly string[];
    }
  | { readonly type: 'appendCommand'; readonly command: SlashCommandName }
  | { readonly type: 'appendNote'; readonly tone: 'info' | 'warn'; readonly text: string };

function attentionLabel(attention: Attention): string {
  return attention === 'working'
    ? 'Streaming response…'
    : attention === 'waiting'
      ? 'Needs your decision'
      : 'Idle · sdk';
}

function withAttention(state: ChatState, attention: Attention): ChatState {
  return {
    ...state,
    attention,
    statusLabel: attentionLabel(attention),
    wait: attention === 'waiting' ? state.wait : null,
    sweep: attention === 'idle' ? state.sweep : state.sweep + 1,
  };
}

function append(state: ChatState, extra: TranscriptExtra): ChatState {
  return { ...state, extras: [...state.extras, extra], nextId: state.nextId + 1 };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'setAttention':
      return withAttention(state, action.attention);
    case 'replayStart':
      return {
        ...withAttention(state, 'working'),
        toolRun: null,
        reply: null,
        spawnCount: 0,
        thinkingSince: performance.now(),
        statusLabel: 'Thinking…',
      };
    case 'thinkOnly':
      return {
        ...withAttention(state, 'working'),
        toolRun: null,
        reply: null,
        spawnCount: 0,
        thinkingSince: performance.now(),
        statusLabel: 'Thinking…',
      };
    case 'thinkStart':
      return { ...state, thinkingSince: performance.now(), statusLabel: 'Thinking…' };
    case 'toolStep': {
      const sweep = state.sweep + 1;
      if (!state.toolRun) {
        return {
          ...state,
          sweep,
          thinkingSince: null,
          statusLabel: 'Running tools…',
          toolRun: { withError: action.withError, revealed: 1, settled: false },
        };
      }
      return {
        ...state,
        sweep,
        toolRun: { ...state.toolRun, revealed: state.toolRun.revealed + 1 },
      };
    }
    case 'spawn':
      return { ...state, spawnCount: Math.min(SPAWN_ITEMS.length, state.spawnCount + 1) };
    case 'toolsSettle':
      return state.toolRun
        ? {
            ...state,
            toolRun: { ...state.toolRun, settled: true },
            thinkingSince: performance.now(),
            statusLabel: 'Thinking…',
          }
        : state;
    case 'replyStart':
      return {
        ...withAttention(state, 'working'),
        thinkingSince: null,
        reply: { withError: action.withError, revealed: 0, done: false },
      };
    case 'replyUnit':
      return state.reply
        ? { ...state, reply: { ...state.reply, revealed: state.reply.revealed + 1 } }
        : state;
    case 'replyDone':
      return state.reply
        ? { ...withAttention(state, 'idle'), reply: { ...state.reply, done: true } }
        : state;
    case 'openApproval':
      return {
        ...withAttention({ ...state, wait: { kind: 'approval', collapsed: false } }, 'waiting'),
        statusLabel: 'Needs approval',
      };
    case 'openPlan':
      return {
        ...withAttention({ ...state, wait: { kind: 'plan', collapsed: false } }, 'waiting'),
        statusLabel: 'Plan ready for review',
      };
    case 'appendNote':
      return append(state, {
        kind: 'note',
        id: state.nextId,
        tone: action.tone,
        text: action.text,
      });
    case 'openQuestion':
      return {
        ...withAttention(
          {
            ...state,
            wait: {
              kind: 'question',
              collapsed: false,
              idx: 0,
              answers: {},
              secretRevealed: false,
            },
          },
          'waiting',
        ),
        statusLabel: 'Needs your answers',
      };
    case 'updateWait':
      return { ...state, wait: action.wait };
    case 'resolveWait':
      return withAttention(
        append(
          { ...state, wait: null },
          { kind: 'note', id: state.nextId, tone: 'ok', text: action.summary },
        ),
        'working',
      );
    case 'skipWait':
      return withAttention(
        append(
          { ...state, wait: null },
          { kind: 'note', id: state.nextId, tone: 'skip', text: 'Skipped prompt' },
        ),
        'working',
      );
    case 'appendBand':
      return {
        ...append(state, {
          kind: 'band',
          id: state.nextId,
          tag: action.tag,
          skills: action.skills,
          text: action.text,
          images: action.images ?? [],
        }),
        sweep: state.sweep + 1,
      };
    case 'appendCommand':
      return append(
        append(state, {
          kind: 'band',
          id: state.nextId,
          tag: null,
          skills: [action.command],
          text: '',
          images: [],
        }),
        { kind: action.command === '/usage' ? 'usage' : 'context', id: state.nextId + 1 },
      );
  }
}

/** Schedules scripted actions; scheduling a new script cancels whatever was still pending. */
function useTimeline(dispatch: (action: ChatAction) => void) {
  const timers = useRef<number[]>([]);
  const clear = useCallback(() => {
    timers.current.forEach((timer) => window.clearTimeout(timer));
    timers.current = [];
  }, []);
  useEffect(() => clear, [clear]);
  const schedule = useCallback(
    (steps: readonly (readonly [at: number, action: ChatAction])[]) => {
      steps.forEach(([at, action]) => {
        timers.current.push(window.setTimeout(() => dispatch(action), at));
      });
    },
    [dispatch],
  );
  return { clear, schedule };
}

function markdownScript(withError: boolean, start: number): (readonly [number, ChatAction])[] {
  const script: (readonly [number, ChatAction])[] = [[start, { type: 'replyStart', withError }]];
  let t = start;
  for (const delay of replyUnitDelays(replyBlocks(withError))) {
    t += delay;
    script.push([t, { type: 'replyUnit' }]);
  }
  script.push([t + 420, { type: 'replyDone' }]);
  return script;
}

export function useChatScenario() {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const { clear, schedule } = useTimeline(dispatch);

  const replayTurn = useCallback(
    (withError: boolean) => {
      clear();
      dispatch({ type: 'replayStart' });
      const thinkLead = 950;
      const stepGap = 440;
      const steps = toolSteps(withError);
      const script: (readonly [number, ChatAction])[] = steps.map(
        (_, index) => [thinkLead + index * stepGap, { type: 'toolStep', withError }] as const,
      );
      // Spawns land one by one once the 3-row conveyor is steady, as in the spec.
      SPAWN_ITEMS.forEach((_, index) =>
        script.push([thinkLead + 3 * stepGap + index * 380, { type: 'spawn' }]),
      );
      const toolsDoneAt = thinkLead + steps.length * stepGap + 420;
      script.push([toolsDoneAt, { type: 'toolsSettle' }]);
      script.push(...markdownScript(withError, toolsDoneAt + 850));
      schedule(script);
    },
    [clear, schedule],
  );

  const replayMarkdown = useCallback(() => {
    clear();
    schedule(markdownScript(false, 0));
  }, [clear, schedule]);

  const thinkOnly = useCallback(() => {
    clear();
    dispatch({ type: 'thinkOnly' });
  }, [clear]);

  const setAttention = useCallback(
    (attention: Attention) => {
      clear();
      dispatch({ type: 'setAttention', attention });
    },
    [clear],
  );

  const resolveWait = useCallback(
    (summary: string) => {
      clear();
      dispatch({ type: 'resolveWait', summary });
      schedule([[900, { type: 'setAttention', attention: 'idle' }]]);
    },
    [clear, schedule],
  );

  return {
    state,
    dispatch,
    replayTurn,
    replayMarkdown,
    thinkOnly,
    setAttention,
    resolveWait,
    clear,
  };
}

export const QUESTION_COUNT = QUESTIONS.length;
