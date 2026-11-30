# Isagi

Isagi is a desktop app for resumable worktree-based development environments. Electron is only a client: the runtime (`apps/runtime`, local or remote) owns all operational work, including Git, worktrees, PTYs, commands, agent sessions, workflows and persistence.

## Rules

- Before coding, read `docs/engineering-guidance/README.md`, `docs/engineering-guidance/principles.md` and `docs/engineering-guidance/how-to-use.md`, then the lenses in `docs/engineering-guidance/lenses/` relevant to the change. Read `docs/adrs/README.md`, an index, and only the ADRs relevant to the task.
- Never hard-wrap prose in Markdown files. Keep each paragraph and list item on one source line.
- After code changes, run `pnpm check` (each package also has its own `check` command). Use `pnpm fix` to fix formatting issues.
- Don't run state-changing Git commands unless the user explicitly asks. Read-only Git (diffs, status, commit history, etc.) is allowed.
- When a change alters what an agent can configure or do, or a concept it reasons about, update the `isagi-docs` skill (`apps/runtime/src/harnesses/skill-content/`) as [ADR 0013](docs/adrs/0013-isagi-docs-skill-scope.md) describes.
- The workflow SDK and verifier (`@yourtechbudstudio/isagi-workflow-sdk`, `@yourtechbudstudio/isagi-workflow-verifier`) form one cross-cutting public contract with the runtime loader, workflow documentation, the `isagi-docs` skill and the canonical scaffold (`packages/workflow-verifier/fixtures/minimal-workflow`). A change to SDK exports or types, verifier behavior or the receipt format keeps all of those in sync, even though their package versions and release timing differ. Do not bump either package for unrelated app releases.
