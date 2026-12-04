/**
 * Isagi's OpenCode plugin (A D-4, program design §3.3.1): a directory OpenCode loads through `plugins: [dir]`, whose
 * `server.js` appends eleven OpenCode bus event types, raw, to the hook ledger, filed under the session each belongs
 * to. It decides nothing else; `ledger.ts` interprets the records.
 */
import { resolve } from 'node:path';

import { appendHarnessEventSource, hookEnvironmentSource } from '../ledger.common.js';

export const openCodePluginDirectory = (dataRoot: string) =>
  resolve(dataRoot, 'harness-integrations/opencode/plugin');

/** The bus event types the plugin records; `ledger.ts` reads a subset, the rest are kept for diagnosis. */
export const openCodeRecordedEvents = [
  'session.created',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
  'experimental.job.updated',
] as const;

const packageJson = `${JSON.stringify(
  { name: 'isagi-opencode', version: '0.0.0', private: true, type: 'module', main: 'server.js' },
  null,
  2,
)}\n`;

/**
 * Appends are awaited one at a time in bus order, so when a record is visible every earlier recorded event is too
 * (the observer relies on it). An event with no owning session is not written; a throwing iterator ends recording
 * silently and OpenCode keeps running.
 */
export function openCodePluginSource() {
  return String.raw`${hookEnvironmentSource()}
${appendHarnessEventSource('opencode')}

const recordedEvents = new Set(${JSON.stringify(openCodeRecordedEvents)});

// The session an event belongs to, which names the ledger file it is filed under.
function owningSessionId(event) {
  const data = event && event.data;
  const id = data && (data.sessionID ?? (data.info && data.info.sessionID) ?? (data.form && data.form.sessionID));
  return typeof id === "string" && id ? id : null;
}

export default {
  id: "isagi-opencode",
  async setup(ctx) {
    const abort = new AbortController();
    (async () => {
      for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
        if (!event || !recordedEvents.has(event.type)) continue;
        await appendHarnessEvent(owningSessionId(event), event.type, safeJsonValue(event));
      }
    })().catch(() => {});
    return () => abort.abort();
  },
};
`;
}

/** The plugin directory's two files, written at runtime startup (ADR 0010 `harness-integrations`). */
export function openCodePluginFiles(dataRoot: string) {
  const directory = openCodePluginDirectory(dataRoot);
  return [
    { path: resolve(directory, 'package.json'), content: packageJson },
    { path: resolve(directory, 'server.js'), content: openCodePluginSource() },
  ];
}
