# 0014-background-job-time

status: accepted
date: 2026-12-25

## Decision

A background job is work the chat UI shows beside the conversation: a background shell command, a sub-agent, a workflow or a swarm. How long it worked is a fact about the job, recorded by the harness's SDK driver and shown by the client, which never works it out from anything else.

### What counts as a time

A job's start and end come from one of two sources:

- the harness's own record, such as a transcript row, a completion notice or a session store;
- Isagi seeing it happen, live, when the harness records no time.

The harness's record wins when both exist, because Isagi can hear of an end long after it happened: the machine slept, or the agent was busy.

The moment Isagi reads a record is never a job time. Code that rebuilds a job from stored records does not read the clock, so opening the same session twice gives the same times.

### Missing evidence is unknown

A driver that has no evidence for a time says so. It does not fall back to the current time, to zero, or to a nearby time that means something else. The main case is a process that ended without recording it: agy writes its "stopped" notice when it comes back, which can be days later, so that notice says a job was cut off, not when.

### Stretches

A sub-agent can finish or be cut off, then be put back to work. A job is therefore a list of stretches, each with its own start and one of three states:

- **running**, still at work;
- **ended**, at a recorded time;
- **end unknown**, over, with the last sign of work when there is one.

The job's time is its stretches added together. The gaps between them are not work and are not counted. When part of the work has no known length, the total is shown as a minimum ("at least 1m 00s"), and when none of it can be timed, no time is shown.

A swarm is one span, from its first post to its end. Its agents work in parallel, so adding their times would give a number longer than the person waited.

### One owner

The spawn record owns a job's status and stretches. Its workflow state holds only what is specific to workflows (phases, agents, script) and carries neither, so a row, the Overview and the sidebar cannot disagree.

## Motivation

Finished jobs showed no time, and the recorded times underneath were wrong. The shared contract required a start time, so replay code with no evidence recorded the current time, and a command that ran for 95 seconds could read as zero seconds or as three hours depending on when the chat was opened. A single start and end also could not describe an agent that was suspended and later resumed.

## Consequences

- Turn times are unaffected. They stay on the runtime's clock (ADR 0007), and waiting and retry follow ADR 0009.
- Time the machine slept while a job was running is counted, because the harness records do not separate it.
- Some reopened jobs show no time or a minimum. How often depends on what each harness records.
- A new driver, or a new kind of job, states where its start and end come from and represents what it cannot know.
- The helpers in `apps/runtime/src/harnesses/drivers/sdk/job-stretches.ts` apply these rules for every driver and take every time as an argument.
