# 0006-durable-worktree-environment-entities

status: accepted
date: 2026-06-15
updated: 2026-12-14

## Decision

Worktree environments own durable, restorable entities that are attached to surfaces and panes. These entities preserve the user's room across runtime restarts and, where possible, machine restarts.

Agent sessions are the first concrete durable entity in this model. Future terminal sessions, browser surfaces, editor contexts, artifact surfaces, commands, and other worktree-environment entities may follow the same layering when they need restoration behavior.

A durable entity may have an active PTY process, browser process, editor process, command process, or other process incarnation. That active process is replaceable. The durable entity is the continuity unit.

## Motivation

The product model says a worktree should feel like a resumable room, not a plain folder. That room contains surfaces, panes, agent sessions, terminals, commands, artifacts, attention, and restoration metadata. Process state alone cannot provide that continuity because processes can disappear when the runtime restarts, the machine restarts, a backend degrades, or an external tool exits.

Putting durable restoration identity above process incarnations lets Isagi recreate the environment honestly. The UI can keep the pane visible, the runtime can decide whether and how to recreate the active process, and failures can be shown as recoverable states instead of silently deleting the user's context.

## Consequences

- Durable entity records belong to the runtime-owned worktree environment state.
- Surfaces and panes attach to durable entities, not directly to process records, whenever the user-facing concept is meant to survive process loss.
- An agent session persists independently of its active process incarnation (PTY or SDK session).
- A durable entity may point to its current active process incarnation when one exists.
- Initial pane creation eagerly boots the session's active process incarnation (PTY or SDK session, according to its resolved interface) before binding the session to the pane, so background or CLI-created panes run immediately without waiting for a client attach and a concurrent attach cannot preempt per-invocation launch options; for a fresh SDK session, eager boot runs the Phase 1 capability handshake and workspace skill discovery without emitting `SessionStarted` or capturing a durable native session ID until the first prompt (ADR 0007). Drivers whose protocol supports zero-session discovery (such as Claude and Codex) create no native session in Phase 1; drivers whose protocol only exposes workspace skills and capabilities on a session (such as Antigravity ACP's `session/new` → `available_commands_update`) may pre-warm a driver-private unprompted session and reuse it on the first prompt. When a person explicitly chooses `/resume` to replace the conversation in a pane with an existing native session, the runtime records `SessionResumed` at launch so the chosen target survives restart even before a new prompt is sent (ADR 0007). Pre-bind launch failures roll back the newly created surface or pane; OS spawn failures still leave the durable entity visible in a recoverable failed state.
- After process loss, opening or attaching to a durable entity lazily creates a new process incarnation (alongside startup restoration for runtime-interrupted incarnations in ADR 0012).
- The runtime names an entity's current process incarnation with an opaque token, on the entity's projection and on its attach stream. A client presentation is valid for one incarnation; clients compare tokens for equality only and re-attach when the token changes.
- An automatic re-attach may only rejoin the existing live incarnation. It never launches a process, relocates a session, takes over another attachment, or moves focus; those stay with explicit user actions such as opening a pane, Reconnect or Resume.
- Accepted limitation: if the rejoined process exits between the runtime accepting the rejoin and the stream attaching, the previous presentation's output is lost.
- An agent session has one controller at a time (chat UI or voice) and runs on one driver at a time (terminal or SDK), as ADR 0007 defines. Paths that create, attach to or write to a terminal incarnation refuse when the session isn't running on the terminal driver. A request that acts on a controller carries the controller identity it was issued under, and the runtime refuses it, before any side effect, if that controller is no longer current.
- Restoration failure leaves the durable entity visible with a recoverable state and diagnostics.
- Future terminal, browser, editor, artifact, or command restoration should use this layer rather than overloading PTY or process records.
- Worktree-environment restoration should remain explicit operational work owned by the runtime. The frontend may request restoration by opening or attaching to a pane, but it must not infer operational state from persisted active context.

## Notes

This ADR does not require every surface or pane to have complex restoration behavior immediately. It defines the layering for entities that need it. A simple terminal session may initially recreate a fresh shell when opened after process loss, while an agent session may resume through harness-specific session identity.
