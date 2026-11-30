import { appendHarnessEventSource, hookEnvironmentSource } from '../ledger.common.js';

/**
 * The Pi extension: it records `agent_start`, `agent_end` and, for `/new`, `session_start`
 * with `reason: "new"`, each as received. No `harness.json` writer, no synthesised `agent_error` and no `message_end`
 * listener: turns and outcomes come from OSC 7501, identity from the Pi identity tracker.
 */
export function piExtensionSource() {
  return String.raw`${hookEnvironmentSource()}
${appendHarnessEventSource('pi')}

async function observeAgent(nativeEvent: string, ctx: any) {
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  await appendHarnessEvent(sessionId, nativeEvent, { nativeEvent });
}

async function observeSessionStart(event: any, ctx: any) {
  if (event?.reason !== "new") return;
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  await appendHarnessEvent(sessionId, "session_start", {
    nativeEvent: "session_start",
    reason: "new",
    previousSessionFile: typeof event?.previousSessionFile === "string" ? event.previousSessionFile : null,
  });
}

export default function (pi: any) {
  pi.on("agent_start", async (_event, ctx) => observeAgent("agent_start", ctx));
  pi.on("agent_end", async (_event, ctx) => observeAgent("agent_end", ctx));
  pi.on("session_start", async (event, ctx) => observeSessionStart(event, ctx));
}
`;
}
