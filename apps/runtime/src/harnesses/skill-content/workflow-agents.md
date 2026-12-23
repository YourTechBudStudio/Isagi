# Agents in workflows

Exact capability, result and prompt types are in the installed `operations.d.ts` and `launch.d.ts`. Worked shapes are in [Recipes](workflow-recipes.md).

## Visible sessions do the work

Use interactive agent sessions (`spawnAgentSession`, `sendAgentPrompt`, then `wait.agentTurn`) for all real work: writing, implementing, reviewing, fixing, committing. They run in panes the person can watch, and when a turn goes wrong the person can step in and finish it by hand.

Use `runHeadlessAgent` only for classification: a short, unattended judgment over text the workflow hands it, such as routing a reply as `approved`, `revise` or `needs-human`. A headless agent should not change files or run tools with external effects. When a check can be deterministic (a file exists, a schema validates), check it in an operation instead of asking a model.

An OpenCode headless run cannot ask for permission, so OpenCode refuses any request that needs it; the run still succeeds and its reply explains the refusal. Check the reply, not only the status.

## Choosing an agent per task

Give each prompt one objective, then decide whether it goes to an existing session or a fresh one by asking whether the next task gains from what the session already holds.

- **Existing session** when the task builds on context no file holds: bouncing between a planner and an implementer within a phase, a reviewer re-checking the fixes it asked for, turning decisions made with the person into documents, or asking the agent that did the work to explain or correct it.
- **Fresh session** when the task's inputs live in files or should be judged independently: moving from one artifact to the next, such as architecture to program design, each phase of a plan, independent items, or a review that should not share the author's reasoning. A clean context stays focused, carries no stale assumptions and does not run out of room on long workflows.

## Sessions

| Need | Do |
| --- | --- |
| A new agent | `spawnAgentSession` with a harness, an optional model and effort, and the first prompt. Persist the returned `agentSessionId` and `paneId`. |
| Further turns in the same context | `sendAgentPrompt` to the stored `agentSessionId` when the session's context helps the next turn ([Choosing an agent per task](#choosing-an-agent-per-task)), such as loop rounds where each role keeps its context and the person sees one pane per role. |
| Clean context per item | Spawn a fresh session per item and close its pane once its result checks out. |
| The agent the workflow was launched from | Read `origin.agentSessionId` in `parse`. The workflow does not own its pane; never close it. |
| A step the person drives | Spawn the session, then `wait.userContinue` while the person works with it. |

Pass `model` and `effort` in their own fields on `spawnAgentSession` and `runHeadlessAgent`. For `runHeadlessAgent` or terminal panes, omitting either uses the harness default; for GUI panes (`interface: gui`), omitting either inherits the person's last-used setting across sessions before falling back to the harness default, so pass `model` and `effort` explicitly when a workflow needs a deterministic choice. Keep them separate — pass the base model name in `model` and the reasoning level in `effort` rather than encoding effort into `model` (even when a harness's model listing shows effort-suffixed IDs, as `agy models` does) — and Isagi prepares the appropriate flags for each harness.

Close panes the workflow created once their work is accepted ([check, then close](workflow-recipes.md#smaller-shapes)); leave a pane open when its step fails so the person can look. Persist Isagi handles, never provider-native session IDs.

## Which turn answers a wait

Send one prompt per controlled turn and let it settle before the next prompt or a harness conversation reset or switch. The latest turn that started at or after the prompt answers the wait: while it runs the wait keeps waiting, an ended turn delivers `ended`, a failed one `failed`, and a dead session `interrupted` with `session_died`. A newer turn replaces an older one, so if the person finishes the agent by hand after a failure, re-arming `wait.agentTurn` on the same target picks up their turn, also on Resume and Retry. Re-arming without a new turn finds the same failed turn again.

If Isagi lost part of an agent's status, the wait keeps waiting until a turn it can trust answers; the next turn may not count, so prompt or Continue again. In Claude and OpenCode, a background command or shell started in a turn keeps that turn open and the agent busy until it ends: the wait answers with the agent's follow-up, and prompts are refused meanwhile. That includes a Claude monitor and a command OpenCode moved to the background after its 2-minute timeout. Prompt workflow agents to avoid long-lived background work. In Antigravity, a turn that uses a swarm ends once every agent has gone quiet, so the wait answers after the swarm's work; if the coordinator wakes itself later, its reply is a new turn, which a wait that has already answered does not see.

`sendAgentPrompt` drives the session's active chat controller (`terminal` or `gui`), so it fails while the pane is in Fluidcast voice mode; switch the pane back to `gui` or `terminal` and Retry. A prompt sent before the pane switched away keeps waiting; cancel the run to get out.

Isagi records every spawn, prompt, headless launch and pane close with its full request, plus the agent's last reply when its turn is delivered, so a run's dialogue is readable later without author code.

## Prompts

Before writing a prompt, read the provider's current prompting guide for the model that agent runs; models differ in what they need spelled out. Give each agent a goal, its inputs (paths, prior review), constraints, acceptance criteria and a closing signal you can classify, such as an exact final line. Tell unattended or long-running agents to finish and state any blocking question in their reply rather than asking mid-turn; put the human decision in a graph wait. Keep authorization boundaries explicit when work can have external effects.

A classification prompt states that it is an unattended routing judgment, includes the text to judge, lists the routes in precedence order, and asks for an exact JSON shape. Classify what the reply says rather than the stage you expect: agents skip ahead, repeat work or raise a decision early, so every route stays valid on every call. Use one classifier with one route set for a role wherever its replies are judged, and route every outcome from every point; don't build a narrower classifier for an early stage. Parse it strictly (exact keys and allowed values), log parse failures with context, and treat an unparseable or failed judgment as a routable result. Read the text to judge in an earlier node with [`latestAssistantTurn`](workflow-recipes.md#read-a-reply); no reply is a failure, not success.

## Prompt modifiers

`spawnAgentSession`, `sendAgentPrompt` and `runHeadlessAgent` accept `modifiers` next to `prompt`; at least one non-blank prompt or modifier is required. Use plain names without a leading `/` or `$`, whitespace or control characters; Isagi renders the native token. Skills stack in order; a command must be the only modifier and must start an agent turn, so UI-only commands like `/help` or `/model` never satisfy a turn wait. Isagi does not check that the skill or command exists.

```ts
import type { WorkflowPromptInput } from '@yourtechbudstudio/isagi-workflow-sdk';

export const reviewInput = {
  modifiers: [{ kind: 'skill', name: 'review' }],
  prompt: 'Review the diff against the acceptance criteria.',
} satisfies WorkflowPromptInput;
```

Use `setUiFeedback` when the business-facing phase changes, not at every internal step. Before failing deliberately or asking the person, explain the problem and the next action in feedback and `log` the details; edges cannot call either.
