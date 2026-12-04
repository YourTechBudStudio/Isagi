/**
 * Test support: runs a generated plugin `server.js` over a list of bus events, as OpenCode would deliver them, with a
 * fake `ctx.event.subscribe`. Used by the plugin-source test and by the uncommitted fixture build script, which
 * regenerates ledgers from raw bus dumps with the production writer. Not used by production code.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import type { AgentSessionHarnessJsonlRecord } from '../ledger.js';

interface PluginModule {
  readonly default: {
    readonly id: string;
    readonly setup: (ctx: {
      readonly event: {
        readonly subscribe: (options: { readonly signal: AbortSignal }) => AsyncIterable<unknown>;
      };
    }) => Promise<() => void>;
  };
}

/**
 * Writes `source` to a fresh module file in `workDirectory`, imports it with the `ISAGI_*` hook environment set (the
 * generated source reads it when the module is evaluated), and delivers `events` in order. Resolves once the plugin
 * has asked for the event after the last one, which it does only after awaiting every append. Returns every ledger
 * record written to `artifactDirectory`, by file.
 */
export async function replayOpenCodePlugin(input: {
  readonly source: string;
  readonly workDirectory: string;
  readonly artifactDirectory: string;
  readonly events: readonly unknown[];
  readonly agentSessionId?: number;
  readonly ptyProcessId?: number;
  readonly timeoutMs?: number;
}): Promise<ReadonlyMap<string, readonly AgentSessionHarnessJsonlRecord[]>> {
  mkdirSync(input.workDirectory, { recursive: true });
  const modulePath = join(input.workDirectory, `server-${randomUUID()}.mjs`);
  writeFileSync(modulePath, input.source);
  const saved = {
    ISAGI_HARNESS_ARTIFACT_DIRECTORY: process.env['ISAGI_HARNESS_ARTIFACT_DIRECTORY'],
    ISAGI_AGENT_SESSION_ID: process.env['ISAGI_AGENT_SESSION_ID'],
    ISAGI_PTY_PROCESS_ID: process.env['ISAGI_PTY_PROCESS_ID'],
  };
  process.env['ISAGI_HARNESS_ARTIFACT_DIRECTORY'] = input.artifactDirectory;
  process.env['ISAGI_AGENT_SESSION_ID'] = String(input.agentSessionId ?? 1);
  process.env['ISAGI_PTY_PROCESS_ID'] = String(input.ptyProcessId ?? 1);
  let plugin: PluginModule;
  try {
    plugin = (await import(pathToFileURL(modulePath).href)) as PluginModule;
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  let drained: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    drained = resolve;
  });
  const events = input.events;
  const dispose = await plugin.default.setup({
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => {
          let index = 0;
          return {
            next: () => {
              if (index < events.length) {
                const value = events[index];
                index += 1;
                return Promise.resolve({ done: false, value });
              }
              drained();
              return Promise.resolve({ done: true, value: undefined });
            },
          };
        },
      }),
    },
  });
  const timeoutMs = input.timeoutMs ?? 10_000;
  const timer = new AbortController();
  try {
    await Promise.race([
      done,
      sleep(timeoutMs, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`The plugin did not drain ${events.length} events in ${timeoutMs} ms`);
      }),
    ]);
  } finally {
    timer.abort();
    dispose();
  }
  return readLedgerDirectory(input.artifactDirectory);
}

/** Every `*.harness.jsonl` file in `directory`, parsed line by line. */
export function readLedgerDirectory(
  directory: string,
): ReadonlyMap<string, readonly AgentSessionHarnessJsonlRecord[]> {
  const files = new Map<string, AgentSessionHarnessJsonlRecord[]>();
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return files;
  }
  for (const name of names.filter((file) => file.endsWith('.harness.jsonl')).toSorted()) {
    files.set(
      name,
      readFileSync(join(directory, name), 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as AgentSessionHarnessJsonlRecord),
    );
  }
  return files;
}
