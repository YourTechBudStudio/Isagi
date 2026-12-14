import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  agentHarnesses,
  type AgentHarness,
  type SurfacePaneSession,
  type SurfacePaneSummary,
} from '@isagi/shared/contracts';

import { paneToolIconId, surfaceStackItems } from '../surface-presentation.js';
import type { Surface } from '../types.js';

function surface(
  id: number,
  panes: readonly SurfacePaneSummary[],
  activePaneId: number | null = null,
): Surface {
  return { id, title: `Surface ${id}`, activePaneId, panes, attention: 'idle' };
}

function agentSession(harness: AgentHarness): SurfacePaneSession {
  return {
    kind: 'agent_session',
    agentSession: {
      id: 1,
      paneId: 10,
      worktreeId: 100,
      harness,
      cwd: '/repo',
      harnessSessionId: null,
      statusReason: null,
      recoveryAction: 'connect_existing',
      interaction: {
        mode: 'terminal',
        generation: 0,
        fluidcast: 'unavailable',
        guiSupported: false,
      },
      newline: '\n',
      status: 'running',
      processIncarnation: 'pty:1',
      diagnosticCode: null,
      diagnosticDetail: null,
      createdAt: '2026-06-17T00:00:00.000Z',
      updatedAt: '2026-06-17T00:00:00.000Z',
      lastSeenAt: null,
    },
  };
}

test('paneToolIconId maps all agent harnesses, terminal, editor, and nullish inputs', () => {
  for (const harness of agentHarnesses) {
    assert.equal(paneToolIconId({ id: 1, kind: 'agent_session', harness }), harness);
    assert.equal(paneToolIconId(agentSession(harness)), harness);
  }

  assert.equal(paneToolIconId({ id: 2, kind: 'terminal_session' }), 'terminal');
  assert.equal(paneToolIconId({ id: 3, kind: 'editor_context' }), 'code_server');
  assert.equal(
    paneToolIconId({
      kind: 'terminal_session',
      terminalSession: {
        id: 2,
        paneId: 20,
        worktreeId: 100,
        cwd: '/repo',
        shellCommand: '/bin/zsh',
        shellArgs: [],
        statusReason: null,
        status: 'running',
        processIncarnation: 'pty:2',
        diagnosticCode: null,
        diagnosticDetail: null,
        createdAt: '2026-06-17T00:00:00.000Z',
        updatedAt: '2026-06-17T00:00:00.000Z',
        lastSeenAt: null,
      },
    }),
    'terminal',
  );
  assert.equal(
    paneToolIconId({
      kind: 'editor_context',
      editorContext: {
        id: 3,
        paneId: 30,
        worktreeId: 100,
        activePtyProcessId: null,
        attempt: { state: 'none' },
        processStatus: null,
        processDiagnostic: null,
        processDiagnosticDetail: null,
        workbenchReadiness: null,
        readinessDetail: null,
        endpoint: null,
        hasDiagnostics: false,
        createdAt: '2026-06-17T00:00:00.000Z',
        updatedAt: '2026-06-17T00:00:00.000Z',
      },
    }),
    'code_server',
  );
  assert.equal(paneToolIconId(null), null);
  assert.equal(paneToolIconId(undefined), null);
});

test('surfaceStackItems handles 0, 1, 2, 3, and 4+ panes and preserves duplicate tools', () => {
  assert.deepEqual(surfaceStackItems(surface(1, [])), []);

  assert.deepEqual(
    surfaceStackItems(surface(1, [{ id: 10, kind: 'agent_session', harness: 'claude' }])),
    [{ id: 10, tool: 'claude' }],
  );

  // Duplicate tools stay stacked (keyed by pane id).
  assert.deepEqual(
    surfaceStackItems(
      surface(1, [
        { id: 10, kind: 'agent_session', harness: 'claude' },
        { id: 11, kind: 'agent_session', harness: 'claude' },
      ]),
    ),
    [
      { id: 10, tool: 'claude' },
      { id: 11, tool: 'claude' },
    ],
  );

  // 4+ panes cap at 3 by default.
  assert.deepEqual(
    surfaceStackItems(
      surface(1, [
        { id: 10, kind: 'agent_session', harness: 'claude' },
        { id: 11, kind: 'terminal_session' },
        { id: 12, kind: 'editor_context' },
        { id: 13, kind: 'agent_session', harness: 'codex' },
      ]),
    ),
    [
      { id: 10, tool: 'claude' },
      { id: 11, tool: 'terminal' },
      { id: 12, tool: 'code_server' },
    ],
  );
});

test('surfaceStackItems orders by active override, persisted activePaneId, MRU, then snapshot order', () => {
  const s = surface(
    1,
    [
      { id: 10, kind: 'agent_session', harness: 'claude' },
      { id: 11, kind: 'terminal_session' },
      { id: 12, kind: 'editor_context' },
      { id: 13, kind: 'agent_session', harness: 'pi' },
    ],
    12,
  );

  // Falls back to persisted activePaneId when no client override exists.
  assert.deepEqual(surfaceStackItems(s), [
    { id: 12, tool: 'code_server' },
    { id: 10, tool: 'claude' },
    { id: 11, tool: 'terminal' },
  ]);

  // Client override wins over persisted activePaneId, followed by MRU (skipping stale/deleted IDs).
  assert.deepEqual(surfaceStackItems(s, { paneMru: [999, 13, 11, 13], activePaneOverride: 10 }), [
    { id: 10, tool: 'claude' },
    { id: 13, tool: 'pi' },
    { id: 11, tool: 'terminal' },
  ]);

  // Stale override falls back to MRU and snapshot order.
  assert.deepEqual(surfaceStackItems(s, { paneMru: [13], activePaneOverride: 888 }), [
    { id: 13, tool: 'pi' },
    { id: 10, tool: 'claude' },
    { id: 11, tool: 'terminal' },
  ]);
});
