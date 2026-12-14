// Throwaway plan fixture for /__mock/chat (Issue #108): what Claude's ExitPlanMode carries, or the final
// message of a Codex or agy plan turn. Long on purpose, since real plans run to several screens.
import type { ReactNode } from 'react';

export interface PlanSection {
  readonly id: string;
  readonly title: string;
  readonly steps: number;
  readonly body: ReactNode;
}

const k = (text: string) => <span className="tok-k">{text}</span>;
const f = (text: string) => <span className="tok-f">{text}</span>;

export const PLAN = {
  title: 'Swap controllers without restarting the agent process',
  summary: (
    <>
      Switching a pane between Chat UI and Fluidcast restarts the agent today, because{' '}
      <code>switchController</code> always goes through <code>restartWithMode</code>. When the
      driver doesn&apos;t change, the worker can detach one controller and attach the other in
      place, keeping the session and any in-flight turn.
    </>
  ),
  files: [
    'apps/runtime/src/agent-session/controller.ts',
    'apps/runtime/src/agent-session/service.ts',
    'apps/runtime/src/harnesses/claude/sdk/worker.ts',
    'apps/runtime/src/harnesses/codex/sdk/worker.ts',
    'apps/runtime/src/agent-session/controller.test.ts',
    'apps/runtime/src/agent-session/service.test.ts',
  ],
  sections: [
    {
      id: 'context',
      title: 'Context',
      steps: 0,
      body: (
        <>
          <p>
            A pane&apos;s <strong>driver</strong> (<code>sdk</code> or <code>pty</code>) decides
            which process runs the agent; its <strong>controller</strong> (<code>chat</code>,{' '}
            <code>fluidcast</code> or <code>terminal</code>) decides who sends it prompts. Chat and
            Fluidcast share the <code>sdk</code> driver, so a switch between them needs no new
            process at all.
          </p>
          <p>
            Every switch currently calls <code>restartWithMode</code>, which kills the worker,
            resolves a native resume plan and starts again. That costs 2–4 seconds and drops any
            turn that was streaming.
          </p>
          <blockquote>
            Out of scope: changing how terminal ↔ chat switches work. Those change driver, so they
            keep the stop-and-resume path.
          </blockquote>
        </>
      ),
    },
    {
      id: 'worker',
      title: 'Worker: attach and detach controllers',
      steps: 4,
      body: (
        <>
          <ol>
            <li>
              Add <code>attach(controller)</code> and <code>detach()</code> to the SDK worker
              interface in <code>harnesses/types.ts</code>.
            </li>
            <li>
              Claude: keep the <code>query()</code> handle alive across a detach; buffer events
              while no controller is attached, capped at 2k events.
            </li>
            <li>
              Codex: the app-server connection already outlives a client; route notifications to
              whichever controller is attached.
            </li>
            <li>
              Replay buffered events to the new controller on attach, oldest first, then resume live
              delivery.
            </li>
          </ol>
          <div className="code-block">
            <div className="code-head">
              <span>harnesses/types.ts</span>
              <span>typescript</span>
            </div>
            <pre>
              <div>
                {k('export interface')} SdkWorker {'{'}
              </div>
              <div>
                {'  '}
                {f('attach')}(controller: Controller): Effect&lt;void&gt;;
              </div>
              <div>
                {'  '}
                {f('detach')}(): Effect&lt;void&gt;;
              </div>
              <div>{'}'}</div>
            </pre>
          </div>
        </>
      ),
    },
    {
      id: 'switch',
      title: 'Route switchController through it',
      steps: 3,
      body: (
        <>
          <ol>
            <li>
              In <code>controller.ts</code>, branch on <code>session.driver === next.driver</code>:
              same driver attaches in place, a different driver keeps{' '}
              <code>replaceDriverAndResume</code>.
            </li>
            <li>
              Save the new default controller to <code>config.yaml</code> only on a driver change,
              as today.
            </li>
            <li>
              Emit <code>controller_changed</code> with <code>{'{ restart: false }'}</code> so the
              pane can skip its reconnect animation.
            </li>
          </ol>
          <div className="code-block">
            <div className="code-head">
              <span>agent-session/controller.ts</span>
              <span>typescript</span>
            </div>
            <pre>
              <div>
                {k('export async function')} {f('switchController')}(session, next) {'{'}
              </div>
              <div>
                {'  '}
                {k('if')} (session.driver === next.driver) {'{'}
              </div>
              <div>
                {'    '}
                {k('return')} session.worker.{f('attach')}(next);{' '}
                <span className="tok-c">// zero restart</span>
              </div>
              <div>{'  }'}</div>
              <div>
                {'  '}
                {k('return')} {f('replaceDriverAndResume')}(session, next);
              </div>
              <div>{'}'}</div>
            </pre>
          </div>
        </>
      ),
    },
    {
      id: 'admission',
      title: 'Single writer: guard prompt admission',
      steps: 3,
      body: (
        <>
          <p>
            Two controllers must never both send prompts. A monotonic <code>generation</code>{' '}
            counter on the session makes a stale controller&apos;s writes fail closed.
          </p>
          <ol>
            <li>
              Bump <code>generation</code> on every attach; each controller holds the value it was
              attached with.
            </li>
            <li>
              Reject <code>prompt</code>, <code>steer</code> and <code>interrupt</code> whose
              generation doesn&apos;t match, with <code>controller_superseded</code>.
            </li>
            <li>
              Pending approvals and questions move to the new controller; answers from the old one
              are dropped.
            </li>
          </ol>
        </>
      ),
    },
    {
      id: 'ui',
      title: 'Pane feedback',
      steps: 2,
      body: (
        <ol>
          <li>
            Skip the reconnect overlay when <code>restart</code> is false; the action cluster just
            swaps its pressed state.
          </li>
          <li>
            Keep the transcript scroll position across the swap, so Fluidcast → Chat lands where you
            left off.
          </li>
        </ol>
      ),
    },
    {
      id: 'tests',
      title: 'Tests',
      steps: 4,
      body: (
        <ol>
          <li>Chat → Fluidcast mid-turn keeps the same worker pid and finishes the turn.</li>
          <li>
            A stale controller&apos;s prompt fails with <code>controller_superseded</code>.
          </li>
          <li>Buffered events replay in order after a detach longer than the turn.</li>
          <li>Terminal ↔ chat still stops, resumes and saves the default to config.yaml.</li>
        </ol>
      ),
    },
    {
      id: 'risks',
      title: 'Risks and open questions',
      steps: 0,
      body: (
        <ul>
          <li>
            The 2k event buffer may be too small for a long Codex turn with high verbosity; it could
            spill to disk instead.
          </li>
          <li>agy over ACP has no detach; Antigravity keeps the restart path until it does.</li>
        </ul>
      ),
    },
  ] satisfies readonly PlanSection[],
};

export const PLAN_STEP_COUNT = PLAN.sections.reduce((total, section) => total + section.steps, 0);

export function planMeta(): string {
  const words = 620;
  return `${PLAN.sections.length} sections · ${PLAN_STEP_COUNT} steps · ${PLAN.files.length} files · ~${Math.round(words / 230)} min read`;
}
