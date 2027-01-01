# Architecture

## Architectural shape

Isagi is a desktop app with a server/client architecture.

Electron (hosting the React web app) is the client. The core runtime is a server-style process that owns worktree, worktree-environment, process, PTY, agent-session, and persistence responsibilities.

This separation keeps the desktop experience local and direct while leaving room for remote execution later.

The runtime is the single network entry point. Its one origin carries the API, the editor (Code Server, which listens only on a UNIX socket in a directory private to the runtime's user and is reached through the runtime's `/editor/<id>/` proxy, never directly), the runtime-owned browser's streamed views, `/devtools/*` reverse proxy (forwarding to the runtime-managed Chromium's loopback debug port with runtime credentials stripped), and pane-scoped `/api/browsers/:id/cdp` WebSocket proxy, and, when `server.serveWebUi` is on, the web build that its launcher supplies. Every request is admitted by its `Host`: loopback, or a host listed in `server.allowedHosts`. With `server.auth.enabled`, an access guard after the Host and CORS checks also requires a credential on every route not marked public (health, login, web UI files, and `/api/browsers/:id/cdp`, which enforces its own unconditional per-pane capability token and `Origin` guard): a browser signs in for a session cookie, while the desktop window and every process the runtime launches carry bearer tokens the runtime trusts. There is no loopback exemption. This guards against other people on a trusted network; it is not hardened security. The runtime does not terminate TLS, so reaching it from another machine relies on HTTPS in front of it, for example `tailscale serve`.

## Client

The client is the React web app, hosted either by the Electron desktop shell or by a browser loading it from the runtime. The web app owns the interactive workbench experience:

- project/worktree/surface navigation
- command palette
- main and secondary windows
- panels and tabs
- terminal rendering
- agent, terminal, browser, editor, and artifact surfaces
- command status and logs UI
- attention badges and status UI
- user interaction flows

The client should frame the work, not become the source of truth for runtime state.

## Server/runtime

The server/runtime owns the operational side of Isagi:

- Git and worktree operations
- project/worktree discovery
- worktree environment restoration state
- process management
- PTY management
- command execution
- agent session lifecycle
- runtime-managed browser, DevTools proxy, and pane-scoped CDP proxy
- workflow execution and recovery
- runtime status
- state persistence
- integration boundaries with harnesses and future tool systems
- future remote execution path
- cached host inventory, harness launch policy, and explicit Docs reconciliation

The runtime is the place where Isagi understands what is running, where it is running, and which worktree/worktree environment it belongs to.

[Workflows](./workflow-engine.md) execute declared nested graphs within one durable run. The runtime owns their saved continuation, code versions, and the log of external operations; the client presents execution history and controls. Workflow continuity survives runtime restarts independently of the processes doing the work.

## Why server/client

A server/client architecture gives Isagi a cleaner boundary between UI and execution.

Benefits:

- Electron can remain focused on the desktop experience.
- Process and PTY handling can live outside UI concerns.
- Remote execution becomes possible without redesigning the product model.
- The same runtime concepts can support local and remote work later.
- Harness integrations can be isolated from the UI shell.

## Source-of-truth principle

Isagi should not over-own facts that already have a better source of truth.

For Git projects, Git remains the source of truth for checkout membership, branches, and HEAD. Isagi remembers projects, preferences, layout, and environment state, and reconciles its checkout records against Git.

Users may create, move, or delete Git worktrees outside Isagi. The runtime reconciles against those external facts rather than assuming Isagi is the only actor changing a repository.

For folder projects, the runtime owns one durable environment at the registered directory, including while the folder is missing. Reconciliation checks directory presence without Git and preserves the environment for same-path recovery. Both project kinds share the same tools and session model.

Project kind is determined at registration and remains fixed. New registration requires Git; unsupported or inconclusive classification is refused rather than treated as an ordinary folder.

## State categories

### Durable configuration

User and project preferences that should survive restarts.

Examples:

- global harness presets
- project command definitions
- project default worktree initialization behavior
- user preferences

### Rediscoverable repository and filesystem state

Facts that should be read from Git or the filesystem where possible.

Examples:

- Git-project checkout membership and paths
- Git branches and HEAD
- folder directory presence
- file existence

### Runtime process state

State that exists only while processes are alive.

Examples:

- running commands
- active PTYs
- live logs
- active agent processes
- resolved local HTTP URLs for running commands

If Isagi or the machine restarts, this state may be gone. Restoration means recreating or reopening the environment, not pretending child processes survived.

Resolved ports and URLs belong to the current running command incarnation. The runtime durably remembers each allocated endpoint's latest port only as a preference for a later launch; that persistence does not keep a process or URL alive and does not reserve the port.

### Restorable environment/UI state

State that helps recreate the user's room.

Examples:

- last active worktree
- last active surface within each worktree
- last active agent session metadata, where available
- panel/window layout
- open surfaces
- remembered artifact paths
- command history needed for restoration

## Runtime/client and data upgrades

Use matching runtime/client builds and forward-only database upgrades. Historical projects remain Git projects, including missing ones; clients do not infer missing project kinds, and older code cannot safely use folder-project data.

## Integration posture

Isagi should integrate with existing harnesses rather than replacing them.

The baseline integration should be able to launch a harness in the right worktree and show it as an agent session. Deeper integration can be harness-specific:

- resume/session IDs
- waiting-for-user detection
- richer lifecycle events
- hooks or status signals

When a harness does not expose deeper metadata, Isagi should degrade gracefully instead of making the whole product depend on perfect integration.

## Non-goals for this document

This document does not define:

- exact package/module layout
- database schema
- IPC protocol
- process supervisor implementation
- terminal rendering library
- final harness adapter API

Those details should emerge through implementation while preserving the architecture boundary described here.
