# 0008-mutation-ownership-and-read-composition

status: accepted
date: 2026-06-15

## Decision

Runtime services own mutations for the source facts in their domain. A service must not directly mutate another service's source-of-truth tables as a convenience.

Service boundaries are mutation boundaries, not read boundaries. Read-side code may join across service-owned tables to build API DTOs, workspace snapshots, surface detail, diagnostics, public events, or other projections. Reads do not imply ownership.

Persist source facts rather than derived product state where practical. User-facing status, status reasons, diagnostic codes, availability, and recovery affordances may be derived at read time from multiple source-fact tables.

When a durable entity points at a replaceable operational resource, the durable entity owns that pointer. The resource row should not know the product concept consuming it unless the resource domain itself needs that fact.

Cross-domain state changes should happen through explicit service APIs or domain events, not by one service silently writing another service's tables.

Deleting an entity ends the work other domains run in it inside the delete's own transaction, never through post-commit events: by the time such an event arrives, the links the delete cascaded or nulled are gone, so the dependent work can no longer be found. The deleting service owns the transaction and names a participant port; the dependent domain implements it with writes to its own tables, and the composition root wires it. A delete that tears processes down before removing its rows also ends that work before the teardown, so the teardown's effects cannot be mistaken for the work failing. To close the concurrent race, admission paths that start dependent work re-check inside their transaction that the target entity still exists, so a start either commits wholly before the delete (and is ended by it) or after it (and is refused).

## Motivation

Isagi's runtime state spans durable worktree-environment entities, disposable operational resources, Git/filesystem facts, persistence, and recovery behavior. These facts often need to be read together, but they should not all be mutable from everywhere.

Strict mutation ownership keeps service boundaries explainable and failures diagnosable. Read composition keeps the runtime practical: SQLite can join source facts into the projections the product needs without duplicating derived state into every table.

## Consequences

- Write paths must make the owned domain/table obvious.
- Read-model code may join across domains, but should remain read-only and projection-oriented.
- Derived product state should be centralized where practical instead of scattered across handlers and UI adapters.
- Durable entities may point at replaceable resources without requiring those resources to point back.
- Public runtime events should expose client-facing projections, not arbitrary internal facts.
- Linking to an entity with `on delete set null` or `cascade` is not enough for work that lives in it; that work ends through the delete's participant port.

## Examples

- Durable agent and terminal sessions own the pointer to their active PTY process, while PTY process rows stay generic and owner-unaware; read models join panes, sessions, and PTY processes to derive user-facing status and build API DTOs.
- Project, worktree, and surface deletion end dependent workflow runs through deletion participant ports wired at the composition root, running before any process teardown so dependent work is cleanly ended rather than misreported as failed.
