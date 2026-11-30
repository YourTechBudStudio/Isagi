# Codex CLI capture fixtures

Captured with Codex CLI 0.172.0 under a Python PTY harness acting as the terminal of record. Codex sends no OSC 7501 support query and reports unconditionally. Source: the story #83 walkthrough captures (`scratch/story/captures/codex/logs/`, not in the repository). Everything here is trimmed and redacted; only observed data is kept. The profile ran without Isagi's hooks, so no `SessionStart` record exists; tests that need one build it, labelled synthetic. The exception is `hooked_first_turn`, captured in phase 04 through Isagi's own runtime with its hooks (see its row).

## Files

- `<scenario>.program-status.jsonl`: every OSC 7501 report, in the PTY layer's `programStatusLineSchema` envelope, payload as the harness logged it. `ptyProcessId` is the placeholder `1` throughout. Every launch is included through its end, so each startup excerpt runs through the final startup `idle`.
- `<scenario>.hooks.jsonl` (`hooked_first_turn` only): Isagi's hook-ledger record of that run's `SessionStart`, with `cwd` as `<CAPTURE_PROJECT>`, `transcript_path` as `<ROLLOUT>` (the test points it at its copy of the rollout) and only `session_id`, `hook_event_name` and `source` kept besides. Its program-status file and rollout excerpt end at the turn's `done` and `task_complete`, and its receipt times are the runtime's own, with no clock anchoring. It has no inputs file.
- `<scenario>.inputs.jsonl`: what the capture script sent and when (`sentAt`), excluding terminal-query replies; `exit: "eof"` marks the PTY closing.
- `<scenario>.rollout.jsonl`: an excerpt of that run's rollout, copied read-only from `~/.codex/sessions/2026/11/29/`. Kept: `session_meta` reduced to `id`, `session_id`, `timestamp`, `cwd` (as `<CAPTURE_PROJECT>`), `cli_version`, `originator`, `source`, `thread_source`, `model_provider` and `history_mode`; the lifecycle `event_msg` records `task_started`, `task_complete` and `turn_aborted`; the captured prompt as a `user` `response_item` message; and the `assistant` messages. Removed: base and developer instructions, the AGENTS.md and environment-context user messages, git info, account IDs, workspace roots and every other record.

| Scenario            | Rollout source                                                           |
| ------------------- | ------------------------------------------------------------------------ |
| `turn1`             | `rollout-2026-11-29T14-03-04-01a2291e-5a1b-7143-9d3f-0b477bca0239.jsonl` |
| `approve1`          | `rollout-2026-11-29T14-10-08-01a22924-d1c3-71a1-a549-8e0ef953a920.jsonl` |
| `esc1`              | `rollout-2026-11-29T14-10-33-01a22925-3205-7fe0-869f-a4eda4323232.jsonl` |
| `deny_esc`          | `rollout-2026-11-29T14-10-49-01a22925-70b6-7b93-b3ae-e3c59e8310fc.jsonl` |
| `deny_nav`          | `rollout-2026-11-29T14-09-35-01a22924-5056-7230-992e-54add27d4e4c.jsonl` |
| `explore_dialog`    | `rollout-2026-11-29T14-08-49-01a22923-9bc4-71b1-9cfc-1aad1e57b462.jsonl` |
| `hooked_first_turn` | `rollout-2026-11-29T18-48-03-01a22a23-4381-7d61-8177-bcd1da3524c2.jsonl` |

## Clock

The capture logged milliseconds since spawn (`t`). For a run with a rollout, the anchor is its first rollout record: that record's `ts` is taken to be the `t` at which the harness read it, and every `receivedAt` and `sentAt` follows from it. The harness polled the rollout, so the anchor is late by its read lag (tens of milliseconds), which shifts the whole run, not the offsets below. Runs without a rollout (`cold*`) put spawn at the fixed epoch `2026-11-29T21:00:00.000Z`. Times are rounded to the millisecond, as the runtime's own receipt times are.

## Scenarios

| Scenario            | What happens                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cold1`–`cold5`     | Cold start only (`idle`, the startup `working` blip, `idle`), then Ctrl-C (`clear`)                                                                                            |
| `cold_nomcp`        | Cold start with two MCP servers disabled, then Ctrl-C                                                                                                                          |
| `turn1`             | One normal turn (`working` → `done`), then Ctrl-C                                                                                                                              |
| `esc1`              | Esc during a turn (`working` → `idle`; rollout `turn_aborted`)                                                                                                                 |
| `approve1`          | Permission dialog approved (`blocked:kind=permission` → `working` → `done`)                                                                                                    |
| `deny_esc`          | Permission dialog dismissed with Esc (`blocked` → `working` → `idle`; `turn_aborted`)                                                                                          |
| `deny_nav`          | Permission dialog explicit deny (`blocked` → `working` → `idle`; `turn_aborted`)                                                                                               |
| `explore_dialog`    | Permission dialog explored, then dismissed with Ctrl-C (`turn_aborted`)                                                                                                        |
| `hooked_first_turn` | First turn of a fresh pane in Isagi's runtime: the rollout appears at the prompt, and Isagi's `SessionStart` hook runs inside that turn, about 1.75 s after its `task_started` |

Startup blip (first `working` after the first `idle`), in all 12 launches: 100 to 131 ms at millisecond resolution (`deny_esc` 100, `cold4` 109, `cold2` 113, `cold3` 113, `approve1` 122, `cold_nomcp` 123, `explore_dialog` 124, `cold1` 126, `turn1` 127, `cold5` 129, `deny_nav` 129, `esc1` 131).

## Reply-anchor offsets

Measured on the capture clock `t`, never from the native `ts`. Each is an upper bound that includes the harness's read and poll latency for the rollout record.

- `task_started` after `working`: 22.0 to 23.3 ms (all six turns).
- `done` after `task_complete`: 0.1 ms (`approve1`) and 2.4 ms (`turn1`).
- `idle` after `turn_aborted`: 2.2 to 8.7 ms (`explore_dialog`, `deny_nav`, `deny_esc`, `esc1`).
