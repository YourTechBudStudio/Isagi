# 0013-isagi-docs-skill-scope

status: accepted
date: 2026-11-29

## Decision

The `isagi-docs` skill (`apps/runtime/src/harnesses/skill-content/`) is documentation for a consumer agent: an agent acting for the user that drives Isagi through files, the `isagi` CLI and the workflow SDK, without the UI and without the source code. It applies the same way when Isagi launched the agent and when it runs elsewhere. It is not for ordinary development work that merely happens inside an Isagi worktree.

### Scope

The skill covers what a user can configure or do: global and project config, authoring and verifying workflow packages, operating and investigating runs, and running a runtime. Internals stay out (runtime services, tables, PTY backends, source paths, how a feature is built) unless an agent must act on one, such as the data root or where a config file lives.

The goal is for the CLI to do everything the UI can. Until it does, the skill names a UI step only when a task cannot finish without the user doing it in the app, and marks it as app-only. When a UI-only action gains a CLI equivalent, the skill replaces the UI step with the command.

Features that do not exist yet stay out of the skill, so agents do not build configs or workflows on behavior that is not there.

### Ownership

The skill owns judgment; the sources an agent can read own mechanics.

- The config schemas, shipped verbatim inside the skill, own fields, defaults, ranges, enum values and per-field rules.
- The installed SDK declarations and their TSDoc own workflow signatures and types.
- `isagi --help` owns command syntax and flags.
- The skill owns what those cannot say: which option to choose when, interactions across fields or files, where a file lives and when a change takes effect, lifecycle, safe sequences across commands (what to read or verify first, how to recover), and gotchas that cause wrong edits.

`isagi --help` does not carry the CLI's output contract, so the skill states it once, in its CLI references: the JSON result and error document, exit statuses and pagination.

When a fact about one field or type is missing, it is added to the schema description or TSDoc, not to prose. When prose and a schema, type or help disagree, the source wins and the prose is fixed. The skill names a command, field or export instead of restating it, and inlines a mechanical fact only when getting it wrong would break a config, lose work or mislead the user.

### When a change updates the skill

A change updates the skill in the same change when it:

- adds or changes the meaning of a concept an agent must reason about, such as a config section, a workflow construct (placement, checkpoint, wait, outcome), a run state or a run record (executions, operations, events);
- adds a capability an agent would not reach for unprompted, or changes when one capability should be chosen over another;
- changes a path, which file a setting lives in, or when a change takes effect;
- changes a safe sequence: what must be read or verified first, or how to recover after a failure or a restart;
- makes a previously unsupported request supported, or the reverse, including a UI-only action gaining a CLI equivalent;
- changes the CLI output contract;
- renames or removes a command, flag, config key, SDK export or error code the skill names.

Everything else stays in the schemas, TSDoc and help: new fields and flags whose descriptions explain them, defaults, limits, and wording those sources already carry.

## Motivation

A consumer agent cannot read the source, so anything Isagi can do that the skill and its referenced sources do not reveal is effectively unavailable to it. A feature the skill never mentions goes unused by agents that do not know to reach for it. A skill that restates schemas, types and help drifts from them, and a skill that grows with every field becomes too long for an agent to read selectively. Splitting judgment from mechanics keeps each fact in the one place that is generated, compiled or decoded, and keeps the skill small as Isagi grows.

Making the update part of the change, rather than a later docs pass, is what keeps an installed skill honest: it ships with the runtime and is reconciled into each selected harness's skill directory, so an installed copy describes the runtime that installed it.

## Consequences

- Review of a user-facing change asks whether it changes what a consumer agent can do or decides, not whether it is documented somewhere.
- Tests already check the mechanics the skill does carry: TypeScript fences compile against the SDK (`isagi-docs-examples.test.ts`), YAML fences decode against the config schemas, every `isagi …` shell line parses, and every CLI error code is explained in a CLI reference (`isagi-docs-cli.test.ts`). Whether the skill's judgment is still right cannot be checked mechanically and remains a review responsibility.
- The skill is one party to the workflow SDK and verifier contract (root `AGENTS.md`); an SDK or verifier change that alters what an agent writes or runs updates the skill under both rules.
- CLI parity work removes app-only steps from the skill as it lands.
- How to write the skill (routing, examples, style and file mechanics) lives in `apps/runtime/src/harnesses/skill-content/AGENTS.md`.
