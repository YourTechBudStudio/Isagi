# Investigate workflow runs

Use the `isagi` CLI to read what a run did: its tree of graph invocations and executions, the prompts sent and replies received, the files it checkpointed, and its event log. Use `isagi --help` or `isagi workflows <group> <command> --help` for exact syntax. IDs in these examples are placeholders; use values returned by earlier commands. Every ID (run, execution, operation, checkpoint) is global, so a command that names one needs no `--run`.

## Runtime and output

Isagi-launched terminals and agents receive `isagi` on `PATH`, `ISAGI_RUNTIME_URL` and `ISAGI_RUNTIME_TOKEN`, which `isagi` sends whenever it is set. `--runtime-url <url>` overrides the address. Use a plain HTTP(S) URL without credentials. Run on the runtime's machine; export writes on that machine's filesystem. A runtime with [login](cli-serve.md#login) on answers `auth_required` to `isagi` outside an Isagi terminal or agent.

If the command is missing, use an Isagi terminal or the fallback binary listed in the skill's [locations](../SKILL.md#where-things-live) with `--runtime-url`. After a runtime restart, open a new terminal if its old address no longer answers. Respect the active harness's network and write permissions; use its supported approval mechanism if available, otherwise report the blocked access.

Every command prints one JSON document. With `--json` it is a single line: the result, or `{ "error": { code, message, recovery, context, reason?, requestId?, data? } }`; without it the result is indented and an error is two lines on stderr, the message and then the recovery. `recovery` is the next step to take; `context` holds what the CLI used and where each value came from, such as `context.runtimeUrl` with its `source`. `workflows checkpoints read` is the exception: it writes the file's raw bytes to stdout and errors to stderr. Exit status is 0 for success, 1 for a runtime or local failure, and 2 for a command line the CLI refused.

## What the records are

- **`workflows runs show <run>`** returns `{ run, inputs, parameters, invocations, executions }`. `invocations` are graph entries (the root graph once, each subgraph visit once) and `executions` are node runs, both flat and linked by ids: an execution's `invocationId`, a subgraph execution's `childInvocationId`, a Retry's `retryOf`. `run.current` is where a live run is parked.
- **`workflows executions show <execution>`** returns what the node returned (`result`), what came back (`event`), where its edge went (`decision`), the graph state after the step (`stateAfter`), any `error` (with the `stage` and the graph and node whose code threw), its operations and its `checkpointId`.
- **Operations** are every side-effecting call a node made, in order: `spawn_agent`, `send_prompt`, `run_headless`, `close_pane`. `request.prompt` is the full prompt as sent; `responseText` is the agent's last reply for that turn, or a headless job's output, and null when the reply could not be read. A Retry that runs a node again logs new ones.
- **Events** (`workflows runs events`) are the run's append-only log: node starts, waits, deliveries and failures, pauses and resumes, `code_reloaded`, `run_retried`, checkpoints, environment steps, `log` and `ui_feedback` entries.

## Pagination

`workflows runs list`, `workflows runs events`, `workflows operations list` and `workflows checkpoints list` are paginated. Follow `nextCursor` with `--cursor`, keeping filters unchanged, until it is null. Use `--limit` to bound each page. `workflows list` returns `{ origin, workflows }` in one document.

## Worked example: a planner and implementer postmortem

Question: was the planner↔implementer conversation in run 42 fruitful, and how many times did the plan change?

```sh
isagi workflows runs list --workflow plan-and-implement --json
isagi workflows runs show 42 --json
```

Find the run, then read its tree. Count the executions of the planning and implementing nodes, note which ones have `retryOf` set, and read the `agentSessionId` of each conversation from the operations of the execution that spawned it:

```sh
isagi workflows executions show 137 --json
isagi workflows operations list --run 42 --session 9 --json
isagi workflows operations show 31 --json
```

`workflows operations list --session 9` is one agent's side of the dialogue, in order: each `send_prompt` has the prompt Isagi sent and the reply the agent gave. Drop `--session` to read every agent in the run interleaved by time; add `--execution` to read one node's calls. Use `workflows operations show` for one operation in full, including harness, model, effort, usage and timing.

### Compare plan versions

```sh
isagi workflows checkpoints list --run 42 --scope plan --json
isagi workflows checkpoints show 5 --json
isagi workflows checkpoints read 5 work/plan/plan.md
isagi workflows checkpoints read 8 work/plan/plan.md
```

Every checkpoint that captured the `plan` scope is one saved version of the plan. `workflows checkpoints show` lists each scope's files with their `sha256`; the plan changed once per consecutive pair whose hashes differ. Without a `plan` scope, count executions of the planning node in `workflows runs show` instead. Read two versions and compare them yourself; there is no diff command. A scope marked `missing` did not exist when that checkpoint was taken.

### Pauses, reloads and retries

```sh
isagi workflows runs events 42 --json
isagi workflows runs structure 42 --json
isagi workflows runs structure 42 --artifact-hash sha256:3b1f0e9d2c4a5b6c7d8e9f00112233445566778899aabbccddeeff0011223344 --json
```

Events show when the run was paused and resumed, when Resume or Retry reloaded newer code (`code_reloaded`, with the old and new build hashes), what each Retry repeated (`run_retried`), and every warning the run logged. Each execution names the `artifactHash` of the build that ran it; `workflows runs structure --artifact-hash` shows that build's declared graph.

Treat start and end times as elapsed time: look at waits and pauses before attributing time to model work. Unknown usage values are not zero.

## Controls

```sh
isagi workflows runs wait 42 --timeout 300 --json
isagi workflows runs advance 42 --execution 137 --json
isagi workflows runs advance 42 --execution 137 --answers '{"approve":true}' --json
isagi workflows runs pause 42 --json
isagi workflows runs resume 42 --json
isagi workflows runs retry 42 --json
isagi workflows runs cancel 42 --json
isagi workflows runs dismiss 42 --json
```

Read [Run recovery](run-recovery.md) before choosing a control. `wait` polls every second until the run finishes, pauses, hits a `user_continue` or `user_input` wait, or reaches `--timeout` (returning `{ outcome, run }` with exit status 0; runtime errors exit 1 immediately). `advance` answers a `user_continue` wait (omit `--answers`) or a `user_input` wait (pass `--answers` matching `run.current.wait.questions`, inline JSON or `@file`). `pause`, `resume`, `retry`, `cancel`, `advance`, and `dismiss` each return `{ run }`, the run's summary after the control.

## Troubleshooting

Runtime failures keep their code, reason, request ID and diagnostic data, and gain a `recovery`. Every failure's `recovery` names the next step; the codes the CLI itself reports:

| Code | Meaning |
| --- | --- |
| `cli_usage_invalid` | The command line was refused before any request. `context` names the command and, for a typo, `suggestions` and the valid commands or flags. |
| `runtime_unconfigured` | No runtime address: supply `--runtime-url` or use an Isagi terminal. |
| `runtime_unreachable` | Nothing answered at `context.runtimeUrl`. For `workflows checkpoints read`, stdout may be truncated. |
| `runtime_response_invalid` | The runtime answered in a shape this `isagi` does not understand, usually a version mismatch. |
| `origin_unresolved` | No Isagi process context and the current directory is not in a known worktree: pass `--origin`, `--project`, or `--worktree` explicitly. Run `isagi workspace show --json` to list IDs. |
| `filesystem_write_failed` | Writing to stdout failed; see `context.errno`. |
| `runtime_load_failed` | `isagi serve` could not load the runtime, usually native modules built for another Node version. See [serve](cli-serve.md). |

Report retrieved facts and unavailable data explicitly. Choose comparison scope and criteria with the user; workflow keys alone do not establish comparable runs.
