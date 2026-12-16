/**
 * Test support: a temporary home with agy's `brain/` folders laid out as agy 1.5.24 writes them (record shapes taken
 * from real files; contents are synthetic). Nothing here reads or writes the real `~/.gemini`.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { agyBrainPaths, agyTranscriptPaths } from '../paths.js';

export const withHome = async (run: (home: string) => Promise<void>) => {
  const home = mkdtempSync(join(tmpdir(), 'isagi-agy-brain-'));
  try {
    await run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

export const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

/** `parent`'s record of the subagent `child`. */
export const subagent = (
  home: string,
  parent: string,
  child: string,
  state = 'SUBAGENT_STATE_ALIVE',
) =>
  writeJson(join(agyBrainPaths(parent, home).subagents, `${child}.json`), {
    conversationId: child,
    subagentDescriptor: { typeName: 'research', role: `Role ${child.slice(0, 4)}` },
    state,
    spawnStepIndex: 2,
    workspaceUris: ['file:///work'],
  });

let messageCounter = 0;

/** One message in `inbox`, from `sender`, sent by `toolCall` when given. Returns its ID. */
export const message = (
  home: string,
  input: {
    readonly inbox: string;
    readonly sender: string;
    readonly priority?: string;
    readonly timestamp?: string;
    readonly toolCall?: { readonly id: string; readonly name: string };
    readonly id?: string;
  },
) => {
  const id = input.id ?? `00000000-0000-4000-8000-${String(++messageCounter).padStart(12, '0')}`;
  writeJson(join(agyBrainPaths(input.inbox, home).messages, `${id}.json`), {
    id,
    recipient: input.inbox,
    sender: input.sender,
    priority: input.priority ?? 'MESSAGE_PRIORITY_HIGH',
    timestamp: input.timestamp ?? '2026-12-04T05:36:46.426490Z',
    content: 'synthetic',
    sourceMetadata:
      input.toolCall === undefined
        ? {}
        : { tool: { conversationId: input.sender, stepIndex: 2, toolCall: input.toolCall } },
  });
  return id;
};

/** Appends transcript records to both of `conversation`'s transcript files. */
export const steps = (
  home: string,
  conversation: string,
  records: readonly Record<string, unknown>[],
) => {
  const paths = agyTranscriptPaths(conversation, home);
  mkdirSync(dirname(paths.transcript), { recursive: true });
  const text = records.map((record) => `${JSON.stringify(record)}\n`).join('');
  appendFileSync(paths.transcript, text);
  appendFileSync(paths.full, text);
};

/** `child` spawned by `parent`'s call `callId`: its record, and the spawn message in its inbox. */
export const spawned = (home: string, parent: string, child: string, callId: string) => {
  subagent(home, parent, child);
  message(home, {
    inbox: child,
    sender: parent,
    toolCall: { id: callId, name: 'invoke_subagent' },
  });
};
