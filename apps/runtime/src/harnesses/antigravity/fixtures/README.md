# Antigravity capture fixtures

Captured on 2026-11-30 against Antigravity CLI `agy` 1.5.20 (`agy --version`), model `gemini-3.8-flash-low`, under a node-pty harness (`node-pty` 1.2.0-beta.15, `xterm-256color`, 120x40) acting as the terminal of record. Sources: the story #85 captures (`scratch/story/captures/antigravity/`, not in the repository). Everything here is copied, trimmed and redacted from them; the reconstructed and synthetic items are marked below. The two `split_paste_*` scenarios were captured on 2026-12-03 in the same harness, as described under "Split-paste captures".

## Launch, PTY and query answers

- Interactive runs spawned agy exactly as the terminal driver does: `$SHELL -lic 'agy "$@"' -- --settings '{"trustedWorkspaces":["<cwd>"]}' --log-file <session folder>/agy.log [--conversation <id>] --model <model> [--effort <effort>]`, with `PWD=<cwd>` and `AGY_CLI_OSC7501=on`. The cwd was a fresh scratch git repository, by its realpath.
- Terminal queries were answered in stream order as Isagi does: `OSC 7501;?`, DA1, DA2, `CSI 5n`, `CSI 6n`, OSC 10/11. Prompts were one bracketed paste, 250 ms, then `\r`.
- Headless runs used `$SHELL -lic 'agy "$@"' -- --output-format json [--model …] -p <prompt>` in the same PTY setup, with stdout and stderr merged as the PTY log merges them.

## Clock

Host clock. In the live runs `receivedAt`/`sentAt` are `Date.now()` taken once just before spawn plus the `performance.now()` delta, so the times within one scenario are monotonic and exact to about 0.1 ms; `receivedAt` is when node-pty delivered the chunk, and includes the login shell's startup (about 600 ms before the first report). Identity and transcript times are host UTC; glog lines carry host local time (UTC−07:00), which nothing reads.

## Files

- `<scenario>.program-status.jsonl`: every OSC 7501 report, in the PTY layer's envelope (`ptyProcessId` is the placeholder `1`), payload byte for byte.
- `<scenario>.inputs.jsonl`: the capture script's sends and notes (`sentAt`, `action`) and the exit status. For `signed_out` only `sentAt` and `action` (or `exit`) are kept.
- `identity/*.agy.log`: agy's `--log-file` after a run, trimmed to its first line, every line that names a conversation UUID (`Streaming conversation`, `Created conversation`, `Forwarding user message to conversation`, `Resuming conversation`, the `trajectory_id` latency line, `not found, ignoring --conversation flag`, …) and the `Starting new conversation` / `Stopping conversation stream` markers. Glog prefixes are intact. The tests use the non-identity lines to prove that only `Streaming conversation` lines are copied.
- `transcripts/<id>.transcript{,_full}.jsonl`: agy's `brain/<id>/.system_generated/logs/` transcripts for two conversations. The capture already trimmed long `content` to 600 characters (marked `…<trimmed, N chars>`) and replaced the scratch repository path with `<SCRATCH>`.
- `headless/*.raw`: PTY bytes of `-p` runs; see "Headless provenance".

## Scenarios

