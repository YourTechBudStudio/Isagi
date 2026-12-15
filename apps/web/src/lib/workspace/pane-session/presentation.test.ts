import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ptyCopy } from '../../../copy/index.js';
import {
  liveSessionStatusLabel,
  NO_EXIT,
  paneReconnectLabel,
  paneStatusLabel,
  paneViewDimmed,
  paneViewErrored,
} from './presentation.js';
import type { PaneView, PtyPaneSession } from './view.js';

type Detached = Extract<PaneView, { kind: 'detached' }>;

const detached = (reason: Detached['reason'], rejoinFailed = false): Detached => ({
  kind: 'detached',
  reason,
  rejoinFailed,
});

// Only `kind`, `status`, and `statusReason` matter to these rules.
const session = (
  kind: PtyPaneSession['kind'],
  status: PtyPaneSession['status'],
  statusReason: PtyPaneSession['statusReason'] = null,
) => ({ kind, status, statusReason }) as PtyPaneSession;

describe('paneReconnectLabel', () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly view: Detached;
    readonly session: PtyPaneSession | null;
    readonly label: string;
  }> = [
    {
      name: 'a terminal whose stream reported the exit',
      view: detached('exited'),
      session: session('terminal_session', 'running'),
      label: ptyCopy.detached.action.newShell,
    },
    {
      name: 'a terminal the runtime reports stopped',
      view: detached('disconnected'),
      session: session('terminal_session', 'exited'),
      label: ptyCopy.detached.action.newShell,
    },
    {
      name: 'a running terminal whose socket dropped',
      view: detached('disconnected'),
      session: session('terminal_session', 'running'),
      label: ptyCopy.detached.action.reconnect,
    },
    {
      name: 'a starting terminal whose socket failed',
      view: detached('errored'),
      session: session('terminal_session', 'starting'),
      label: ptyCopy.detached.action.reconnect,
    },
    {
      name: 'an agent, even after an exit',
      view: detached('exited'),
      session: session('agent_session', 'exited'),
      label: ptyCopy.detached.action.reconnect,
    },
    {
      name: 'an unbound pane',
      view: detached('exited'),
      session: null,
      label: ptyCopy.detached.action.reconnect,
    },
  ];
  for (const c of cases) {
    it(`labels ${c.name}`, () => {
      assert.equal(paneReconnectLabel(c.view, c.session), c.label);
    });
  }
});

describe('pane framing', () => {
  const cases: ReadonlyArray<{
    readonly view: PaneView;
    readonly dimmed: boolean;
    readonly errored: boolean;
  }> = [
    { view: { kind: 'empty' }, dimmed: false, errored: false },
    { view: { kind: 'live' }, dimmed: false, errored: false },
    { view: { kind: 'attachable', resumeFailed: false }, dimmed: true, errored: false },
    { view: { kind: 'attachable', resumeFailed: true }, dimmed: true, errored: true },
    { view: { kind: 'needs_fresh' }, dimmed: true, errored: false },
    { view: { kind: 'moved' }, dimmed: true, errored: false },
    { view: { kind: 'unsupported' }, dimmed: true, errored: true },
    { view: { kind: 'blocked', reason: 'harness_disabled' }, dimmed: true, errored: true },
    { view: { kind: 'unavailable', reason: 'harness_missing' }, dimmed: true, errored: false },
    { view: detached('disconnected'), dimmed: false, errored: false },
    { view: detached('errored', true), dimmed: false, errored: true },
    { view: { kind: 'presentation_failed', detail: null }, dimmed: false, errored: true },
    { view: { kind: 'restore_incomplete', detail: null }, dimmed: false, errored: true },
  ];
  for (const c of cases) {
    it(`frames ${JSON.stringify(c.view)}`, () => {
      assert.equal(paneViewDimmed(c.view), c.dimmed);
      assert.equal(paneViewErrored(c.view), c.errored);
    });
  }
});

describe('liveSessionStatusLabel and paneStatusLabel', () => {
  it('omits routine running status when there is no statusReason', () => {
    assert.equal(liveSessionStatusLabel('running', null, NO_EXIT), '');
    assert.equal(
      paneStatusLabel({ kind: 'live' }, session('agent_session', 'running'), false, NO_EXIT),
      '',
    );
  });

  it('preserves attaching, starting, exited, and failure statuses', () => {
    assert.equal(
      paneStatusLabel({ kind: 'live' }, session('agent_session', 'running'), true, NO_EXIT),
      ptyCopy.attaching,
    );
    assert.equal(liveSessionStatusLabel('starting', null, NO_EXIT), 'Starting');
    assert.equal(
      liveSessionStatusLabel('failed', 'agent_worker_failed', NO_EXIT),
      'Worker stopped',
    );
    assert.equal(
      liveSessionStatusLabel('exited', null, { exitCode: 1, signal: null }),
      'Exited with code 1',
    );
  });
});
