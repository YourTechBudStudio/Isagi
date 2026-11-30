# Pi capture fixtures

Captured with Pi 1.6.1 under a Python PTY harness acting as the terminal of record. Pi writes its ST-terminated OSC 7501 support query in the same write as DA1 and reports only when the 7501 reply arrives before the DA1 reply. Source: the `answered` run of the story #83 walkthrough captures (`scratch/story/captures/pi/`, not in the repository), with a probe extension logging Pi's extension events. Everything here is trimmed and redacted; only observed data is kept.

## Files

- `answered.program-status.jsonl`: every OSC 7501 report, extracted from the raw output bytes, in the PTY layer's `programStatusLineSchema` envelope. `ptyProcessId` is the placeholder `1` throughout.
- `answered.inputs.jsonl`: the capture script's scenario markers and sends (`sentAt`), excluding terminal-query replies, and the exit status.
- `answered.extension.jsonl`: the probe extension's records as logged (`t` is host-clock epoch milliseconds). Session file paths are reduced to `<PI_SESSIONS>/<file name>`.
- `sessions/*.jsonl`: the two session files of the run, from the capture sandbox. Kept: the `session` header (`cwd` as `<CAPTURE_SANDBOX>`) and `user` and `assistant` `message` entries with their text parts; the system prompt, model and thinking-level entries, custom entries and text signatures are removed. The aborted reply is trimmed to 200 characters, marked `…[trimmed]`. The third session (after the second `/new`) wrote no file.

## Clock

The run is anchored on one pair: the Enter of the first `/new` (scenario `new-after-done`, capture time 13.117 s) is taken to be the extension's first `session_before_switch` (`t` 1795986250027). `receivedAt` and `sentAt` follow from it, so they share the host clock with the extension records and session entries. Anchor error: the time Pi took to handle that Enter, a few milliseconds; the quit cross-check puts the final `clear` 2 ms before `session_shutdown {reason:"quit"}`.

## Scenarios (one run, in order)

| Scenario         | What happens                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `cold-start`     | Handshake: query and DA1 in one write, the 7501 reply sent first, then `idle`                                               |
| `normal-turn`    | `working` → `done`                                                                                                          |
| `new-after-done` | `/new` after `done`: `idle`; extension `session_before_switch`, `session_shutdown` and `session_start` with `reason: "new"` |
| `esc-turn`       | Esc during a turn: `working` → `idle`; the assistant message ends `aborted`                                                 |
| `new-after-idle` | `/new` while idle: no report; the same three extension records                                                              |
| `quit (Ctrl+D)`  | `clear`, then exit                                                                                                          |

Not converted: the `unanswered` run (no reply, so Pi enabled no reporting; it sent only its query) and the `env-forced` run.

## Reply-anchor offsets

On the anchored clock above:

- `working` after `agent_start`: 1 ms (both turns).
- `done` after the assistant `message_end` (session entry `timestamp` is the same instant): 51 ms; `done` coincides with `agent_settled` (0 ms).
- `idle` after the aborted assistant `message_end`: 51 ms.
