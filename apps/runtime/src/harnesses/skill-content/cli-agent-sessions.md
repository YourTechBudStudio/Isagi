# Operate interactive agent sessions

Use `isagi agents` to inspect live status, send prompts, wait for turn outcomes, read replies or full history, and interrupt active turns in pane-bound terminal agent sessions. For runtime targeting, `--json` output, exit codes, and CLI error codes, see [CLI basics](cli-investigate-runs.md#runtime-and-output). Run `isagi agents <command> --help` for exact flags.

## Choosing a session

Obtain `agentSessionId` from `isagi panes start` / `isagi panes split` when creating a pane, or from `isagi surfaces show <surfaceId> --json` for an existing surface (see [CLI workspace and layout](cli-workspace-and-layout.md#surfaces-and-panes)). Prefer panes you created with `panes start` or `panes split` over panes a person is actively using: `agents send` and `agents interrupt` write directly to the pane's terminal and merge with any unsent text in the composer.

## Send and wait

```sh
isagi agents status 7 --json
isagi agents send 7 "Summarize the failing tests" --wait --timeout 300 --json
isagi agents send 7 @prompt.md --skill review --wait --json
isagi agents send 7 --command compact --wait --json
isagi agents send 7 - --wait --timeout 300 --json
isagi agents send 7 --json -- "-list the failing checks"
```

Pass the prompt as inline text, `@<path>` (UTF-8 file resolved against your current directory), or `-` to read UTF-8 from stdin. Omit the positional argument for modifiers-only sends; omitting it never reads stdin. Place `--` before an inline prompt that starts with `-` so the CLI does not parse it as a flag.

Pass modifier names without leading `/` or `$` sigils; each harness formats its own prefix. `--skill` is repeatable, `--command` is allowed at most once, and `--skill` and `--command` cannot be combined.

`agents send` waits up to 30 seconds for a newly booted harness to report ready before failing with `agent_not_ready`. It refuses `working` or `blocked` sessions with `agent_busy`, and accepts a live `interrupted` session once it has settled back to `idle`.

When sending and waiting in separate commands, pass `--since <sentAt>` from `agents send` so `agents wait` and `agents reply` anchor to that prompt instead of an earlier turn:

```sh
isagi agents send 7 "Run the test suite" --json
isagi agents wait 7 --since 2026-12-06T20:00:00.000Z --timeout 300 --json
```

`agents wait` and `agents send --wait` return `{ outcome, agentSessionId, since, turn, status, ... }` with exit status 0 for every outcome (`ended`, `failed`, `interrupted`, `blocked`, `timeout`); runtime or transport errors exit 1. On `outcome: "ended"`, the CLI fetches the latest reply once and includes `reply`; if the transcript is unavailable (`conversation_unavailable`), it still exits 0 with `reply: null` and `replyUnavailable`. On `outcome: "blocked"`, inspect `blockedKind` (`permission`, `question`, `auth`) and either ask the user to respond in the Isagi pane or cancel the prompt with `agents interrupt`.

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

## Recovery

Every error document carries a concrete `recovery` step. The refusals specific to agent sessions:

- **`agent_busy`**: `reason: "working"` means a turn is active—run `agents wait` or steer with `agents interrupt` → `agents wait`; `reason: "blocked"` means the harness is waiting on a person—inspect `blockedKind` with `agents status` or dismiss with `agents interrupt` → `agents wait`; `reason: "capture_advanced"` means output arrived right before writing—check `agents status` and retry.
- **`not_in_terminal_mode`**: the session is in Fluidcast voice mode. Returning it to terminal mode is app-only (in the Isagi app, use the pane's **Switch to terminal** toggle, or **Back to terminal** if the Fluidcast switch failed); otherwise start a new terminal pane with `isagi panes start` or `isagi panes split`.
- **`agent_not_running` / `agent_not_ready` / `conversation_unavailable`**: inspect `agents status <id> --json` and follow `recovery`.
