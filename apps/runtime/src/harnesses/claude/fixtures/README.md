# Claude Code capture fixtures

Captured with Claude Code 2.1.332 (`claude --model haiku --permission-mode default`) under a Python PTY harness acting as the terminal of record: it answered DA1, OSC 10/11 and the OSC 7501 support query, so Claude reported. Source: the story #83 walkthrough captures (`scratch/story/captures/claude/logs/`, not in the repository). Everything here is trimmed and redacted; only observed data is kept.

## Files

- `<scenario>.program-status.jsonl`: every OSC 7501 report the program sent, in the PTY layer's `programStatusLineSchema` envelope (`pty-processes/service/program-status.ts`), payload byte for byte. `ptyProcessId` is the placeholder `1` throughout.
- `<scenario>.inputs.jsonl`: what the capture script did and when (`sentAt`), from its action log: pastes, keys, notes and the exit status. A paste's `sentAt` is when the script began it; the Enter follows about 250 ms later.
- `hook-payloads.stop.jsonl`: real `Stop` hook payloads, with no Isagi envelope and **no timing** (the capture hook appended raw stdin). Only the two Monitor sessions were captured with hooks: `f4a40f79…` (`s8_monitor`, first two and last of 16 Stops) and `44f383a6…` (`s9_monitor_quiet`, both Stops). `background_tasks[].id` equals the child `id=` in that scenario's OSC reports (`b3yqjw6zs`, `bi8icbxcb`). No `SessionStart` or `UserPromptSubmit` payload was captured; tests that need them build them, labelled synthetic.
- `s9_monitor_quiet.transcript.jsonl`: an excerpt of that session's transcript, copied read-only from the capture sandbox project under `~/.claude/projects/` (`44f383a6-1188-4f6f-a31c-0b369c2fb795.jsonl`). Only non-sidechain `user` and `assistant` entries are kept, with `cwd`, `gitBranch`, attachments, API request blobs and meta entries removed; tool results are replaced by `<omitted>`.

Placeholders: `<CAPTURE_SANDBOX>` (the capture working directory), `<CLAUDE_PROJECTS>` and `<CAPTURE_SANDBOX_PROJECT>` (the transcript folder), `<CLAUDE_TMP>` (a Claude temporary output path).

## Clock

The capture logged seconds since spawn. `receivedAt` and `sentAt` put spawn at the fixed epoch `2026-11-29T21:00:00.000Z`. Program-status times are therefore exact relative to each other and to the inputs, and say nothing about the host clock. The transcript keeps its own host-clock `timestamp`s; to compare them, anchor its first `user` entry on the Enter after the paste (`s9_monitor_quiet` raw input at 6.276 s), which is off by the prompt-submit lag.

## Scenarios

| Scenario           | What happens                                                                                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `s1_cold`          | Cold start, then `/exit` (two `clear` reports)                                                                                                                                          |
| `s2_turn`          | One normal turn (`working` → `done`)                                                                                                                                                    |
| `s3_esc`           | Esc while thinking (`working` → `idle`), then a normal turn                                                                                                                             |
| `s3_esc_stream`    | Esc while streaming a long reply, then a normal turn                                                                                                                                    |
| `s3_esc_tool`      | Esc during a Bash tool call (`working:msg=…` → `idle`), then a normal turn; `/exit` shows a stray `working` before `clear`                                                              |
| `s4_approve`       | Permission dialog approved (`blocked:kind=permission` → `working` → `done`)                                                                                                             |
| `s4_deny`          | Permission dialog denied (`blocked` → `idle`)                                                                                                                                           |
| `s4_deny_no`       | Permission dialog denied through option 4 (`blocked` → `idle`)                                                                                                                          |
| `s4_amend`         | Permission dialog denied with feedback (`blocked` → `working` → `done`)                                                                                                                 |
| `s5_question`      | AskUserQuestion answered (`blocked:kind=question` → `working` → `done`)                                                                                                                 |
| `s6_bg`            | A background shell keeps the main turn open (`working:msg=…`, the child's `id=…:title=…` and `clear:id=…`), ending with `done`; then a subagent turn with its own child reports         |
| `s7_clear`         | Normal turn, focus out and in, `/clear` (`idle`), `/exit`                                                                                                                               |
| `s7_ctrlc`         | Normal turn, then Ctrl+C twice (two `clear` reports)                                                                                                                                    |
| `s8_monitor`       | A Monitor keeps the main turn open (`working` and `working:msg=…` every 5 s); `/exit` while it runs gives the kindless `blocked:msg=ZGlhbG9nIG9wZW4=` ("dialog open"); ended by SIGTERM |
| `s9_monitor_quiet` | A Monitor that ends by itself: the main turn stays open until `clear:id=…`, then `done`                                                                                                 |

Not converted: `s1_cold_noanswer` (no support reply, so no reports at all) and every `env_*` run.

## Reply-anchor offsets

- `Stop` against `done`: **not measurable from the captures**. The Stop payloads carry no time. Keep the placeholder slack.
- Transcript estimate (`s9_monitor_quiet`, anchored as above): `done` arrived about 65 ms after the last assistant text entry's `timestamp`. The anchor error is the prompt-submit lag, tens of milliseconds.