| Fixture                              | Source                                                               | Establishes                                                                                                                             |
| ------------------------------------ | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `cold_1`, `cold_2`, `cold_3`         | `live/`                                                              | the startup `blocked:kind=auth` blip, then `idle` about 50 ms later; readiness at that `idle`                                           |
| `signed_out`                         | `review/signed-out-interactive/run1` (`HOME` set to an empty folder) | `blocked:kind=auth` with no `idle` until quit 16 s later                                                                                |
| `drop_first_25`                      | `live/`                                                              | a paste 32 ms after the first report, before `idle`, was dropped by agy                                                                 |
| `drop_first_300`, `submit_at_idle_1` | `live/`                                                              | a paste after `idle` (or on its receipt) was accepted                                                                                   |
| `turn_two_line`                      | `live/`                                                              | two turns, each `working → done`                                                                                                        |
| `done_then_key`                      | `live/`                                                              | `idle` follows `done` only after a key                                                                                                  |
| `esc_generating`, `esc_streaming`    | `live/`                                                              | Esc during a turn: `working → idle`                                                                                                     |
| `perm_esc`, `perm_deny_option4`      | `live/`                                                              | a dismissed or denied permission dialog: `blocked:permission → idle`                                                                    |
| `perm_approve`, `question_answer`    | `live/`                                                              | `blocked:permission` / `blocked:question`, then `working → done`                                                                        |
| `error_offline`                      | `live/`                                                              | `working → error` fails the turn                                                                                                        |
| `quit_ctrl_d`                        | `live/`                                                              | quit reports one `idle` and never `clear`                                                                                               |
| `split_paste_skill`                  | Phase 03 capture, agy 1.5.20                                         | the prepared input for `/probe-review` plus a short text: one turn; an expired-token sign-in held the auth report 1064 ms before `idle` |
| `split_paste_long`                   | Phase 03 capture, agy 1.5.23                                         | the prepared input for `/probe-review` plus a 7550-character, 81-line text: one turn                                                    |
| `identity/A1-fresh`                  | `identity/agy-logs/`                                                 | first prompt (`Streaming` alpha), `/clear` (gamma), `/resume` back to alpha                                                             |
| `identity/A2-resume`                 | `identity/agy-logs/`                                                 | relaunch with `--conversation` alpha: `Resuming` then `Streaming` alpha before any prompt                                               |
| `identity/A3b-random-prompt`         | `identity/agy-logs/`                                                 | relaunch with an unknown `--conversation`: ignored; the first prompt streams eta                                                        |
| `identity/B1-new-trunc-esc`          | `identity/agy-logs/`                                                 | `/new` before any prompt streams theta                                                                                                  |
| `transcripts/0c5587cf…`              | `identity/transcripts/`                                              | alpha: turns, an Esc-interrupted turn with no reply, the resume `SYSTEM_MESSAGE`                                                        |
| `transcripts/02dc31c8…`              | `identity/transcripts/`                                              | theta: tool-call steps, `truncated_fields`, an interrupted turn after a tool step (worked example B1)                                   |
| `headless/success`                   | `headless/q1/b-pty.visible.txt`                                      | the JSON result on the same line as the `ESC[>c` DA2 query                                                                              |
| `headless/print_timeout`             | `headless/q2/b-pty.visible.txt`                                      | `AGY_ERROR:` line plus a `status:"ERROR"` result (exit 3)                                                                               |
| `headless/invalid_model`             | `headless/q2/a-pty.visible.txt`                                      | `status:"ERROR"` with the validation text (exit 1)                                                                                      |
| `headless/signed_out`                | `review/signed-out-headless/out2.raw`                                | the sign-in wait timing out (exit 1)                                                                                                    |
| `headless/denied_empty`              | `review/headless-permissions/1b-acc.stdout`                          | `denied_actions` with an empty response (exit 0)                                                                                        |

## Split-paste captures

- Spawn as above with no `--effort`, model flag `gemini-3.8-flash-low` (on 2026-12-03 agy no longer recognised it, logged so, and used its default model; nothing here depends on the model). The scratch repository held one workspace skill, `.agents/skills/probe-review/SKILL.md`, whose body asks for the marker word `REVIEWMARK`; `probe-review` stands in for the design's example name `/review` so that no built-in command can collide with it.
- The writes and pauses are `antigravityHarness.input.prepareInput({ invocations: [{ kind: 'skill', name: 'probe-review' }], text })`, dumped with `tsx` and replayed unaltered as soon as the first `idle` arrived, as admission sends: `/probe-review ` pasted, 100 ms, the text pasted, 250 ms, `\r`. `inputs.jsonl` shows each paste decoded (the long text by its size), and the composer as the screen showed it after Enter.
- Expansion was checked in each run's own conversation transcript: its first `USER_INPUT` step carries `/probe-review is a [Slash Command]: <SKILL>The user has explicitly invoked the (probe-review) skill…`, and the `done` reply contains `REVIEWMARK`. For `split_paste_long` the composer showed `> /probe-review [Pasted text #1 +81 lines]`, and `transcript_full.jsonl` holds the whole request (`/probe-review ` plus the 7550 characters, 81 lines).
- agy updated itself from 1.5.20 to 1.5.23 between the two captures (the `split_paste_skill` launch spawned the updater). `split_paste_skill` was repeated on 1.5.23 with the same result; the committed copy is the 1.5.20 run because it also records the slow sign-in.

## Headless provenance

- `success`, `print_timeout` and `invalid_model` are **reconstructed from `*.visible.txt`**, the capture's escaped rendering of the raw PTY bytes: `\e` became ESC and each line-final `\r\n` became CRLF. The `ESC[>c` prefix stays on the same line as the first output, as captured.
- `denied_empty` is **reconstructed from the piped stdout `review/headless-permissions/1b-acc.stdout` with the PTY framing observed in `headless/q1`**: the observed `ESC[>c` prefix before the JSON line and CRLF after it. That run was only captured through a pipe.
- `signed_out` is the captured raw PTY output.
- The "tool denied, model replied" case was not captured; `headless.test.ts` builds it inline and labels it synthetic.

## Redaction

- The OAuth URL in `headless/signed_out.raw` (client ID, code challenge, state) is replaced by `<OAUTH_URL>`.
- The capture already redacted the account e-mail, replaced the scratch path in transcripts with `<SCRATCH>`, and replaced the long partial reply in `print_timeout` with `<redacted partial story>`.
- Log lines that held a path would read `<HOME>` or `<CAPTURE_SANDBOX>`; the trimmed logs contain none.
- Conversation, cascade and trajectory UUIDs are agy's random IDs for throwaway conversations, kept because the tests key on them.
