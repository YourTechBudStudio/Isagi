# Operate interactive agent sessions

Use `isagi agents` to list agents, inspect live status, send prompts, wait for turn outcomes, read replies or full history, interrupt active turns, and switch an agent between terminal, GUI chat, and Fluidcast voice mode. For runtime targeting, `--json` output, exit codes, and CLI error codes, see [CLI basics](cli-investigate-runs.md#runtime-and-output). Run `isagi agents <command> --help` for exact flags.

## Start a new agent

```sh
isagi workspace context --json
isagi panes split 12 --direction right --agent codex --json
isagi agents send 7 "Review the changes in this worktree" --wait --json
```

Read your current `pane.id`, `surface.id`, `pane.content.harness`, and `worktree.id` from `workspace context`, then split with `panes split` (pass `--worktree <worktree.id>` if your current directory is outside that worktree) and drive the returned `agentSessionId` with `agents send --wait`. When the user did not name a harness, use your own `pane.content.harness` (ask only when not in an agent pane and no harness was given), and omit `--model` and `--effort` unless specified.

Default to `--direction right` when your surface has a single pane. When spawning multiple agents, or when unsure what panes are already on the surface, inspect `isagi surfaces show <surfaceId> --json` and use `--direction down` on a side pane (to stack cleanly in a column or grid) or `surfaces create` for a fresh surface rather than stacking narrow right-splits.

If `pane` is `null`, use the returned `worktree.id` with `surfaces create --worktree` and `panes start` (or split an existing pane); if `workspace context` fails with `not_in_isagi_context`, inspect `isagi workspace show --json` first. See [CLI workspace and layout](cli-workspace-and-layout.md#surfaces-and-panes) for other split directions, `panes start`, and OpenCode model formatting.

## Choosing a session

To find which agents are waiting on the user or busy on a turn, run `isagi agents list` with `--attention waiting` or `--attention working` rather than checking agents one by one. A surface also needs the user when a workflow run on it waits on them; `isagi workflows runs list --status waiting --json` names each run's `surfaceId` and `current.wait`.

`agents history` keeps only message text, so it cannot show the tool call or question a `blocked` agent is waiting on. `harness`, `harnessSessionId` and `cwd` in `agents list` and `agents status` identify the harness's own transcript; read it there with what you know of that harness when you need the pending request, since Isagi does not promise its layout.

Obtain `agentSessionId` from `isagi panes start` / `isagi panes split` when creating a pane, or from `isagi agents list` or `isagi surfaces show <surfaceId> --json` for an existing one (see [CLI workspace and layout](cli-workspace-and-layout.md#surfaces-and-panes)). Prefer panes you created with `panes start` or `panes split` over panes a person is actively using: `agents send` and `agents interrupt` drive the session's active controller (and in terminal mode write directly into the pane's composer, merging with any unsent text).

## Send and wait

```sh
isagi agents status 7 --json
isagi agents send 7 "Summarize the failing tests" --wait --timeout 300 --json
isagi agents send 7 @prompt.md --skill review --wait --json
isagi agents send 7 --command compact --wait --json
isagi agents send 7 "Keep the failing test details" --command compact --wait --json
isagi agents send 7 - --wait --timeout 300 --json
isagi agents send 7 --json -- "-list the failing checks"
```

Pass the prompt as inline text, `@<path>` (UTF-8 file resolved against your current directory), or `-` to read UTF-8 from stdin. Omit the positional argument for modifiers-only sends; omitting it never reads stdin. Place `--` before an inline prompt that starts with `-` so the CLI does not parse it as a flag.

Pass modifier names without leading `/` or `$` sigils; each harness formats its own prefix. `--skill` is repeatable, `--command` is allowed at most once, and `--skill` and `--command` cannot be combined.

On SDK-driven (`gui`) sessions, a lone `--command compact` runs the session's compaction operation without adding a user message to the chat. Passing prompt text alongside `--command compact` forwards it as compaction instructions on harnesses that accept them, and fails with `invalid_modifier` when the harness does not support compaction, does not accept instructions, or has no conversation yet. Waiting with `--wait` finishes with `outcome: "ended"` both when compaction completes and when there is nothing to compact, with `reply: null` and `replyUnavailable` because compaction produces no assistant reply.

`agents send` waits up to 30 seconds for a newly booted harness to report ready before failing with `agent_not_ready`. It refuses `working` or `blocked` sessions with `agent_busy`, and accepts a live `interrupted` session once it has settled back to `idle`.

When sending and waiting in separate commands, pass `--since <sentAt>` from `agents send` so `agents wait` and `agents reply` anchor to that prompt instead of an earlier turn:

```sh
isagi agents send 7 "Run the test suite" --json
isagi agents wait 7 --since 2026-12-06T20:00:00.000Z --timeout 300 --json
```

`agents wait` and `agents send --wait` return `{ outcome, agentSessionId, since, turn, status, ... }` with exit status 0 for every outcome (`ended`, `failed`, `interrupted`, `blocked`, `timeout`); runtime or transport errors exit 1. On `outcome: "ended"`, the CLI fetches the latest reply once and includes `reply`; if the transcript is unavailable (`conversation_unavailable`), it still exits 0 with `reply: null` and `replyUnavailable`. On `outcome: "blocked"`, inspect `blockedKind` (`permission`, `question`, `auth`) and either ask the user to respond in the Isagi pane, bringing it up for them with `isagi surfaces focus <surfaceId> --pane <paneId>`, or cancel the prompt with `agents interrupt`.

## Read replies and history

```sh
isagi agents reply 7 --json
isagi agents reply 7 --since 2026-12-06T20:00:00.000Z --json
isagi agents history 7 --json
```

`agents reply` returns `{ agentSessionId, scope: "latest", reply, turn }` and exits 1 with `conversation_unavailable` when the matched turn has not ended or no assistant reply was recorded. `agents history` returns `{ agentSessionId, scope: "all", messages: [{ role, text }] }` (with `messages: []` for an untouched session).

## Interrupt and steer

```sh
isagi agents status 7 --json
isagi agents interrupt 7 --json
isagi agents wait 7 --timeout 30 --json
isagi agents send 7 "Stop refactoring and fix only the failing test" --wait --json
```

`agents interrupt` sends the harness's clean interrupt sequence without exiting the harness and returns `{ agentSessionId, interrupted: true }` immediately. Because harnesses take a brief settle window to return to `idle`, run `agents wait <id>` after `agents interrupt <id>` before sending the next prompt.

Check `agents status <id> --json` before interrupting so you only interrupt an active or blocked turn. When interrupting a `blocked` prompt, an immediate `agents wait` can still observe the stale `blocked` state before the dismissal settles; if `agents wait` returns `outcome: "blocked"` right after `agents interrupt`, re-run `agents wait` instead of sending a second `agents interrupt`.

## Switch controllers and restart

```sh
isagi agents wait 7 --timeout 300 --json
isagi agents mode 7 gui --json
isagi agents mode 7 gui --default --json
isagi agents mode 7 fluidcast --json
isagi agents mode 7 terminal --json
```

`agents mode` switches an agent between `terminal` (the TUI driver), `gui` (Isagi's Chat UI on the SDK driver), and `fluidcast` (voice on the SDK driver), keeping its conversation. Switching between `gui` and `fluidcast` keeps the live SDK process running—even mid-turn. Switching between `terminal` and either SDK mode (`gui` or `fluidcast`) changes the driver, which stops the outgoing process and resumes the native conversation, so wait until `agents status` shows `activity: "idle"` (or run `agents wait`) first. Pass `--default` with `terminal` or `gui` to also save that interface as the harness default in `config.yaml` for new panes without changing other open panes. Under Fluidcast, `agents send` and `agents interrupt` refuse with `agent_in_voice_mode`; both work in `terminal` and `gui` modes.

`agents mode <id> terminal` or `agents mode <id> gui` on a session already in that mode whose process has stopped (`live: false`, for example after a crash or restart) relaunches it and resumes its conversation; it does nothing to a running one. Use it instead of a new pane, which would start a fresh conversation.

## Recovery

Every error document carries a concrete `recovery` step. The refusals specific to agent sessions:

- **`agent_busy`**: `reason: "working"` means a turn is active—run `agents wait` or steer with `agents interrupt` → `agents wait`; `reason: "blocked"` means the harness is waiting on a person—inspect `blockedKind` with `agents status` or dismiss with `agents interrupt` → `agents wait`; `reason: "capture_advanced"` means output arrived right before writing—check `agents status` and retry.
- **`agent_in_voice_mode`**: the session is in Fluidcast voice mode. Return it with `agents mode <id> gui` (zero-restart when backed by GUI) or `agents mode <id> terminal` (wait for idle first), then retry.
- **`agent_not_running`**: the session's process has stopped. Restart it in place with `agents mode <id> terminal` or `agents mode <id> gui`, then retry.
- **`gui_unavailable`**: this harness has no SDK driver for GUI chat mode; keep it in `terminal` mode.
- **`gui_session_unreadable` / `gui_session_start_failed`**: the GUI session could not start; keep using `terminal` mode or start a new pane.
- **`fluidcast_unavailable`**: configure Fluidcast ([Fluidcast](config-fluidcast.md)), unless `reason` is `harness_unsupported`, which no setting changes.
- **`agent_terminal_stop_failed` / `fluidcast_session_unreadable` / `fluidcast_start_failed`**: the handoff to Fluidcast failed and left `mode: "fluidcast_failed"`; run `agents mode <id> gui` or `agents mode <id> terminal` to return.
- **`agent_not_ready` / `conversation_unavailable`**: inspect `agents status <id> --json` and follow `recovery`.
