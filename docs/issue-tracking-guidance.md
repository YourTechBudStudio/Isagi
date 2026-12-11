# Issue tracking

All epics and stories live in GitHub issues in `YourTechBudStudio/Isagi`. Use issue numbers and URLs as identifiers, and `gh` or `gh api` to manage them. No separate local issue copies, Projects, or milestones by default.

Titles are bare product outcomes with no type prefix; suffix a candidate epic with `(candidate)`.

## Labels and relationships

| Issue | Required labels                                                            | Optional labels                               |
| ----- | -------------------------------------------------------------------------- | --------------------------------------------- |
| Epic  | `type: epic`                                                               | Either `epic: candidate` or `epic: committed` |
| Story | `type: story` and exactly one of `story: implementation` or `story: spike` | —                                             |

An epic without a commitment label is undecided. Stories contributing to an epic belong to it through GitHub's native parent/sub-issue relationship. Standalone stories are allowed when no meaningful larger epic is needed; do not create an epic solely to wrap one story. Use native blocked-by relationships for dependencies, including between standalone stories and epic-owned stories, rather than restating them in bodies; bodies carry only the nuance a bare relationship cannot express, such as what a dependency does and does not gate.

Create candidates only when explicitly requested. Record their possible outcome, value, deferral reason, and resumption context; give them no stories. After shaping and approval, replace `epic: candidate` with `epic: committed`.

## Issue contents

**Epics:** goal, value and rationale, scope and exclusions, completion condition, and consequential decisions or uncertainty.

**Stories:** outcome, contribution to the epic, observable acceptance checkboxes, and enough context, constraints, evidence, and rationale to resume independently. Implementation stories deliver vertical slices; defer dependent stories until uncertainty is resolved.

**Spikes:** also identify uncertainty, decisions enabled, and affected work. Acceptance requires findings, evidence, limitations, alternatives, and remaining questions, followed by user review and approved epic/story updates. Persist these before closing, including rationale for retaining existing scope.

## Maintaining and closing work

Before work, read the issue, parent, relevant comments, and dependencies. Keep bodies current through focused edits; preserve user context and material history in comments. When splitting, moving, replacing, or removing stories, explain why, link replacements, and update relationships.

- **Open:** unfinished, not necessarily implementation-ready.
- **Completed:** the outcome is fulfilled. An epic must meet its completion condition, not merely have all current stories closed.
- **Not planned:** abandoned or superseded; record the rationale and add the `wontfix` label.

Labels remain independent of open/closed state.

## Approval and verification

Present proposed writes and obtain explicit approval before publication or updates. An explicit request to save counts; agreement on direction or a request to close a spike alone does not. Verify writes and relationships before reporting success.

## Commands

Most operations are ordinary `gh issue create`, `gh issue edit --parent`, `gh issue comment`, and `gh issue close`. Dependencies have no `gh issue` surface and need the REST API, which takes the blocker's database ID as a typed integer field, not its issue number:

```
gh api repos/YourTechBudStudio/Isagi/issues/<issue>/dependencies/blocked_by -F issue_id=$(gh api repos/YourTechBudStudio/Isagi/issues/<blocker> --jq .id)
gh api repos/YourTechBudStudio/Isagi/issues/<issue>/dependencies/blocked_by --jq '.[].number'
```

Use GitHub's native Issue Artifacts feature to attach HTML or Markdown artifacts (`type: "embedded_html"`) directly to issues via the REST API (or `gh issue artifact create` when available):

```
gh api -X POST repos/YourTechBudStudio/Isagi/issues/<issue>/artifacts -H "Accept: application/vnd.github+json" --input -
# JSON body: {"type":"embedded_html","name":"<title>","body":"<html string>"}
gh api repos/YourTechBudStudio/Isagi/issues/<issue>/artifacts --jq '[.[] | {number, name, type, html_url}]'
```

Pass bodies and comments with `--body-file`; inline `--body` mangles multi-line Markdown.
