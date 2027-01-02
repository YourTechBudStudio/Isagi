# Operate worktree commands

Use `isagi commands` to list, start, spawn, inspect logs for, restart, and stop managed commands in a worktree. Omit `--worktree` for the current worktree or pass `--worktree <id>` for another (see [Target resolution and path rules](cli-workspace-and-layout.md#target-resolution-and-path-rules)). For runtime targeting, `--json` output, exit codes, and CLI error codes, see [CLI basics](cli-investigate-runs.md#runtime-and-output). Run `isagi commands <command> --help` for exact flags.

## Run configured commands, read logs, and stop

```sh
isagi commands list --json
isagi commands run dev --json
isagi commands logs dev --tail 100 --json
isagi commands restart dev --grace-period 30s --json
isagi commands stop dev --json
isagi commands stop dev --force --json
```

`commands stop` and `commands restart` honor the command's configured `gracePeriod` (defaulting to `10s`); pass `--grace-period <duration>` to override it for one call or `--force` to escalate directly to `SIGKILL` (the two flags are mutually exclusive). `commands logs` reads the command's trailing log lines remotely through the runtime (use `--tail` to adjust the line count).

## Spawn ad-hoc background processes

```sh
isagi commands spawn preview-a1b2 --command "pnpm preview" --json
isagi commands spawn api-c3d4 --config '{"command":"pnpm dev --port $PORT","ports":[{"envVar":"PORT","paths":[{"label":"app","path":"/"}]}]}' --json
```

Use `isagi commands spawn <name>` to hand off ad-hoc or throwaway servers and background processes during a turn instead of running a background shell process inside the agent turn; spawned commands get managed logs (`commands logs`), allocated ports and URL badges, and normal worktree lifecycle management. Pass either ergonomic flags (`--command`, plus optional `--cwd`, `--grace-period`, `--env`) or `--config <json|@path>` for the full command config; the two modes are mutually exclusive, and `isagi commands spawn --help` documents the complete `--config` schema.

Pick a unique name (for example, append a short hex suffix such as `preview-a1b2`) to avoid `command_already_exists` collisions with configured or existing temporary commands in the same worktree. Temporary commands persist for the life of the worktree (surviving runtime restarts and staying visible after stop or exit so logs remain readable) and disappear when the worktree is deleted or the user deletes them from the commands panel (app-only, once the command is no longer running and while `.isagi/config.yaml` is readable); if `.isagi/config.yaml` later defines the same name, `.isagi/config.yaml` takes precedence.
