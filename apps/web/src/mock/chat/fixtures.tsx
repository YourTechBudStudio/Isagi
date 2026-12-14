// Throwaway fixtures for the /__mock/chat review page (Issue #108). Content mirrors the approved
// chat-ui-spec.html so the in-app reproduction can be compared against it line for line.
import type { ReactNode } from 'react';

export type ToolCategory = 'explore' | 'write' | 'cmd';

export const CATEGORY_ORDER: readonly ToolCategory[] = ['explore', 'write', 'cmd'];

/** [live label, settled label] per category, in the odometer's fixed workflow order. */
export const CATEGORY_LABELS: Record<ToolCategory, readonly [string, string]> = {
  explore: ['Exploring', 'Explored'],
  write: ['Writing', 'Writes'],
  cmd: ['Running', 'Commands'],
};

export interface ToolStep {
  readonly cat: ToolCategory;
  readonly verb: string;
  readonly arg: string;
  readonly dur: string;
  readonly err?: boolean;
  readonly detailLabel: string;
  readonly detail: ReactNode;
}

export function toolSteps(withError: boolean): readonly ToolStep[] {
  return [
    {
      cat: 'explore',
      verb: 'Read',
      arg: 'docs/adrs/0007-agent-harness-architecture.md',
      dur: '0.2s',
      detailLabel: 'Output · lines 1–94',
      detail: (
        <pre>
          {
            '# ADR 0007: Agent Harness Architecture\nStatus: Accepted\n\nSeparate the session driver (terminal vs. sdk) from the active controller (chat, fluidcast, workflow) so switching controllers on the same driver never restarts the process.'
          }
        </pre>
      ),
    },
    {
      cat: 'explore',
      verb: 'Grep',
      arg: '"setInteractionMode" in apps/runtime/src',
      dur: '0.3s',
      detailLabel: 'Matches · 3 hits across 2 files',
      detail: (
        <pre>
          {
            'environment/agent-sessions/service.ts:142  async setInteractionMode(paneId, mode)\nenvironment/agent-sessions/interaction.ts:38  export function resolveDriverForMode(mode)\nenvironment/agent-sessions/interaction.ts:64  if (nextDriver !== current.driver) return restart()'
          }
        </pre>
      ),
    },
    {
      cat: 'explore',
      verb: 'Read',
      arg: 'apps/runtime/src/environment/agent-sessions/service.ts',
      dur: '0.3s',
      detailLabel: 'Output · lines 135–176',
      detail: (
        <pre>
          {
            '142  async setInteractionMode(paneId: string, next: InteractionMode) {\n143    const session = this.sessions.get(paneId);\n144    // Currently always tears down the PTY before spawning the SDK worker\n145    return this.restartWithMode(session, next);\n146  }'
          }
        </pre>
      ),
    },
    {
      cat: 'explore',
      verb: 'Glob',
      arg: 'apps/runtime/src/harnesses/*/harness.ts',
      dur: '0.2s',
      detailLabel: 'Matched 5 files',
      detail: (
        <pre>
          {
            'harnesses/claude/harness.ts\nharnesses/codex/harness.ts\nharnesses/antigravity/harness.ts\nharnesses/opencode/harness.ts\nharnesses/pi/harness.ts'
          }
        </pre>
      ),
    },
    {
      cat: 'write',
      verb: 'Edit',
      arg: 'apps/runtime/src/environment/agent-sessions/interaction.ts (+18 −6)',
      dur: '0.3s',
      detailLabel: 'Diff · interaction.ts',
      detail: (
        <pre>
          <span className="diff-del">
            {'- export function canHotSwap(prev: Mode, next: Mode) { return false; }'}
          </span>
          <span className="diff-add">
            {'+ export function canHotSwap(prev: Controller, next: Controller) {'}
          </span>
          <span className="diff-add">
            {'+   return prev.driver === next.driver; // chat ↔ fluidcast on sdk'}
          </span>
          <span className="diff-add">{'+ }'}</span>
        </pre>
      ),
    },
    {
      cat: 'write',
      verb: 'Edit',
      arg: 'apps/runtime/src/environment/agent-sessions/service.ts (+24 −11)',
      dur: '0.4s',
      detailLabel: 'Diff · service.ts',
      detail: (
        <pre>
          <span className="diff-del">{'- return this.restartWithMode(session, next);'}</span>
          <span className="diff-add">{'+ if (canHotSwap(session.controller, next)) {'}</span>
          <span className="diff-add">{'+   return session.worker.attach(next);'}</span>
          <span className="diff-add">{'+ }'}</span>
          <span className="diff-add">{'+ return this.replaceDriverAndResume(session, next);'}</span>
        </pre>
      ),
    },
    {
      cat: 'cmd',
      verb: '$',
      arg: 'pnpm --filter @isagi/runtime typecheck',
      dur: '0.6s',
      detailLabel: 'stdout · exit 0',
      detail: (
        <pre>{'> @isagi/runtime@0.4.0 typecheck\n> tsc --noEmit\n\nNo errors found (0.58s)'}</pre>
      ),
    },
    {
      cat: 'cmd',
      verb: '$',
      arg: 'pnpm --filter @isagi/runtime test interaction.test.ts',
      dur: withError ? 'exit 1' : '14 passed',
      err: withError,
      detailLabel: withError ? 'stderr · exit 1' : 'stdout · 14 passed',
      detail: withError ? (
        <pre style={{ color: 'var(--color-error)' }}>
          {
            'FAIL  src/environment/agent-sessions/interaction.test.ts\n  ✕ preserves monotonic generation across chat → fluidcast swap\n    Expected: 4\n    Received: 3'
          }
        </pre>
      ) : (
        <pre>
          {'PASS  src/environment/agent-sessions/interaction.test.ts\n  ✓ 14 passed (0.41s)'}
        </pre>
      ),
    },
  ];
}

