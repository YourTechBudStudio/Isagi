import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SurfacePane } from '@isagi/shared/contracts';

import { paneMapNote } from './pane-kind.js';

const terminal = (status: string, statusReason: string | null = null) =>
  ({
    id: 1,
    surfaceId: 1,
    title: 'zsh',
    sortOrder: 0,
    session: { kind: 'terminal_session', terminalSession: { id: 1, status, statusReason } },
  }) as unknown as SurfacePane;

describe('paneMapNote', () => {
  it('names the kind of a quiet pane', () => {
    assert.equal(paneMapNote(terminal('running'), 'idle'), 'Terminal');
  });

  it('puts what needs the user before what is unusual, and that before working', () => {
    assert.equal(paneMapNote(terminal('starting'), 'waiting'), 'Waiting on you');
    assert.equal(paneMapNote(terminal('starting'), 'working'), 'Starting');
    assert.equal(paneMapNote(terminal('running'), 'working'), 'Working');
  });

  it('leaves a stopped session to its own pane', () => {
    assert.equal(paneMapNote(terminal('exited', 'shell_exited'), 'idle'), 'Terminal');
  });
});
