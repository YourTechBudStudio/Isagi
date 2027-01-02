import type { ComposerOptionApplies, ToolCategoryWire } from '@isagi/shared/contracts';

// Copy for the Chat UI (an agent pane's `gui` interface): its pane screens, transcript, composer
// and footer controls, plus the error-code copy its actions map to. Working chrome stays plain and
// dry; a little voice is allowed in tooltips and the empty transcript.

/** What a pane screen says while the pane cannot talk to its agent. */
export const chatScreenCopy = {
  starting: {
    title: (name: string) => `Starting ${name}`,
    body: 'Resuming this conversation.',
    status: 'Starting…',
  },
  relaunching: {
    title: (name: string) => `Relaunching ${name}`,
    body: 'Isagi restarted, so this pane is picking the conversation up where it left off.',
    status: 'Relaunching…',
  },
  reconnecting: {
    title: (name: string) => `Reconnecting to ${name}`,
    body: (name: string) =>
      `The connection to the runtime dropped. ${name} keeps working, and everything it does will be here when this reconnects.`,
    attempt: (attempt: number) => `attempt ${attempt}`,
    retryingIn: (seconds: number) => `retrying in ${seconds}s`,
    retrying: 'retrying…',
    retryNow: 'Retry now',
    status: 'Reconnecting…',
  },
  faulted: {
    title: (name: string) => `${name} stopped unexpectedly`,
    body: 'The agent process exited while this pane was open. Reconnect starts it again and resumes this conversation.',
    reconnect: 'Reconnect',
    switchToTerminal: 'Switch to terminal',
    status: 'Stopped unexpectedly',
    /** A fault the runtime reported without a code of its own. */
    unknownCode: 'sdk_session_faulted',
    /** Client failed to decode a frame from a live runtime stream (e.g. version skew). */
    malformed: {
      title: (name: string) => `Couldn't read ${name}'s stream`,
      body: 'The runtime sent an update this pane could not decode, usually because the app and runtime are out of sync. Retry checks the stream again without stopping the agent — if it keeps happening, restart Isagi or switch to terminal.',
      reconnect: 'Retry stream',
      status: 'Stream unreadable',
    },
  },
  voice: {
    title: "Fluidcast couldn't start",
    body: (name: string) =>
      `${name} is still running in this pane, and nothing was lost. Back to chat returns to it instantly.`,
    retryVoice: 'Retry voice',
    backToChat: 'Back to chat',
    status: "Fluidcast couldn't start",
  },
  /** The "Kept for you" card, where the composer was. */
  kept: {
    head: (when: string) => `Kept for you · ${when}`,
    whenVoice: 'when you go back to chat',
    whenFaulted: (name: string) => `once ${name} is back`,
    whenReconnecting: 'as soon as this reconnects',
    unsent: 'Unsent',
    sendsAutomatically: 'sends automatically',
    /** A send the runtime refused: it never goes again on its own. */
    failed: 'Not sent',
    keepAsDraft: 'Keep as draft',
    draft: 'Draft',
    backInComposer: 'back in the composer',
    images: (count: number) => `${count} image${count === 1 ? '' : 's'}`,
  },
} as const;

/** `Explored · Skills · Writes · Commands`: [while running, once settled]. */
export const toolCategoryLabels: Readonly<Record<ToolCategoryWire, readonly [string, string]>> = {
  explore: ['Exploring', 'Explored'],
  skill: ['Loading skill', 'Skills'],
  write: ['Writing', 'Writes'],
  cmd: ['Running', 'Commands'],
};

export interface ChatEmptyPrompt {
  readonly title: string;
  readonly aside: (harnessName: string) => string;
}

/**
 * Empty Chat UI greetings: warm, plain Sora headline paired with a deadpan monospace whisper.
 * Empty states are one of the few places Isagi keeps dry humour; working chrome stays straight.
 */
export const chatEmptyPrompts: readonly [ChatEmptyPrompt, ...ChatEmptyPrompt[]] = [
  {
    title: 'What would you like to build today?',
    aside: (name) => `// ${name} is awake; the blank screen is on you`,
  },
  {
    title: "What broke, or what's next?",
    aside: (name) => `// either way, ${name} won't judge the git log`,
  },
  {
    title: 'Fresh pane. Clean slate.',
    aside: (name) => `// ${name} is listening; the history stays with this pane`,
  },
  {
    title: "What's on the bench?",
    aside: () => '// type / to stack skills, or just start',
  },
  {
    title: 'Say the word.',
    aside: (name) => `// ${name} is idle and mildly overqualified for an empty pane`,
  },
  {
    title: 'Ready when you are.',
    aside: (name) => `// no small talk required — ${name} skips straight to the diff`,
  },
];

/** Deterministic per-session pick so a fresh pane keeps one greeting across redraws and reconnects. */
export function chatEmptyPrompt(seed: number): ChatEmptyPrompt {
  const index = Math.abs(Math.trunc(seed)) % chatEmptyPrompts.length;
  return chatEmptyPrompts[index] ?? chatEmptyPrompts[0];
}