/** One streamed unit of the assistant reply; each lands with the L→R luminous sweep. */
export type ReplyBlock =
  | { readonly kind: 'p'; readonly chunks: readonly ReactNode[] }
  | { readonly kind: 'h3'; readonly text: string }
  | { readonly kind: 'ul'; readonly items: readonly ReactNode[] }
  | {
      readonly kind: 'code';
      readonly file: string;
      readonly lang: string;
      readonly lines: readonly ReactNode[];
    }
  | { readonly kind: 'quote'; readonly text: ReactNode };

const k = (text: string) => <span className="tok-k">{text}</span>;
const f = (text: string) => <span className="tok-f">{text}</span>;

export function replyBlocks(withError: boolean): readonly ReplyBlock[] {
  return [
    {
      kind: 'p',
      chunks: [
        <>
          {withError ? (
            <>
              Hit a test failure in <code>interaction.test.ts</code> (folded into the odometer bar
              above), while{' '}
            </>
          ) : (
            <>
              Found the seam in <code>service.ts</code>.{' '}
            </>
          )}
          Once a pane runs on the <code>sdk</code> driver,
        </>,
        <>
          {' '}
          both the Chat UI and Fluidcast act as interchangeable <strong>controllers</strong> over
          the exact same live worker process.
        </>,
        <> Switching between them never kills the underlying session or drops an in-flight turn.</>,
      ],
    },
    { kind: 'h3', text: 'Handoff invariants' },
    {
      kind: 'ul',
      items: [
        <>
          <strong>Same driver, live swap:</strong> <code>chat ↔ fluidcast</code> detaches one
          controller and attaches the other in place.
        </>,
        <>
          <strong>Driver change, immediate resume:</strong> <code>chat ↔ terminal</code> stops the
          process, reads the native resume plan, and persists the new default to{' '}
          <code>config.yaml</code>.
        </>,
        <>
          <strong>Single writer:</strong> only one controller owns prompt admission at a time,
          guarded by the monotonic <code>generation</code> counter.
        </>,
      ],
    },
    {
      kind: 'code',
      file: 'controller-handoff.ts',
      lang: 'typescript',
      lines: [
        <>
          {k('export async function')} {f('switchController')}(session: Session, next: Controller){' '}
          {'{'}
        </>,
        <>
          {'  '}
          {k('if')} (session.driver === next.driver) {'{'}
        </>,
        <>
          {'    '}
          {k('return')} session.worker.{f('attach')}(next);{' '}
          <span className="tok-c">// zero restart</span>
        </>,
        <>{'  }'}</>,
        <>
          {'  '}
          {k('return')} {f('replaceDriverAndResume')}(session, next);
        </>,
        <>{'}'}</>,
      ],
    },
    {
      kind: 'quote',
      text: (
        <>
          Note: Workflow prompt injection still targets the <code>chat</code> controller on either
          driver — voice mode remains human-driven only.
        </>
      ),
    },
  ];
}

