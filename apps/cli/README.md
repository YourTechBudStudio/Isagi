# @yourtechbudstudio/isagi

`// the whole pitch, from a terminal`

Isagi gives you resumable, worktree-based rooms for coding agents. This package is the `isagi` CLI: it both operates a running Isagi runtime (worktrees, commands, surfaces, panes, interactive agent sessions, and workflows) and runs one (`isagi serve`). Built for shells, scripts, and agents calling plays in the background without stealing focus from the desktop app.

## Install

Requires Node.js ^24 || ^26.

```sh
npm install --global @yourtechbudstudio/isagi
```

Terminals and agents launched by Isagi already have `isagi` on `PATH` with `ISAGI_RUNTIME_URL` and `ISAGI_RUNTIME_TOKEN` set for you.

## Command groups

| Group       | What it does                                                              |
| ----------- | ------------------------------------------------------------------------- |
| `workspace` | Show the full workspace snapshot or reconcile projects against disk       |
| `projects`  | Register, relocate, or unregister projects                                |
| `worktrees` | List branches, trust setup hooks, and open or delete worktrees            |
| `commands`  | List, run, restart, stop, and read logs for worktree commands             |
| `surfaces`  | Create, inspect, focus, rename, or delete worktree surfaces               |
| `panes`     | Start or split agent and terminal panes, or remove them                   |
| `agents`    | List, prompt, await, read, interrupt, and switch interactive agents       |
| `workflows` | List, launch, wait on, control, and inspect workflow runs and checkpoints |
| `serve`     | Run an Isagi runtime in the current process                               |

Run `isagi --help` or `isagi <group> <command> --help` for exact flags and examples. If you are an agent driving Isagi, the bundled `isagi-docs` skill covers safe sequences and judgment.

## A few plays

```sh
# Open a worktree, create a surface, and boot a background agent pane
isagi worktrees open feat/cli --project 1 --base main --json
isagi surfaces create --worktree 3 --title "Backend" --json
isagi panes start 7 --agent codex --json

# Find agents waiting on you, and bring one up in the app
isagi agents list --attention waiting --json
isagi surfaces focus 7 --pane 12 --json

# Prompt the agent, wait for the turn to settle, or interrupt and steer
isagi agents send 9 "Summarize the failing tests" --wait --json
isagi agents interrupt 9 --json
isagi agents reply 9 --json

# Run a worktree command or follow a workflow run
isagi commands run dev --worktree 3 --json
isagi workflows runs wait 42 --timeout 300 --json
```

## Targeting, output, and exit codes

Client commands talk to `ISAGI_RUNTIME_URL` or `--runtime-url <url>`. When `--worktree`, `--project`, or `--origin` is omitted, most commands resolve the target from `ISAGI_RUNTIME_TOKEN` inside an Isagi pane or command and fall back to matching the current working directory outside Isagi. Pass `--json` for single-line machine-readable results and structured errors (`{ "error": { code, message, recovery, ... } }`); every failure carries a concrete next step in `recovery`. Exit status is `0` on success, `1` on a runtime or local failure, and `2` on a refused command line.

## Run a runtime

```sh
isagi serve
isagi serve --port 11299
isagi serve --host 0.0.0.0 --data-dir ~/isagi-server
```

`isagi serve` runs until stopped (Ctrl-C or SIGTERM) and prints `ISAGI_RUNTIME_READY` with its URL once it listens.

| Flag                           | Environment variable | Default                                                |
| ------------------------------ | -------------------- | ------------------------------------------------------ |
| `--host <address>`             | `ISAGI_HOST`         | `server.host` in `config.yaml`, else `127.0.0.1`       |
| `--port <0-65535>`             | `ISAGI_PORT`         | `server.port` in `config.yaml`, else `0` (a free port) |
| `--data-dir <path>`            | `ISAGI_DATA_DIR`     | `~/.isagi`                                             |
| `--allowed-origins <origin,…>` | —                    | none                                                   |
| `--web-root <path>`            | —                    | the copy bundled with `isagi`; every runtime serves it |

A flag beats its environment variable, which beats `config.yaml` in the data directory, which beats the default.

## License

Except where otherwise noted, this package is licensed under the Apache License 2.0 (`LICENSE`). The bundled web UI icon and favicon files (`web/favicon.ico`, `web/favicon-32x32.png`, `web/favicon-192x192.png`, `web/favicon-light-32x32.png`, `web/favicon-light-192x192.png`, `web/icon-512.png`, `web/icon-maskable-512.png`, and `web/apple-touch-icon.png`) are licensed separately under the Creative Commons Attribution 4.0 International License — see `LOGO-LICENSE.md` and `NOTICE` included in the package.

## More

https://github.com/YourTechBudStudio/Isagi

`// built for developers who ship`
