# 0007-agent-harness-architecture

status: accepted
date: 2026-11-26
revised: 2026-12-28
supersedes: 0007-per-invocation-harness-integration (2026-06-15, updated 2026-10-13)

## Decision

### Harnesses and drivers

A harness is Isagi's integration with one agent product (Claude Code, Codex, Pi, OpenCode, Antigravity). Every harness implements one small interface and is listed once; every other list of harnesses (contracts, config schemas, tables, web labels, the workflow SDK) derives from that list or is checked against it.

A harness runs its agent through one or more drivers and declares which it has:

- **terminal driver:** the agent's own TUI in a PTY.
- **SDK driver:** the agent's SDK, through a thin Isagi-owned wrapper.

Each driver is a vertical implementation: it owns its launch and its observation. The harness owns what its drivers share: the native session identity, conversation reading, detection, input encoding, prompt tokens and the `isagi-docs` install target.

### Controllers

A pane hosts an agent session. A controller is how the person interacts with it, and an agent session has one controller at a time:

- **chat UI:** runs on either driver. On the terminal driver it is the agent's TUI; on the SDK driver it is Isagi's own chat view.
- **voice (Fluidcast):** runs on the SDK driver only.

Changing controller on the same driver keeps the agent running. Changing driver replaces the agent process and resumes the same native conversation; it is meant to happen between turns, and Isagi does not guard it.

Workflows and the CLI are not controllers. They inject prompts (and, from the CLI, interrupts) through the chat UI controller, where the person can watch them. Voice does not accept injected prompts or interrupts.

### Observation

The harness owns observation end to end. Given an agent session, it produces a stream of observations in one shared vocabulary; nothing outside the harness reads its native records.

The vocabulary is modeled on the Program Status Protocol (OSC 7501): `idle`, `working`, `done`, `blocked` (with kind `permission`, `question` or `auth`), `error`, plus native session identity changes and readiness for input. It is Isagi's internal language and is not tied to terminals.

Each driver chooses its sources for reliability:

- terminal program-status reports (OSC 7501), which the runtime records from the PTY stream;
- per-invocation hooks, plugins and extensions;
- events from the SDK wrapper, which report the worker agent, never the controller's own model (for example the voice model);
- read-only native artifacts such as transcripts, logs and session stores, scoped to sessions Isagi launched, except user-chosen `/resume` listing and fresh GUI session last-used settings resolution (below).

Hooks are not avoided for their own sake. Where program-status reports exist they are the primary source of live state, and other sources supply what they lack: identity, turn outcomes and reply text.

