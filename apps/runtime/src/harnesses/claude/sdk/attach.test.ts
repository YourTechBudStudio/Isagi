import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import type { SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect, Exit } from 'effect';

import { WorkerSetupError } from '../../drivers/sdk/index.js';
import { nativeClaudeTranscriptPath } from '../conversation.js';
import { attachWith, type SessionStore } from './attach.js';
import { stored, text, toolUse } from './frames-testing.js';

const info = (cwd?: string): SDKSessionInfo => ({
  sessionId: 'session',
  summary: 'An invented session',
  lastModified: 0,
  ...(cwd === undefined ? {} : { cwd }),
});

/** A session store over invented history; records the directory each read used. */
const store = (options: {
  readonly info: SDKSessionInfo | undefined;
  readonly main?: ReadonlyArray<SessionMessage>;
  readonly subagents?: Readonly<Record<string, ReadonlyArray<SessionMessage>>>;
  readonly failMessages?: boolean;
}) => {
  const dirs: Array<string | undefined> = [];
  const sessions: SessionStore = {
    getSessionInfo: async () => options.info,
    getSessionMessages: async (_id, read) => {
      dirs.push(read?.dir);
      if (options.failMessages === true) throw new Error('unreadable');
      return [...(options.main ?? [])];
    },
    listSubagents: async (_id, read) => {
      dirs.push(read?.dir);
      return Object.keys(options.subagents ?? {});
    },
    getSubagentMessages: async (_id, agentId, read) => {
      dirs.push(read?.dir);
      return [...(options.subagents?.[agentId] ?? [])];
    },
  };
  return { sessions, dirs };
};

describe('attach', () => {
  it('reads the recorded directory and the history with subagents nested', async () => {
    const fake = store({
      info: info('/recorded'),
      main: [stored('user', 'Start.'), stored('assistant', [toolUse('call_a', 'Agent')])],
      subagents: { sub1: [stored('user', 'Explore.', 'call_a')] },
    });
    const attached = await Effect.runPromise(attachWith(fake.sessions, '/configured')('session'));
    assert.equal(attached.cwd, '/recorded');
    assert.deepEqual(
      attached.history.map((entry) => [entry._tag, entry.parentToolUseId]),
      [
        ['prompt', null],
        ['toolCall', null],
        ['prompt', 'call_a'],
      ],
    );
    assert.deepEqual(fake.dirs, ['/recorded', '/recorded', '/recorded']);
  });

  it('reads the main chain alone, leaving out unplaced subagents', async () => {
    const fake = store({
      info: info('/recorded'),
      main: [stored('user', 'Start.'), stored('assistant', [text('Main answer.')])],
      // Unplaced, as a subagent started on a rewound-away branch is.
      subagents: { sub1: [stored('user', 'Explore.'), stored('assistant', [text('Report.')])] },
    });
    const attached = await Effect.runPromise(attachWith(fake.sessions, '/configured')('session'));
    assert.deepEqual(attached.history, [
      { _tag: 'prompt', parentToolUseId: null, text: 'Start.', isMeta: false, id: 'u' },
      { _tag: 'text', parentToolUseId: null, text: 'Main answer.' },
    ]);
  });

  it("restores a sub-agent's model and effort from its own transcript", async () => {
    const claudeDirectory = mkdtempSync(join(tmpdir(), 'isagi-attach-'));
    try {
      const main = nativeClaudeTranscriptPath({
        claudeDirectory,
        cwd: '/recorded',
        harnessSessionId: 'session',
      });
      const subagents = join(dirname(main), 'session', 'subagents');
      mkdirSync(subagents, { recursive: true });
      writeFileSync(
        join(subagents, 'agent-sub1.jsonl'),
        JSON.stringify({
          type: 'assistant',
          message: { model: 'claude-haiku-5-5' },
          effort: 'low',
        }),
      );
      const fake = store({
        info: info('/recorded'),
        main: [
          stored('user', 'Start.'),
          stored('assistant', [
            toolUse('call_a', 'Agent', { model: 'haiku' }),
            toolUse('call_b', 'Agent', { model: 'opus' }),
          ]),
        ],
        // `sub2` has no transcript on disk.
        subagents: {
          sub1: [stored('user', 'Explore.', 'call_a')],
          sub2: [stored('user', 'Explore.', 'call_b')],
        },
      });
      const attached = await Effect.runPromise(
        attachWith(fake.sessions, '/c', { CLAUDE_CONFIG_DIR: claudeDirectory })('session'),
      );
      assert.deepEqual(
        attached.spawns.map((spawn) => [spawn.id, spawn.model, spawn.effort ?? null]),
        [
          ['call_a', 'claude-haiku-5-5', 'low'],
          ['call_b', 'opus', null],
        ],
      );
    } finally {
      rmSync(claudeDirectory, { recursive: true, force: true });
    }
  });

  it('falls back to the configured directory', async () => {
    const attached = await Effect.runPromise(
      attachWith(store({ info: info() }).sessions, '/configured')('session'),
    );
    assert.equal(attached.cwd, '/configured');
  });

  it('fails SessionNotFound for an unknown session and SessionUnreadable for a failed read', async () => {
    assert.deepEqual(
      await Effect.runPromise(
        Effect.exit(attachWith(store({ info: undefined }).sessions, '/c')('session')),
      ),
      Exit.fail(new WorkerSetupError({ sessionId: 'session', reason: 'SessionNotFound' })),
    );
    assert.deepEqual(
      await Effect.runPromise(
        Effect.exit(
          attachWith(store({ info: info(), failMessages: true }).sessions, '/c')('session'),
        ),
      ),
      Exit.fail(new WorkerSetupError({ sessionId: 'session', reason: 'SessionUnreadable' })),
    );
  });
});
