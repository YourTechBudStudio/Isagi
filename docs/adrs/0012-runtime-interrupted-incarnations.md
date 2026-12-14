# 0012-runtime-interrupted-incarnations

status: accepted
date: 2026-10-20
updated: 2026-12-14

## Decision

A process incarnation that ended because the runtime itself stopped or crashed is an interruption, not an outcome. Its durable entity comes back with a new incarnation and never presents the interrupted one as an error for the user to repair.

Real endings while the runtime stays up (exits, user kills, failed launches, or in-session crashes) stay visible outcomes with each domain's normal recovery affordance.

Relaunching the entity does not pretend the old process survived: any run or turn still open when the runtime stopped still closes honestly as interrupted or stopped in history.

The rule ("runtime stop means come back") is universal, while when and how to relaunch stays with each domain according to its cost:

- **Sessions (agent and terminal):** relaunch eagerly at startup when pane-bound, and lazily when opened or attached.
- **Commands:** remain suspended rather than failed, resuming with worktree activation (or immediately at startup for commands configured to survive worktree switches).
- **Editor contexts:** return to idle at boot and relaunch on demand when their pane asks.

## Motivation

ADR 0006 makes the durable entity the continuity unit and the process replaceable. Before this decision, entity kinds disagreed on what a runtime restart meant: sessions came back, the editor showed a dead Code Server until the user pressed Retry, and commands were marked failed. A runtime restart says nothing about the work a process was doing, so presenting it as that work's failure is dishonest, and asking the user to repair what the runtime broke is friction with no decision in it.

Sharing the rule rather than the relaunch mechanism keeps each domain's ownership intact (ADR 0008): commands own runs, ports and activation; the editor owns its endpoint and readiness; sessions own harness resume and interface restoration.

## Consequences

- Any new entity kind with a replaceable process incarnation follows the same rule and decides only when to relaunch, not whether.
- Eager versus lazy restoration follows each entity's cost and stays local to its domain.
- History remains truthful even when recovery is automatic.
- Concrete detection mechanics (such as PTY termination reasons or in-memory SDK liveness) live in code rather than this ADR.