Records Isagi captures (program-status reports, hook events, SDK events) are stored as received, inside Isagi's envelope with the runtime's timestamp, in the agent session's runtime-owned folder. Native artifacts are read in place and never copied or modified, except that when a harness's only identity source is a native file the harness itself wipes (such as Antigravity's log), its identity lines are copied as they are read and kept as captured records. All interpretation happens at read time, inside the harness, so a faulty interpreter can be fixed without losing history.

### Turns and attention

Attention answers "what is the agent doing now"; turns answer "has the work a prompt started finished". They are derived separately from the same observations:

- `working` is attention working and starts a turn. Turn start times use the runtime's clock.
- `done` ends the turn. `error` fails it; `failed` is reserved for harness errors.
- `blocked` is attention waiting. Permission, question and sign-in stay distinct in the observations and are one "needs you" to the person.
- A person's interrupt (including denying a permission) makes attention "needs you" at once but does not end the turn; the next turn supersedes it.
- A turn whose process died ends as `session_died`.

Attention behaves the same inside and outside workflows. Prompt admission and live status reads use the same observations rather than raw program-status lines, so a harness's observer decides when its agent is busy and admission agrees with the attention badge; all live agentic status (`live`, `activity`, `attention`, `blockedKind`, `turns`) is served from one atomic observation view rather than mixing cached observation state with separate SQLite liveness reads. ADR 0009 defines the shared latest-turn rule and how workflow waits and interactive CLI waits differ in settlement policy.

### Native session identity

The native session ID belongs to the harness. For fresh sessions, it is captured after the first prompt for every harness, even one that could accept a pre-assigned ID, and it follows switches inside the agent (`/clear`, `/new`, forks). Two explicit runtime transitions record a `SessionResumed` identity event immediately so a subsequent relaunch or restart preserves the target conversation even before the user sends a new prompt: a user-chosen resume (`/resume` in the chat UI), where the person picks a previously existing native session for the worktree, and a fork-based rewind that replaces the active native session ID with a new branched session. Other modules get answers instead of the ID: whether and how the session can resume, opaque turn references for reading a turn's reply, and diagnostics. A copy may be recorded for diagnostics, such as on a workflow operation; nothing decides behavior from it.

To support user-chosen `/resume`, an SDK harness driver may read its own harness's native session store scoped to the worktree's canonical working directory (listing candidate conversations created either inside or outside Isagi) and run read-only host process probes (such as PID liveness or open-file checks) to exclude sessions actively held by an external CLI or IDE process. When a store or probe cannot be read, listing fails honestly with a degraded status rather than guessing that external sessions are idle.

To start a fresh GUI session with the person's last-used `model`, `effort` and remembered composer options (such as `approvalMode`) across all sessions (rather than resetting to harness defaults), an SDK harness driver may read its own harness's native user configuration and a bounded set of recent top-level interactive sessions across projects, strictly read-only and never mutating native files. The reader must exclude internal, probe, headless and subagent sessions and ignore escalating approval modes from repo-committed or project-local configuration files; an explicit `config.yaml` setting or launch option always takes precedence over last-used values, and unreadable native stores degrade cleanly to Isagi's own last-used store and then harness defaults.

Agent status and the agent list also report the ID with the harness and working directory, so the person, or an agent acting for them, can open the harness's own transcript with that harness's tools; this is how they see what a blocked agent is asking, which the shared vocabulary reduces to `blockedKind`. It is an identifier handed out for people and their tools, not a contract: Isagi does not read transcripts on its behalf through it, does not promise their layout, and still decides nothing from it.

### Rewind

The SDK driver owns where a rewind cuts, because only it knows which points its agent can return to. A rewind removes the target prompt and everything after it. When the agent cannot cut right before the target, the driver may cut earlier only by dropping prompts the agent never answered (Antigravity cannot keep an interrupted, unanswered prompt once another follows it). The driver's preview reports those extra prompts, and the live session, which owns what the person sees, names the first of them that the chat shows. The client cannot confirm a rewind until it has that answer, so the person always sees the real extent first. If reaching a cut would drop answered work, the driver refuses instead.

A prompt the live session records in history keeps its ID through the driver, and for plan feedback the driver reports whether it opened a turn or joined the running one; only prompts that open a turn are rewind targets. A driver also signals when its connection has settled, and the live session holds rewinds until then, so a reconnect cannot undo one.

### Input

The harness owns how input reaches its agent: how a prompt is encoded, how a newline is inserted, how an active turn or block is interrupted without exiting the harness, and when the agent is ready to receive input. Callers never write harness-specific bytes.

A prompt reaches the harness with its modifiers (skills, commands) kept apart from its text, never pre-joined into one string. The harness decides how both reach its composer, for example as separate pastes so that a composer which collapses a long paste into a placeholder still sees each modifier, and how they flatten to one string where only a string fits (a headless argument, the operation log).

### Invocation boundary

Launching, restoring, observing or instrumenting an agent never mutates global, user or project harness configuration. Hooks, plugins, environment variables, flags and generated files are injected only through the invocation Isagi launches, and generated files live under runtime-owned paths. Answering a terminal capability query, such as the OSC 7501 support query, is the runtime acting as the terminal, not a configuration change.

The sole global exception is the reserved `isagi-docs` skill. When the person enables its installation for a harness, Isagi may replace that harness's native global skill folder with a complete copy of the skill package, staged and backed up beside the destination and restored on failure. Each installed copy is self-contained, and disabling installation leaves the last published copy untouched.

### Honest degradation

A missing or unreadable source or an unobservable state surfaces as degraded with stable codes and diagnostics, never as success or fabricated history. Detection reports an unsupported harness version as not detected (such as OpenCode below 2.x) rather than carrying version logic in the shared contract, and a driver that cannot tell whether a resumed native session still exists (such as OpenCode's terminal driver) starts a fresh conversation without a degradation. User-facing chrome, error messages and status copy stay web-owned, while harness-declared composer option groups (picker titles and option labels/descriptions) are harness data.

## Motivation

The previous decision named hooks as the observation source, passed hook settings into SDK runs, and let the runtime read harness files, session IDs and Codex rollouts directly. Each new harness leaked into shared code, and hooks missed interrupts, permission prompts and resolution of waits that every harness now reports through OSC 7501.

Isagi will also drive agents through SDKs for a custom chat UI and for voice, where no terminal exists. Separating harness, driver and controller, and letting each harness own its observation behind one vocabulary, lets that arrive by adding a driver rather than reshaping shared code. Keeping raw records and read-time interpretation preserves the debuggability the previous decision was written for.

## Consequences

- A new harness is one implementation of the interface plus one entry in the harness list; shared code does not change.
- The PTY layer stays generic (ADR 0005): it answers the program-status support query, records reports as terminal facts, and never interprets them per harness.
- Attention, turn edges and prompt admission all derive from the harness's observations; the shared reducer, admission, workflow waits and attention badges never branch on a harness.
- Switching an existing session from the terminal driver to voice interrupts any running turn; timing the switch is the person's responsibility.
- Turn starts and `sentAt` share the runtime's clock, which removes ADR 0009's clock-skew limitation.
- Read-side interpreters depend on harness-native formats and must parse defensively, tolerate version drift and be tested against captured native records.
- Records derived from the previous hook-based sources are not reinterpreted; turns recorded before this decision may read as degraded.
- Whoever opens a transcript through the reported native session ID depends on that harness's native layout, as the harness's own interpreters do; Isagi takes on no compatibility promise for it.
- Per-harness event names, flags and paths live in the harness implementations, not in this ADR, so it stays stable as harness versions change.
