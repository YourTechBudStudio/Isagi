# Operate workspace, worktrees, commands, surfaces, and panes

Use `isagi workspace`, `projects`, `worktrees`, `commands`, `surfaces`, and `panes` to operate Isagi in the background without stealing focus from an open workbench UI. For runtime targeting, `--json` output, exit codes, and CLI error codes, see [CLI basics](cli-investigate-runs.md#runtime-and-output). Run `isagi <group> <command> --help` for exact flags.

## Target resolution and path rules

Commands that accept `--project` or `--worktree` default to the project or worktree containing the current directory when omitted; pass the explicit ID when operating from outside a worktree or against a remote runtime. Two exceptions are deliberate: `isagi workspace reconcile` with no `--project` reconciles every registered project, and `isagi worktrees delete` (and `delete preflight`) always require explicit `--project` and `--worktree` IDs so destructive removal never guesses from `cwd`.

`projects add <path>` and `projects relocate <projectId> <path>` resolve bare relative paths (`.`, `./repo`, `../other`) against the caller's current directory, while passing absolute paths and `~` / `~/...` paths verbatim so a remote runtime expands `~` on the runtime host. Quote `~` paths (for example `'~/code/my-repo'`) so the caller's shell does not expand `~` to a local path before `isagi` runs.

## Workspace and projects

```sh
isagi workspace show --json
isagi workspace context --json
isagi workspace reconcile --json
isagi workspace reconcile --project 1 --json
isagi projects add . --json
isagi projects add '~/code/my-repo' --json
isagi projects relocate 1 /new/path/to/repo --json
isagi projects delete 1 --json
```

Start with `isagi workspace show --json` to read project, worktree, and surface IDs. When running inside an Isagi pane or command, `isagi workspace context --json` returns the current project, worktree, surface, pane, or command (and fails with `not_in_isagi_context` outside Isagi). Only projects whose status is `missing` after reconciliation can be relocated; `projects delete` unregisters the project from Isagi without deleting files on disk.

## Worktrees and setup trust

```sh
isagi worktrees branches --project 1 --json
isagi worktrees setup preflight --project 1 --json
isagi worktrees setup trust --project 1 --hash sha256:abc --json
isagi worktrees setup trust --project 1 --hash sha256:abc --always --json
isagi worktrees setup trust --project 1 --disable --json
isagi worktrees open feat/cli --project 1 --base main --json
isagi worktrees open feat/cli --project 1 --base main --mode create_new --json
isagi worktrees delete preflight --project 1 --worktree 3 --json
isagi worktrees delete --project 1 --worktree 3 --json
isagi worktrees delete --project 1 --worktree 3 --force --delete-branch --json
```

When `worktrees open` fails with `setup_trust_required` or `setup_trust_mismatch`, run `worktrees setup preflight --json` to inspect the configured hooks and hash, then run `worktrees setup trust --hash <hash>` (add `--always` to trust the project permanently, or pass `--disable` to skip hooks) before retrying `worktrees open`. For `--base`, pass a branch name, `branch:<ref>`, `commit:<40-hex-sha>`, or `detached-worktree:<worktreeId>`.

Always place `preflight` immediately after `worktrees delete` (never put `--project` or `--worktree` before `preflight`). Run `delete preflight` first to check `isRoot` and `dirty`; root worktrees cannot be deleted (delete the project instead), and dirty checkouts require `--force`.

## Commands and logs

```sh
isagi commands list --worktree 3 --json
isagi commands run dev --worktree 3 --json
isagi commands spawn preview-a1b2 --command "pnpm preview" --worktree 3 --json
isagi commands spawn api-c3d4 --config '{"command":"pnpm dev --port $PORT","ports":[{"envVar":"PORT","paths":[{"label":"app","path":"/"}]}]}' --worktree 3 --json
isagi commands logs dev --worktree 3 --tail 100 --json
isagi commands restart dev --grace-period 30s --worktree 3 --json
isagi commands stop dev --worktree 3 --json
isagi commands stop dev --force --worktree 3 --json
```

Use `isagi commands spawn <name>` to hand off ad-hoc or throwaway servers and background processes during a turn instead of running a background shell process inside the agent turn; spawned commands get managed logs (`commands logs`), allocated ports and URL badges, and normal worktree lifecycle management. Pass either ergonomic flags (`--command`, plus optional `--cwd`, `--grace-period`, `--env`) or `--config <json|@path>` for the full command config; the two modes are mutually exclusive, and `isagi commands spawn --help` documents the complete `--config` schema. Pick a unique name (for example, append a short hex suffix such as `preview-a1b2`) to avoid `command_already_exists` collisions with configured or existing temporary commands in the same worktree. Temporary commands persist for the life of the worktree (surviving runtime restarts and staying visible after stop or exit so logs remain readable) and disappear when the worktree is deleted; if `.isagi/config.yaml` later defines the same name, `.isagi/config.yaml` takes precedence.

`commands stop` and `commands restart` honor the command's configured `gracePeriod` (defaulting to `10s`); pass `--grace-period <duration>` to override it for one call or `--force` to escalate directly to `SIGKILL` (the two flags are mutually exclusive). `commands logs` reads the command's trailing log lines remotely through the runtime (use `--tail` to adjust the line count).

## Surfaces and panes

```sh
isagi surfaces create --worktree 3 --title "Backend" --json
isagi panes start 7 --terminal --json
isagi panes start 7 --agent codex --model o3 --effort high --json
isagi panes split 12 --direction right --agent opencode --model anthropic/claude-sonnet-4-5 --worktree 3 --json
isagi surfaces show 7 --json
isagi surfaces rename 7 "Review" --json
isagi surfaces focus 7 --pane 12 --json
isagi panes delete 12 --surface 7 --json
isagi surfaces delete 7 --json
```

`surfaces create` creates an empty surface (`paneId: null`) without changing UI focus. Populate it with `panes start <surfaceId>` and add panes with `panes split <paneId> --direction <left|right|up|down>`. Always put positional IDs before boolean flags (`--terminal`) so a numeric ID is never parsed as a boolean flag's value.

`surfaces focus` is the one command that moves UI focus: open Isagi app windows select the surface's worktree and bring up the surface, or the pane given with `--pane`, leaving keyboard input with the user until they click into it. With no window open it changes nothing, so use it when the user should look at something now, not to arrange the workspace.

Both `panes start` and `panes split` eagerly boot the session's execution (a PTY, or an SDK session when the harness's `interface` is `gui`) before returning `{ worktreeId, surfaceId, paneId, title, agentSessionId, terminalSessionId }` without stealing UI focus. When passing `--model` or `--effort` with `--agent opencode`, `--model` must use `provider/model` format and `--effort` requires `--model` (OpenCode defaults its terminal agent to `build` when `--model` is set). An OS-level spawn failure still creates a recoverable `failed` session and returns exit status 0; run `isagi surfaces show <surfaceId> --json` to confirm the pane's session status is `running` rather than `failed`.