export interface BackgroundActivityCounts {
  readonly shell: number;
  readonly subagent: number;
  readonly workflow: number;
  readonly other: number;
}

/** Formats a compact relative age (`just now`, `3m ago`, `2h ago`, `yesterday`, `4d ago`). */
export function formatRelativeAge(timestamp: number | string, nowMs: number): string {
  const parsed = typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp;
  if (!Number.isFinite(parsed) || parsed <= 0) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return 'yesterday';
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(parsed).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function joinActivityParts(parts: readonly string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0]!;
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

export const chatTranscriptCopy = {
  thinking: 'Thinking…',
  thinkingVerbs: [
    'Rubber-ducking…',
    'Yak shaving…',
    'Bikeshedding…',
    'Spelunking…',
    'Reticulating splines…',
    'Squinting at the diff…',
    'Grepping the void…',
    'Herding worktrees…',
    'Cherry-picking thoughts…',
    'Rebasing feelings…',
    'Consulting the man pages…',
    'Pretending to read the docs…',
    'Overthinking it…',
    'Marinating…',
    'Noodling…',
    'Percolating…',
    'Untangling…',
    'Mulling…',
  ] as readonly [string, ...string[]],
  compacting: 'Compacting context…',
  compactingVerbs: [
    'Compacting context…',
    'Squashing the history…',
    'Vacuum-sealing the thread…',
    'Folding the context…',
    'Trimming the lore…',
    'Distilling the plot…',
    'Squeezing tokens…',
    'Packing light…',
    'Zipping up loose ends…',
    'Marie Kondo-ing the thread…',
  ] as readonly [string, ...string[]],
  writingReply: 'Writing reply…',
  interruptHint: 'esc to interrupt',
  backgroundRunning: {
    label: (input: {
      readonly count: number;
      readonly title: string | null;
      readonly byKind: BackgroundActivityCounts;
    }): string => {
      const { count, title, byKind } = input;
      const parts: string[] = [];
      if (byKind.shell > 0) {
        parts.push(`${byKind.shell} ${byKind.shell === 1 ? 'command' : 'commands'}`);
      }
      if (byKind.subagent > 0) {
        parts.push(`${byKind.subagent} ${byKind.subagent === 1 ? 'agent' : 'agents'}`);
      }
      if (byKind.workflow > 0) {
        parts.push(`${byKind.workflow} ${byKind.workflow === 1 ? 'workflow' : 'workflows'}`);
      }
      if (byKind.other > 0) {
        parts.push(`${byKind.other} ${byKind.other === 1 ? 'background job' : 'background jobs'}`);
      }
      const summary = joinActivityParts(parts);
      if (count === 1 && title !== null && title.trim() !== '') {
        return `Waiting on ${summary} · ${title}…`;
      }
      return `Waiting on ${summary}…`;
    },
  },
  toolRunning: (summary: string) => `Running · ${summary}`,
  sending: 'sending…',
  keepAsDraft: 'Keep as draft',
  skippedPrompt: 'skipped',
  pastedImage: 'Pasted image',
  live: 'live',
  failed: (count: number) => `${count} failed`,
  toolDetail: {
    command: 'command',
    stdout: 'stdout',
    stderr: 'stderr',
    exit: (code: number) => `exit ${code}`,
    output: 'output',
    diff: 'diff',
    input: 'input',
    truncated: '… truncated',
  },
  turnEnd: {
    usage_limit: (resets: string | null) =>
      resets === null ? 'Usage limit reached' : `Usage limit reached · resets ${resets}`,
    api_error: 'The model API returned an error',
    interrupted: 'Interrupted',
    error: 'The turn ended with an error',
  },
  interactionResolved: {
    approval: { approved: 'Approved', denied: 'Denied' },
    answered: 'Answered',
    cancelled: 'Cancelled',
    skipped: 'Skipped',
    aborted: 'Cancelled when the turn ended',
    revised: 'Sent back for revision',
  },
  planApproved: (modeLabel: string) => `Plan approved · building in ${modeLabel}`,
  planCard: { label: 'Plan', show: 'Show the plan', hide: 'Hide the plan' },
  restartDivider: (name: string, time: string) =>
    `Isagi restarted · ${name} relaunched and resumed this conversation · ${time}`,
} as const;

const nothingToCompact = 'Nothing to compact yet.';

/**
 * What a runtime `Notice` says to the user, by its code. The runtime's own `text` carries raw
 * failure detail, so it is shown beneath as the diagnostic, never as the line itself. A mode or
 * model name comes from the session's settings and capabilities, not from the runtime's string.
 */
export const noticeCopy = {
  approval_mode_refused: (harness: string, runningIn: string | null) =>
    runningIn === null
      ? `${harness} didn't take that approval mode.`
      : `${harness} didn't take that approval mode · running in ${runningIn}`,
  relaunched_bypass: (harness: string) => `${harness} relaunched to change its approval mode.`,
  option_fallback: (harness: string) =>
    `${harness} didn't offer a starting option you chose · using its default.`,
  set_model_failed: (harness: string) => `${harness} didn't switch models.`,
  set_effort_failed: (harness: string) => `${harness} didn't change its reasoning effort.`,
  AntigravityPromptRejected: (harness: string) => `${harness} couldn't run that message.`,
  AntigravityPromptFailed: (harness: string) => `${harness} couldn't run that message.`,
  compaction_interrupted: () => 'Compaction stopped. Nothing changed.',
  compaction_failed: (harness: string) =>
    `${harness} couldn't compact this conversation. Nothing changed.`,
  compaction_nothing_to_compact: () => nothingToCompact,
  /** A warning code this client has no line for. */
  fallback: (harness: string) => `${harness} reported a problem.`,
  /** An informational code this client has no line for. */
  fallbackInfo: (harness: string) => `${harness} sent an update.`,
} as const;

/** Why rewind and `/resume` wait while the chat itself is idle. */
export const swarmWorkingCopy =
  'Agents in the swarm are still working. Stop the swarm or wait for them to finish.';

/** A finished compaction's line in the transcript. */
export const compactionCopy = {
  done: (auto: boolean) => (auto ? 'Auto-compacted' : 'Compacted'),
  noSmaller: (auto: boolean) => `${auto ? 'Auto-compacted' : 'Compacted'}, but no smaller`,
  from: (size: string) => `from ${size}`,
  asked: (instructions: string) => `asked to keep: ${instructions}`,
  before: 'Before',
  after: 'After',
  trayLabel: (when: string, size: string) => `${when} compacting: ${size} tokens`,
  tryAgain: 'Try again',
  /** Beside a stopped compaction, while messages queued behind it still wait. */
  stillQueued: (count: number) =>
    count === 1
      ? 'Your queued message is still waiting to be sent.'
      : `Your ${count} queued messages are still waiting to be sent.`,
} as const;

/** The panel `/context`, `/usage` and `/compact` open above the composer. Status text: no jokes. */
export const peekCopy = {
  context: {
    command: '/context',
    label: 'Context window',
    /** Follows the token count, which is set apart from it: `166k` `(42%) used`. */
    usedShare: (percent: string) => `(${percent}) used`,
    window: (max: string) => `${max} window`,
    unknown: "Context size isn't available right now.",
    tray: (used: string, max: string) =>
      `Context window: ${used} of ${max} tokens used, one tile per percent`,
    trayUsed: (used: string) => `Context window: ${used} tokens used`,
    trayUnknown: 'Context window, size not reported',
    autoCompact: (percent: number) => `Auto-compact starts at ${percent}%`,
    compactNow: 'Compact now',
    starting: 'Starting…',
    groups: {
      system: 'System prompt',
      tools: 'Tools',
      memory: 'Memory files',
      conversation: 'Conversation',
      summary: 'Summary',
      fixed: 'Fixed context',
      other: 'Other',
      used: 'In use',
    },
  },
  compact: {
    command: '/compact',
    label: 'Compacting',
    running: 'Compacting the conversation',
    why: (keepsFixedParts: boolean) =>
      `The conversation becomes a summary.${
        keepsFixedParts ? ' System prompt, tools and memory stay.' : ''
      } Messages you send now wait until it's done.`,
    asked: 'asked to keep:',
    escHint: 'esc to interrupt',
    doneIn: (duration: string) => `done in ${duration}`,
    done: 'done',
    back: (size: string) => `${size} back`,
    noSmaller: 'no smaller than before',
    beforeSize: 'before compacting',
    afterSize: 'after compacting',
    summary: (size: string | null) =>
      size === null
        ? 'The conversation above is now a summary.'
        : `The conversation above is now a ${size} summary.`,
    sizeLater: (harness: string) =>
      `Compacted. ${harness} reports the new size with your next message.`,
    announceRunning: 'Compacting the conversation.',
  },
  usage: {
    command: '/usage',
    label: 'Plan limits',
    plan: (label: string) => `${label} plan`,
    sessionCost: (cost: string) => `${cost} this session`,
    tokens: (input: string, output: string) => `${input} tokens in · ${output} out`,
    cached: (percent: number) => `${percent}% cached`,
    noLimits: (harness: string) => `${harness} doesn't report plan limits.`,
    costEstimate: 'The cost is an estimate, not a bill.',
    nothingYet: 'No usage reported yet.',
  },
  escKey: 'esc',
  keep: 'Keep in chat',
  asOf: (time: string) => `as of ${time}`,
} as const;

/** The composer: placeholders, the Send/Steer/Queue/Skip button, the `/` menu, image chips. */
export const composerCopy = {
  placeholder: {
    idle: (name: string) => `Ask ${name}, or type / to stack skills…`,
    plan: (name: string) => `Plan with ${name}; nothing runs until you approve…`,
    steer: 'Nudge mid-flight, or hold ⌘/Ctrl to queue…',
    queue: 'Queued for after this turn finishes…',
    approval: 'Type to skip the approval and send something else…',
    question: 'Type to skip these questions and send something else…',
    planReview: 'Type what to change and the plan goes back for revision…',
  },
  send: {
    send: { label: 'Send message', tip: 'Send (↵) · ship it' },
    stop: { label: 'Stop agent', tip: 'Stop · interrupt turn' },
    steer: {
      label: 'Steer agent',
      tip: 'Steer (↵) · nudge mid-flight (hold ⌘/Ctrl to queue)',
    },
    queue: { label: 'Queue message', tip: 'Queue (⌘↵) · get in line behind this turn' },
    skip: {
      label: 'Skip prompt and send',
      tip: 'Skip & send (↵) · dismiss the prompt and send this instead',
    },
    queueOnly: (name: string) =>
      `Queue (↵) · ${name} can't take a message mid-turn, so this waits for the turn to end`,
    removeToSend: (filename: string) => `Remove ${filename} to send`,
    waitingForUpload: 'Waiting for the image to upload',
    resetting: 'Starting a fresh conversation…',
    resuming: 'Resuming session…',
  },
  slash: {
    new: { name: '/new', description: 'Clear this chat and start a fresh conversation' },
    clear: { name: '/clear', description: 'Alias for /new — clear this chat and start fresh' },
    compact: { name: '/compact', description: 'Compact conversation context to free up space' },
    model: { name: '/model', description: 'Open the model and reasoning selector' },
    usage: { name: '/usage', description: 'Show how much of your plan limits is used' },
    context: { name: '/context', description: 'Show what is filling the context window' },
    plan: { name: '/plan', description: 'Toggle Plan: research and propose, nothing runs' },
    resume: { name: '/resume', description: 'Clear this pane and resume an existing session' },
    delete: { name: '/delete', description: 'Close this pane' },
  },
  compact: {
    unsupported: (harness: string) => `${harness} doesn't support /compact.`,
    instructionsUnsupported: (harness: string) =>
      `${harness} doesn't accept instructions for /compact. Run /compact on its own.`,
    emptySession: nothingToCompact,
  },
  swarmBoard: {
    noSwarm: 'No swarm in this chat yet. Start one with /swarm and a task.',
  },
  slashSections: {
    commands: 'Commands',
    skills: 'Skills',
  },
  resume: {
    label: 'Resume session',
    searchPlaceholder: (harnessName: string) => `Filter ${harnessName} sessions in this worktree…`,
    sectionHeading: 'Sessions in this worktree',
    loading: (harnessName: string) => `Scanning ${harnessName} sessions in this worktree…`,
    loadingWhisper: '// skipping sessions already open elsewhere',
    empty: (harnessName: string) => `No other idle ${harnessName} sessions in this worktree.`,
    emptyWhisper: '// active sessions and other worktrees stay hidden here',
    noMatch: (query: string) => `No sessions match "${query}".`,
    busyTitle: 'Wait for the current turn to finish',
    busyBody: (harnessName: string) =>
      `Interrupt or let ${harnessName} settle before switching this pane to another session.`,
    swarmTitle: 'The swarm is still working',
    swarmBody: swarmWorkingCopy,
    resuming: 'Resuming session…',
    footerWhisper: '// clears this pane · previous session stays on disk',
    scopeTag: 'this worktree',
    listErrorForCode: (code: string | null, harnessName: string): string => {
      switch (code) {
        case 'gui_resume_unsupported':
          return `${harnessName} does not support resuming sessions from GUI chat.`;
        case 'gui_resume_listing_unavailable':
          return `Could not verify active ${harnessName} sessions right now.`;
        default:
          return `Could not load ${harnessName} sessions for this worktree.`;
      }
    },
    resumeErrorForCode: (code: string | null, harnessName: string): string => {
      switch (code) {
        case 'gui_session_busy':
          return `Wait for ${harnessName} to finish its current turn and background work before switching sessions.`;
        case 'gui_action_failed':
          return "Couldn't check the session before switching. Nothing changed.";
        case 'gui_resume_session_in_use':
          return 'That session is already open in another pane or terminal.';
        case 'gui_resume_session_not_found':
          return 'That session could not be found in this worktree anymore.';
        case 'gui_resume_unsupported':
          return `${harnessName} does not support resuming sessions from GUI chat.`;
        case 'gui_resume_listing_unavailable':
          return `Could not verify whether that ${harnessName} session is active elsewhere.`;
        case 'agent_interaction_changed':
          return 'This pane changed controllers while the picker was open. Reopen /resume to try again.';
        default:
          return 'Could not resume that session.';
      }
    },
  },
  image: {
    remove: (filename: string) => `Remove ${filename}`,
    uploading: 'uploading…',
    tooLarge: (size: string) => `${size} · over the 10 MB limit`,
    invalid: 'not a png, jpeg, webp or gif',
    failed: "upload didn't finish; remove it and paste again",
    fallbackName: 'pasted-image.png',
  },
} as const;

/** When a composer option takes effect, as a short tag; the picker header reuses it. */
const applyTag = (applies: ComposerOptionApplies) =>
  applies === 'now'
    ? 'applies now'
    : applies === 'next-turn'
      ? 'next turn'
      : 'relaunches when idle';

/** The footer: Model · Reasoning, the harness's option pickers and the Context Ring. */
export const composerControlsCopy = {
  model: {
    dialogLabel: 'Model and reasoning selector',
    search: 'Search models…',
    reasoning: 'Reasoning',
    noModel: 'Default model',
    noEffort: 'Default',
    noModels: 'No models reported yet.',
    effortShortcutTitle: 'Shift+↑ / Shift+↓ in composer to cycle effort',
  },
  /** An option picker's chrome; its title and option names are the harness's own words. */
  mode: {
    applies: (name: string, applies: ComposerOptionApplies) => `${name} · ${applyTag(applies)}`,
    defaultTag: 'default',
    pendingTag: 'pending',
    applyTag,
    unavailable: (reason: string | null) =>
      reason === null ? 'Unavailable' : `Unavailable · ${reason}`,
    /** When a picked option takes over, beside the pill while it is pending. */
    whisper: (applies: ComposerOptionApplies, busy: boolean, swarmWorking = false) => {
      if (applies !== 'relaunch') return 'next turn';
      if (busy) return 'after this turn · relaunch';
      return swarmWorking ? 'when the swarm is quiet · relaunch' : 'relaunching…';
    },
    /** When a `/plan` toggle takes over next turn, beside the mode pill while it is pending. */
    planWhisper: (nextPlan: boolean) => (nextPlan ? 'Plan next turn' : 'Plan off next turn'),
    planDims: (label: string) => `Plan is on; ${label} resumes when you approve a plan`,
    harnessDefault: 'Harness default',
  },
  context: {
    title: 'Context window usage',
    dialogLabel: 'Context window breakdown',
    head: 'Context Window',
    session: 'Session',
    cached: (rate: number) => `${Math.round(rate * 100)}% cached`,
  },
} as const;

/** Copy for an agent pane's GUI ↔ TUI switch. Switching is silent: the pane changing is the feedback. */
export const chatToggleCopy = {
  toTerminal: 'Switch to terminal',
  toGui: 'Switch to Chat UI',
  paletteLabel: 'Switch active pane between terminal and Chat UI',
  notAnAgentPane: "The active pane isn't an agent, so there's no Chat UI to switch to.",
  unsupported: "This agent's harness has no Chat UI, so it stays in the terminal.",
  inVoice: 'This pane is in Fluidcast. Leave voice first, then switch interfaces.',
} as const;

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** The approval, question and plan shelf inside the deck. */
export const interactionShelfCopy = {
  collapse: 'Collapse ▾',
  collapseTitle: 'Collapse to read chat',
  expand: 'Expand ▴',
  approval: {
    head: (title: string) => `Needs approval · ${title}`,
    collapsed: 'Needs approval',
    /** The same, asked by a swarm agent instead of the chat's own agent. */
    agentHead: (agent: string, title: string) => `@${agent} needs approval · ${title}`,
    agentCommand: (agent: string) => `@${agent} wants to run a command`,
    agentEdit: (agent: string) => `@${agent} wants to edit a file`,
    agentWrite: (agent: string) => `@${agent} wants to write a file`,
    agentCollapsed: (agent: string) => `@${agent} needs approval`,
    moreRequests: (count: number) => plural(count, 'more request'),
    /** What an edit or write preview leaves out past its limit. */
    moreChanged: (count: number) => `… ${plural(count, 'more changed line')}`,
    moreLines: (count: number) => `… ${plural(count, 'more line')}`,
  },
  question: {
    collapsed: (answered: number, total: number) => `Questions (${answered}/${total} answered)`,
    readyToSubmit: 'Ready to submit',
    submitTab: 'Submit',
    submit: 'Submit answers',
    cancel: 'Cancel',
    allAnswered: 'All answered · ready',
    answeredCount: (answered: number, total: number) => `${answered}/${total} answered`,
    unanswered: 'Unanswered —',
    answerNow: 'answer now',
    recommended: 'Recommended',
    otherSingle: 'Type something else… (Enter to save)',
    otherMulti: 'Add custom item… (Enter)',
    freeTextPlaceholder: 'Type your answer…',
    show: 'Show',
    hide: 'Hide',
    secretMask: '••••••••••••',
    secretHint: 'Masked secret input · ',
    freeTextHint: 'Enter to save & continue · ←/→ tabs',
    multilineHint: (mod: string) => `Enter for a new line · ${mod}↵ to save & continue`,
    /** A lone question: no tabs, answering it submits. */
    collapsedOne: 'Question',
    directSubmit: 'Submit',
    otherSingleDirect: 'Type something else… (Enter to submit)',
    directTextHint: 'Enter to submit',
    multilineDirectHint: (mod: string) => `Enter for a new line · ${mod}↵ to submit`,
    directSingleHint: (count: number, custom: boolean) =>
      `1–${count} answer${custom ? ` · ${count + 1} custom` : ''}`,
    directMultiHint: (count: number) => `1–${count} toggle · Enter to submit`,
    leftBlank: 'Optional, left blank —',
    saveAndContinue: 'Save & Continue →',
    continue: 'Continue →',
    multiHint: (count: number) => `1–${count} toggle · Enter/Continue when done`,
    singleHint: (count: number, custom: boolean) =>
      `1–${count} select${custom ? ` · ${count + 1} custom` : ''} · ←/→ tabs`,
  },
  plan: {
    head: 'Plan ready · approve to build',
    collapsed: 'Plan ready',
    open: 'Open plan',
    build: (mode: string) => `Build in ${mode}`,
    requestChanges: 'Request changes',
    requestHint: 'type what to change below',
    sectionSteps: (steps: number) => plural(steps, 'step'),
    meta: (sections: number, steps: number, files: number, minutes: number) =>
      `${plural(sections, 'section')} · ${plural(steps, 'step')} · ${plural(files, 'file')} · ~${minutes} min read`,
  },
  failed: (message: string) => `Couldn't send that answer: ${message}`,
} as const;

/** The collapsible task checklist docked on the composer's top edge. */
export const checklistCopy = {
  states: {
    done: 'Done',
    in_progress: 'In progress',
    pending: 'Pending',
    skipped: 'Skipped',
    failed: 'Failed',
  },
} as const;

export const todoStripCopy = {
  label: 'Tasks',
  allDone: 'All tasks complete',
  dismiss: 'Dismiss tasks',
} as const;

export const queueStripCopy = {
  label: (count: number) => `${count} queued`,
  paused: 'paused',
  sendNext: 'Send next',
  edit: 'Edit queued message',
  remove: 'Remove from queue',
  save: 'Save',
  cancel: 'Cancel',
} as const;

/** The full-pane plan reader and the approved-plan strip. */
export const planReaderCopy = {
  label: 'Plan',
  close: 'Close plan',
  keys: { sections: 'sections', back: 'back' },
  outline: 'Outline',
  files: 'Files',
  approved: (mode: string, version: number) =>
    `Approved · building in ${mode}${version > 1 ? ` · v${version}` : ''}`,
  approvedWhisper: '// kept for this session; a new session starts without it',
  closeButton: 'Close',
  feedbackPlaceholder: (name: string) =>
    `What should ${name} change? Section numbers help, e.g. "3: also cover interrupts".`,
  sendBack: 'Send back for revision',
  cancel: 'Cancel',
  strip: {
    title: (name: string) => `Approved plan for this ${name} session · open to read it`,
    label: (version: number) => `Plan${version > 1 ? ` v${version}` : ''}`,
    building: (mode: string) => `building in ${mode}`,
    approved: (mode: string) => `approved · ${mode}`,
    open: 'Open',
  },
} as const;

/** Spawn rows, the Overview and the right sidebar. */
export const activityCopy = {
  kind: {
    subagent: 'Sub-agent',
    workflow: 'Workflow',
    shell: 'Shell',
  },
  status: {
    running: 'running',
    completed: 'done',
    failed: 'failed',
    stopped: 'stopped',
  },
  time: {
    title: 'Time spent working',
    atLeast: (time: string) => `at least ${time}`,
    atLeastTitle:
      'It was cut off, or part of its work was never timed. It worked at least this long.',
  },
  overview: {
    label: 'Pane activity overview',
    title: 'Overview',
    hide: 'Hide overview',
    open: (active: number, total: number) =>
      total === 0
        ? 'Open Overview'
        : active > 0
          ? `Open Overview (${active} active · ${total} total)`
          : `Open Overview (${plural(total, 'item')})`,
    empty: 'No background activity yet…',
    finished: 'Finished',
    live: (count: number) => `${count} live`,
    failed: (count: number) => `${count} failed`,
    groups: {
      subagent: 'Sub-agents',
      workflow: 'Dynamic Workflow',
      shell: 'Background Shells',
    },
    artifacts: 'Artifacts',
  },
  sidebar: {
    label: 'Activity sidebar',
    close: 'Close (Esc)',
    resize: 'Drag to resize',
    live: 'live',
    ready: 'ready',
    replyPlaceholder: 'Message sub-agent…',
    send: 'Send ↵',
    stop: 'Stop',
    clear: 'Clear',
    clearTitle: 'Clear this view; the full log stays in the session',
    hiddenLines: (count: number) => `${plural(count, 'earlier line')} hidden · show`,
    noStop: 'no stop',
    noStopTitle: (name: string) => `${name} can't stop background commands from outside`,
    actionFailed: (message: string) => `That didn't go through: ${message}`,
    emptyThread: 'Nothing yet.',
    noOutputYet: 'No output yet.',
    noOutput: 'No output.',
    showFullPrompt: 'show full prompt',
    collapsePrompt: 'show less',
  },
  workflow: {
    agents: (count: number) => plural(count, 'agent'),
    tabs: { ledger: 'Ledger', timeline: 'Timeline', script: 'Script' },
    back: (name: string) => `← Back to ${name}`,
    inspect: (label: string) => `Click to inspect ${label}`,
    scriptOnly: (name: string) =>
      `${name} reports the script, not per-agent progress, so there's no ledger or timeline.`,
    noScript: 'No script reported.',
    loading: 'Reading transcript…',
    readFailed: (message: string) => `Couldn't read this agent's transcript: ${message}`,
    noAgents: 'No agents yet.',
    queued: 'queued',
  },
} as const;

/** The swarm's row, panel, agent log and Overview section. */
export const swarmCopy = {
  kind: 'Swarm',
  untitled: 'Untitled swarm',
  status: { live: 'live', idle: 'idle', finished: 'finished', stopped: 'stopped' },
  state: { working: 'working', waiting: 'waiting', removed: 'removed' },
  agentCount: (count: number) => plural(count, 'agent'),
  /** `6 working · 6 waiting`, leaving out zeros. */
  summary: (counts: {
    readonly working: number;
    readonly waiting: number;
    readonly removed: number;
  }) =>
    [
      counts.working > 0 ? `${counts.working} working` : null,
      counts.waiting > 0 ? `${counts.waiting} waiting` : null,
      counts.removed > 0 ? `${counts.removed} removed` : null,
    ]
      .filter((part) => part !== null)
      .join(' · '),
  open: 'Open the swarm',
  openAgent: (name: string) => `Open @${name}'s log`,
  showAgents: 'Show the agents',
  hideAgents: 'Hide the agents',
  /** The chat row's fold line; `rest` names anyone folded who is not a waiting agent. */
  moreWaiting: (count: number) => `${count} more waiting`,
  moreHelpers: (names: readonly string[]) => names.map((name) => `@${name}`).join(', '),
  moreRemoved: (count: number) => `${count} removed`,
  showLess: 'show only working agents',
  agents: 'Agents',
  messages: 'Messages',
  resize: 'Resize agents and messages',
  resizeTitle: 'Drag to resize. Double-click to reset.',
  stopping: 'Stopping…',
  stopTitle: 'Stops every agent. A later message can wake them again.',
  noAgents: 'No agents yet.',
  noMessages: 'Nothing on the board yet.',
  showMessage: 'show all',
  collapseMessage: 'show less',
  back: '← Back to swarm',
  agentKind: 'swarm agent',
  working: 'Working…',
} as const;

export const chatCopy = {
  screen: chatScreenCopy,
  notice: noticeCopy,
  transcript: chatTranscriptCopy,
  composer: composerCopy,
  controls: composerControlsCopy,
  toggle: chatToggleCopy,
} as const;

/**
 * The Chat UI's runtime error codes, as `apiErrorCopy` rows (`errors.ts` spreads them in). A
 * runtime message never becomes this copy; the diagnostic carries it.
 */
export const guiErrorCodeCopy = {
  agent_in_voice_mode: {
    summary: 'This agent is in a Fluidcast voice session. Leave voice to send it a prompt.',
  },
  gui_mode_required: { summary: "This pane isn't in the Chat UI anymore." },
  gui_unavailable: {
    summary: "This agent's harness has no Chat UI.",
    byReason: { harness_unsupported: "This agent's harness has no Chat UI." },
  },
  gui_session_not_live: {
    summary: "The agent isn't connected right now. Your message is kept and sends when it is.",
  },
  gui_session_faulted: { summary: 'The agent stopped. Reconnect starts it again.' },
  gui_session_unreadable: {
    summary: "The Chat UI couldn't read this conversation. The terminal was kept.",
  },
  gui_session_start_failed: {
    summary: "The Chat UI didn't start. The terminal was kept.",
  },
  gui_reset_failed: {
    summary: "Couldn't reset this conversation. Your chat is still here.",
  },
  gui_action_failed: { summary: "The agent didn't take that. Try again." },
  steer_unsupported: {
    summary: "This harness can't take a message mid-turn. Queue it instead.",
  },
  invalid_attachment: { summary: 'Only png, jpeg, webp and gif images can be attached.' },
  attachment_too_large: { summary: 'That image is over the 10 MB limit.' },
  attachment_write_failed: { summary: "Couldn't save that image on the runtime." },
  attachment_not_found: {
    summary: "That image isn't on the runtime anymore. Remove it and paste it again.",
  },
  invalid_interaction_response: { summary: "That answer doesn't fit the question asked." },
  interaction_not_found: { summary: 'That prompt was already answered or has gone.' },
  invalid_gui_setting: { summary: "That setting isn't one this agent offers." },
  option_unavailable: { summary: "That option isn't available for this agent." },
  plan_unsupported: { summary: "This agent doesn't support Plan." },
  gui_rewind_refused: { summary: "Couldn't rewind this conversation." },
} as const;

export const chatMessageActionsCopy = {
  copyMessage: 'Copy message',
  copyResponse: 'Copy response',
  copyCode: 'Copy code',
  copied: 'Copied',
  editFromHere: 'Edit from here',
  editUnavailableWhileBusy: 'Available when chat is idle',
  workedFor: (duration: string) => `Worked for ${duration}`,
  time: {
    todayAt: (time: string) => `today at ${time}`,
    yesterdayAt: (time: string) => `yesterday at ${time}`,
    dateAt: (date: string, time: string) => `${date} at ${time}`,
  },
} as const;

/** Documents and pages an agent reply points to: chips under the reply and the sidebar viewer. */
export const artifactCopy = {
  /** The live page's toolbar. */
  back: 'Back',
  reload: 'Reload',
  openInNewSurface: 'Open in new surface',
  badge: { md: 'md', html: 'html', url: 'url' },
  chipTitle: (location: string) => `Open ${location}`,
  more: (count: number) => `+${count} more`,
  fewer: 'Show fewer',
  stripLabel: 'Artifacts in this reply',
  viewLabel: 'View',
  rendered: 'Rendered',
  raw: 'Raw',
  refresh: 'Refresh',
  copyPath: 'Copy path',
  copyUrl: 'Copy URL',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Copy failed',
  loading: 'Loading…',
  missing: {
    fileTitle: 'File no longer exists',
    fileBody:
      'Nothing is at that path now. It was likely moved or deleted since the reply mentioned it.',
    urlTitle: 'Page no longer exists',
    urlBody: 'The address answers "not found" now.',
    action: 'Check again',
  },
  tooLarge: {
    title: 'Too large to show',
    body: (limit: string) => `Anything over ${limit} stays out of the viewer.`,
  },
  unreadable: {
    title: "Couldn't read it",
    reasons: {
      unsupported_format: "It isn't Markdown or HTML anymore.",
      read_failed: 'Reading the file failed.',
      fetch_failed: "The page didn't answer with something to show.",
      timeout: 'The page took too long to answer.',
    },
    action: 'Retry',
  },
  failed: {
    title: "Couldn't load it",
    body: (message: string) => message,
    action: 'Retry',
  },
} as const;

export const chatRewindCopy = {
  cutLine: 'returns to composer',
  tag: (index: number, total: number) => `REWIND · ${index}/${total}`,
  headline: (turns: number) =>
    `Discard ${turns} ${turns === 1 ? 'turn' : 'turns'} and return this prompt to the composer.`,
  checkingExtent: 'Checking what this removes…',
  extentUnknown: "Couldn't check what this removes.",
  checkAgain: 'Check again',
  unansweredRemoved: (prompts: number) =>
    prompts === 1
      ? 'The unanswered prompt before it goes too.'
      : `The ${prompts} unanswered prompts before it go too.`,
  kbdHint: '↑↓←→ step · enter rewind · esc cancel',
  kbdHintRetry: '↑↓←→ step · enter check again · esc cancel',
  checkingFiles: 'Checking file changes…',
  filesEdited: (harnessName: string, count: number) =>
    `${count} ${count === 1 ? 'file' : 'files'} edited by ${harnessName} tools`,
  noFilesEdited: (harnessName: string) => `No tool-edited files from ${harnessName} in this range`,
  filesUnknown: 'File checkpoint diff unavailable for this turn',
  filesKept: 'Files on disk stay untouched',
  cancel: 'Cancel',
  rewindConversation: 'Rewind conversation',
  rewindWithCode: 'Rewind with code',
  rewinding: 'Rewinding…',
  refused: {
    unsupported: "This agent doesn't support rewinding.",
    files_unsupported: "This agent doesn't support reverting files.",
    busy: 'Wait for the current turn, prompts, and background tasks to finish before rewinding.',
    invalid_target: "Couldn't find that message in the session history.",
    legacy_history: "This older thread can't be rewound.",
    ephemeral_session: "Ephemeral threads can't be rewound.",
    files_failed: "Couldn't revert files to that turn. Conversation was left unchanged.",
    provider_failed: 'The agent refused the rewind request.',
  } as const,
} as const;

/** Right-click menu labels for links and artifact chips inside chat replies. */
export const markdownLinkMenuCopy = {
  openLink: 'Open link',
  openInSidePanel: 'Open in side panel',
  openInNewSurface: 'Open in new surface',
  copyLinkAddress: 'Copy link address',
  copyPath: 'Copy path',
  copyLinkText: 'Copy link text',
} as const;

/** Copy for Mermaid diagram blocks inside rendered Markdown. */
export const mermaidDiagramCopy = {
  badge: 'mermaid',
  title: 'Mermaid diagram',
  writing: 'writing diagram…',
  rendering: 'drawing diagram…',
  preview: 'Preview',
  source: 'Source',
  viewSource: 'View source',
  copySource: 'Copy source',
  copyFailed: "Couldn't copy",
  zoomOut: 'Zoom out',
  zoomIn: 'Zoom in',
  fitAll: 'Fit all',
  fullView: 'Full view',
  exitFullView: 'Exit full view',
  closeFullView: 'Close full view',
  toolbarLabel: 'Diagram controls',
  scrollZoomHint: (modifier: string) => `${modifier} + scroll to zoom`,
  fullViewHint: 'Drag to pan · scroll to zoom · Esc to close',
  renderFailedLabel: "Couldn't render",
  renderFailedFallback: 'showing source instead.',
  viewportAriaLabel: (inFullView: boolean) =>
    `Mermaid diagram. Drag or use the arrow keys to pan, plus and minus to zoom, 0 to fit, F ${inFullView ? 'to exit full view' : 'for full view'}.`,
} as const;