/** Units the stream reveals one at a time, with the gap before each (ms), matching the spec's cadence. */
export function replyUnitDelays(blocks: readonly ReplyBlock[]): readonly number[] {
  const delays: number[] = [];
  for (const block of blocks) {
    switch (block.kind) {
      case 'p':
        block.chunks.forEach((_, index) => delays.push(index === 0 ? 20 : 65));
        break;
      case 'h3':
        delays.push(70);
        break;
      case 'ul':
        block.items.forEach((_, index) => delays.push(index === 0 ? 110 : 70));
        break;
      case 'code':
        block.lines.forEach((_, index) => delays.push(index === 0 ? 120 : 50));
        break;
      case 'quote':
        delays.push(75);
        break;
    }
  }
  return delays;
}

export type SpawnKind = 'agent' | 'wf' | 'shell' | 'file';
export type SpawnGroup =
  | 'Sub-agents'
  | 'Dynamic Workflow'
  | 'Background Shells'
  | 'Files & Artifacts';

export const SPAWN_GROUPS: readonly SpawnGroup[] = [
  'Sub-agents',
  'Dynamic Workflow',
  'Background Shells',
  'Files & Artifacts',
];

export interface SpawnMessage {
  readonly who: 'user' | 'agent';
  readonly text: ReactNode;
}

export interface SpawnItem {
  readonly id: string;
  readonly group: SpawnGroup;
  readonly kind: SpawnKind;
  readonly kindLabel: string;
  readonly title: string;
  readonly status: string;
  readonly running: boolean;
  readonly canReply: boolean;
  readonly liveNote?: string;
  readonly messages?: readonly SpawnMessage[];
  readonly log?: string;
}

export const SPAWN_ITEMS: readonly SpawnItem[] = [
  {
    id: 'agent-sdk',
    group: 'Sub-agents',
    kind: 'agent',
    kindLabel: 'Sub-agent',
    title: 'SDK Driver Researcher',
    status: 'reading codex/sdk/turn.ts · 14s',
    running: true,
    canReply: true,
    liveNote: 'Reading codex/sdk/turn.ts…',
    messages: [
      {
        who: 'user',
        text: 'Check how Claude, Codex, and Antigravity SDK drivers report sub-agent turns.',
      },
      {
        who: 'agent',
        text: (
          <>
            All three drivers already surface child turns: <code>claude</code> via{' '}
            <code>parent_tool_use_id</code> + <code>task_progress</code>, <code>codex</code> via
            child threads on <code>app-server</code>, and <code>antigravity</code> via{' '}
            <code>subagents/*.json</code>.
          </>
        ),
      },
    ],
  },
  {
    id: 'agent-config',
    group: 'Sub-agents',
    kind: 'agent',
    kindLabel: 'Sub-agent',
    title: 'Config Schema Auditor',
    status: 'checking config.yaml · 8s',
    running: true,
    canReply: true,
    liveNote: 'Inspecting apps/runtime/src/config/schema.ts…',
    messages: [
      {
        who: 'user',
        text: 'Verify where per-harness interface defaults (`chat` vs `terminal`) should live in config.yaml.',
      },
      {
        who: 'agent',
        text: (
          <>
            Found <code>{'harnesses.<id>.interface'}</code> as the cleanest key. Existing configs
            without it fall back to the onboarding default.
          </>
        ),
      },
    ],
  },
  {
    id: 'agent-tests',
    group: 'Sub-agents',
    kind: 'agent',
    kindLabel: 'Sub-agent',
    title: 'Test Harness Reviewer',
    status: '12 checks verified · 21s',
    running: false,
    canReply: true,
    messages: [
      { who: 'user', text: 'Audit controller handoff edge cases for race conditions.' },
      {
        who: 'agent',
        text: (
          <>
            Verified monotonic <code>generation</code> guarding across 12 test cases. No
            double-admission race when swapping <code>chat ↔ fluidcast</code> mid-turn.
          </>
        ),
      },
    ],
  },
  {
    id: 'wf-handoff',
    group: 'Dynamic Workflow',
    kind: 'wf',
    kindLabel: 'Workflow',
    title: 'Handoff Verification',
    status: 'Phase 2/3 · 4 parallel',
    running: true,
    canReply: false,
  },
  {
    id: 'shell-vitest',
    group: 'Background Shells',
    kind: 'shell',
    kindLabel: 'Shell',
    title: 'vitest --watch',
    status: '14 passed · watching',
    running: true,
    canReply: false,
    log: '$ pnpm --filter @isagi/runtime test --watch interaction.test.ts\n\n ✓ src/environment/agent-sessions/interaction.test.ts (14 tests) 412ms\n   ✓ preserves worker on chat ↔ fluidcast swap\n   ✓ persists per-harness default to config.yaml\n   ✓ resumes native session on chat → terminal switch\n\n Test Files  1 passed (1)\n      Tests  14 passed (14)\n   Watching  for file changes…',
  },
  {
    id: 'shell-tsc',
    group: 'Background Shells',
    kind: 'shell',
    kindLabel: 'Shell',
    title: 'tsc --noEmit --watch',
    status: '0 errors · watching',
    running: true,
    canReply: false,
    log: '$ pnpm --filter @isagi/runtime typecheck --watch\n\n[17:04:12] Starting compilation in watch mode...\n[17:04:14] Found 0 errors. Watching for file changes.\n[17:04:51] File change detected. Starting incremental compilation...\n[17:04:52] Found 0 errors. Watching for file changes.',
  },
  {
    id: 'file-plan',
    group: 'Files & Artifacts',
    kind: 'file',
    kindLabel: 'Markdown',
    title: 'handoff-plan.md',
    status: '142 lines · artifact',
    running: false,
    canReply: false,
  },
];

export type WorkflowState = 'done' | 'run' | 'queued';

export interface WorkflowAgent {
  readonly id: string;
  readonly title: string;
  readonly state: WorkflowState;
  readonly dur: string;
  readonly startPct: number;
  readonly widthPct: number;
  readonly action: string;
  readonly transcript: ReactNode;
}

export interface WorkflowPhase {
  readonly id: string;
  readonly name: string;
  readonly shape: string;
  readonly state: WorkflowState;
  readonly dur: string;
  readonly pct: number;
  readonly agents: readonly WorkflowAgent[];
}

export const WORKFLOW_PHASES: readonly WorkflowPhase[] = [
  {
    id: 'p1',
    name: 'Phase 1 · Context',
    shape: 'single',
    state: 'done',
    dur: '3.2s',
    pct: 100,
    agents: [
      {
        id: 'wa-adr',
        title: 'Inspect ADR 0007',
        state: 'done',
        dur: '3.2s',
        startPct: 0,
        widthPct: 18,
        action: 'Explored 4 files · extracted driver invariants',
        transcript: (
          <>
            Read <code>docs/adrs/0007-agent-harness-architecture.md</code> and mapped the exact seam
            between session drivers (<code>terminal</code> / <code>sdk</code>) and controllers (
            <code>chat</code> / <code>fluidcast</code>).
          </>
        ),
      },
    ],
  },
  {
    id: 'p2',
    name: 'Phase 2 · Parallel Audit',
    shape: 'parallel ×4',
    state: 'run',
    dur: '15.2s',
    pct: 62,
    agents: [
      {
        id: 'wa-handoff',
        title: 'Driver Handoff',
        state: 'done',
        dur: '8.4s',
        startPct: 18,
        widthPct: 42,
        action: 'Explored 6 · 0 lock races found',
        transcript: (
          <>
            Verified <code>generation</code> monotonicity in <code>service.ts</code>. Swapping{' '}
            <code>chat ↔ fluidcast</code> on an active <code>sdk</code> worker never drops an
            in-flight turn.
          </>
        ),
      },
      {
        id: 'wa-config',
        title: 'Config Persistence',
        state: 'done',
        dur: '6.1s',
        startPct: 18,
        widthPct: 31,
        action: 'Explored 3 · verified config.yaml writer',
        transcript: (
          <>
            Confirmed <code>{'harnesses.<id>.interface'}</code> round-trips cleanly through the YAML
            writer without clobbering user comments.
          </>
        ),
      },
      {
        id: 'wa-subagents',
        title: 'Sub-agent Events',
        state: 'run',
        dur: '15.2s',
        startPct: 18,
        widthPct: 68,
        action: 'reading antigravity/sdk/brain-watch.ts…',
        transcript: (
          <>
            Cross-checking <code>parent_tool_use_id</code> (Claude), child threads (Codex), and{' '}
            <code>subagents/*.json</code> (Antigravity) into one unified event stream…
          </>
        ),
      },
      {
        id: 'wa-quotas',
        title: 'Quota Probes',
        state: 'run',
        dur: '11.8s',
        startPct: 18,
        widthPct: 54,
        action: 'checking agy usage --json buckets…',
        transcript: (
          <>
            Validating multi-bucket quota normalization across Claude (<code>five_hour</code>/
            <code>seven_day</code>), Codex, Antigravity (Gemini + Claude/GPT), and OpenCode Go…
          </>
        ),
      },
    ],
  },
  {
    id: 'p3',
    name: 'Phase 3 · Synthesize',
    shape: 'fan-in',
    state: 'queued',
    dur: 'queued',
    pct: 0,
    agents: [
      {
        id: 'wa-synth',
        title: 'Compile Verification Report',
        state: 'queued',
        dur: 'waiting',
        startPct: 86,
        widthPct: 14,
        action: 'Waiting on 2 parallel agents in Phase 2',
        transcript:
          'Queued — will merge all 4 Phase 2 findings into a single summary once fan-in completes.',
      },
    ],
  },
];

export interface QuestionOption {
  readonly label: string;
  readonly desc: string;
  readonly rec?: boolean;
}

export interface Question {
  readonly tab: string;
  readonly prompt: string;
  readonly multiSelect: boolean;
  readonly allowCustomAnswer: boolean;
  readonly isSecret?: boolean;
  readonly placeholder?: string;
  readonly options: readonly QuestionOption[];
}

export const QUESTIONS: readonly Question[] = [
  {
    tab: 'Switching',
    multiSelect: false,
    allowCustomAnswer: true,
    prompt: 'How should chat ↔ terminal switching handle an in-flight turn?',
    options: [
      {
        label: 'Switch immediately',
        rec: true,
        desc: 'Stop the current driver and resume the native session right away',
      },
      {
        label: 'Ask for confirmation first',
        desc: 'Show a quick guard if a turn is actively streaming',
      },
      {
        label: 'Queue until turn finishes',
        desc: 'Wait for the current response to settle before swapping',
      },
    ],
  },
  {
    tab: 'Harnesses',
    multiSelect: true,
    allowCustomAnswer: true,
    prompt:
      'Which SDK harnesses should be enabled in your default workspace? (Select all that apply)',
    options: [
      { label: 'Claude Code', rec: true, desc: '@anthropic-ai/claude-agent-sdk' },
      { label: 'Codex', desc: 'codex app-server JSON-RPC' },
      { label: 'Antigravity', desc: 'agy acp + brain watcher' },
    ],
  },
  {
    tab: 'Fallback',
    multiSelect: false,
    allowCustomAnswer: false,
    prompt: 'How should terminal-only harnesses behave when Chat UI is the default?',
    options: [
      {
        label: 'Fall back to TUI quietly',
        rec: true,
        desc: 'Launch TUI seamlessly with a subtle indicator',
      },
      { label: 'Warn before opening', desc: 'Show a one-time banner explaining why TUI opened' },
      {
        label: 'Hide from Chat UI picker',
        desc: 'Only list SDK-capable harnesses in Chat UI mode',
      },
    ],
  },
  {
    tab: 'API Key',
    multiSelect: false,
    allowCustomAnswer: true,
    isSecret: true,
    prompt: 'Enter your OpenCode Go token (masked locally, never echoed to transcript):',
    placeholder: 'oc_live_…',
    options: [],
  },
];

export const APPROVAL = {
  title: 'Shell command',
  command: '$ pnpm --filter @isagi/runtime test --run',
  cwd: 'apps/runtime',
  choices: [
    { label: 'Allow once', resolved: 'Allowed once: pnpm test', tone: 'primary' },
    { label: 'Always allow pnpm test', resolved: 'Always allowed: pnpm test', tone: 'plain' },
    { label: 'Deny', resolved: 'Denied: pnpm test', tone: 'deny' },
  ],
} as const;

export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly efforts: readonly { readonly id: EffortLevel; readonly label: string }[];
}

export type EffortLevel = 'low' | 'medium' | 'high' | 'max';

const CLAUDE_EFFORTS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'max', label: 'Max' },
] as const;

export const MODELS: readonly ModelOption[] = [
  { id: 'opus', label: 'Claude Opus 4.6', efforts: CLAUDE_EFFORTS },
  { id: 'sonnet', label: 'Claude Sonnet 4.6', efforts: CLAUDE_EFFORTS },
  { id: 'haiku', label: 'Claude Haiku 4.5', efforts: CLAUDE_EFFORTS },
];

export type ApprovalModeTone = 'safe' | 'caution' | 'plan' | 'danger';

export interface ApprovalModeOption {
  readonly id: string;
  readonly label: string;
  readonly desc: string;
  readonly tone: ApprovalModeTone;
}

/**
 * Claude's modes. The SDK has no call that lists them: the set is `PermissionMode` in the SDK types, the
 * current one arrives on `system/init` and `system/status`, and `setPermissionMode` refuses a mode the
 * account, model or settings don't allow. `bypassPermissions` needs Isagi to launch Claude with
 * `allowDangerouslySkipPermissions: true`, which only permits switching into it; sessions still start in
 * the harness default.
 */
export const APPROVAL_MODES: readonly ApprovalModeOption[] = [
  { id: 'default', label: 'Ask', desc: 'Asks before risky tool use', tone: 'safe' },
  {
    id: 'acceptEdits',
    label: 'Auto-edit',
    desc: 'File edits run without asking; other tools ask',
    tone: 'caution',
  },
  { id: 'plan', label: 'Plan', desc: 'Read-only planning; nothing runs', tone: 'plan' },
  {
    id: 'auto',
    label: 'Auto',
    desc: 'A classifier approves or denies each action',
    tone: 'caution',
  },
  {
    id: 'dontAsk',
    label: "Don't ask",
    desc: 'Never asks; denies anything not pre-approved',
    tone: 'safe',
  },
  {
    id: 'bypassPermissions',
    label: 'Bypass',
    desc: 'Skips every permission check',
    tone: 'danger',
  },
];

/** The mode Claude reported on `system/init`; Isagi starts every session in the harness's own default. */
export const HARNESS_DEFAULT_MODE = 'default';

export const CONTEXT = {
  usedLabel: '48.2k / 200k (24%)',
  pct: 24,
  breakdown: 'Input 11.4k · Cached 34.1k',
  out: 'Out 2.7k',
  autoCompact: '80% (160k)',
  model: 'Claude Opus 4.6',
  sessionCost: '$0.42',
  cacheHit: '84% cached',
  /**
   * Claude's `getContextUsage` reports what fills the window by category; Codex and Antigravity report
   * totals only, so the inline card shows this breakdown only when the harness provides it.
   */
  categories: [
    { id: 'system', label: 'System prompt', tokens: '3.1k', pct: 1.6 },
    { id: 'tools', label: 'Tools & MCP', tokens: '12.4k', pct: 6.2 },
    { id: 'memory', label: 'Memory files', tokens: '1.8k', pct: 0.9 },
    { id: 'skills', label: 'Skills', tokens: '0.9k', pct: 0.4 },
    { id: 'messages', label: 'Messages', tokens: '30.0k', pct: 15 },
  ],
  free: '151.8k',
} as const;

export const SLASH_COMMANDS = [
  { name: '/usage', desc: 'Show model quota limits inline in chat' },
  { name: '/context', desc: 'Show what is filling the context window' },
  { name: '/plan', desc: 'Toggle Plan: research and propose, nothing runs' },
] as const;

export type SlashCommandName = (typeof SLASH_COMMANDS)[number]['name'];

export const SKILLS = [
  { name: '/brainstorming', desc: 'Co-build shared understanding' },
  { name: '/design-system', desc: 'Isagi visual, motion & voice rules' },
  { name: '/isagi-docs', desc: 'Configure Isagi, workflows, and CLI' },
] as const;

export interface QuotaBucket {
  readonly label: string;
  readonly pct: number;
  readonly resets: string;
}

export interface QuotaHarness {
  readonly id: string;
  readonly name: string;
  readonly plan: string;
  readonly pillTitle: string;
  readonly groups: readonly {
    readonly label: string | null;
    readonly buckets: readonly QuotaBucket[];
  }[];
  /** The two windows the bottom-bar pill shows, `5h · 7d`. */
  readonly pill: readonly [number, number];
}

export const QUOTAS: readonly QuotaHarness[] = [
  {
    id: 'claude',
    name: 'Claude',
    plan: 'Max · SDK',
    pillTitle: 'Claude account quotas (5h / 7d)',
    pill: [38, 62],
    groups: [
      {
        label: null,
        buckets: [
          { label: '5-hour window', pct: 38, resets: 'resets 2h 14m' },
          { label: 'Weekly (all models)', pct: 62, resets: 'resets Thu' },
          { label: 'Weekly (Opus)', pct: 44, resets: 'resets Thu' },
        ],
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex',
    plan: 'Pro · app-server',
    pillTitle: 'Codex account quotas (5h / 7d)',
    pill: [14, 41],
    groups: [
      {
        label: null,
        buckets: [
          { label: '5-hour window', pct: 14, resets: 'resets 3h 40m' },
          { label: 'Weekly window', pct: 41, resets: 'resets Sun' },
        ],
      },
    ],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    plan: 'multi-bucket · agy usage',
    pillTitle: 'Antigravity multi-bucket quotas (Gemini & Claude/GPT)',
    pill: [52, 71],
    groups: [
      {
        label: 'Gemini Models',
        buckets: [
          { label: '5-hour', pct: 18, resets: 'resets 4h 05m' },
          { label: 'Weekly', pct: 34, resets: 'resets Mon' },
        ],
      },
      {
        label: 'Claude & GPT Models',
        buckets: [
          { label: '5-hour', pct: 52, resets: 'resets 1h 48m' },
          { label: 'Weekly', pct: 71, resets: 'resets Mon' },
        ],
      },
    ],
  },
];

export const USAGE_CARD = {
  plan: 'Claude Max',
  session: 'Session $0.42 · 84% cached',
  buckets: [
    { label: '5-hour window', pct: 38, resets: 'resets 2h 14m' },
    { label: 'Weekly (all models)', pct: 62, resets: 'resets Thu 09:00' },
    { label: 'Weekly (Opus)', pct: 44, resets: 'resets Thu 09:00' },
  ],
} as const;

/** Quota tone thresholds from the story: amber at 60%, red at 85%. */
export function quotaTone(pct: number): '' | 'amber' | 'red' {
  return pct >= 85 ? 'red' : pct >= 60 ? 'amber' : '';
}
