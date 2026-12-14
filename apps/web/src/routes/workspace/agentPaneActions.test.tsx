import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { chatToggleCopy, fluidcastCopy } from '../../copy/index.js';
import { agentPaneLeadingActions } from './agentPaneActions.js';

const chrome = { onToggleInteraction: () => undefined, onToggleInterface: () => undefined };
const labels = (actions: ReturnType<typeof agentPaneLeadingActions>) =>
  actions.map((action) => [action.label, action.pressed, action.pending]);

describe('agentPaneLeadingActions', () => {
  test('a terminal with a Chat UI and Fluidcast offers both switches, GUI ↔ TUI first', () => {
    assert.deepEqual(
      labels(
        agentPaneLeadingActions(
          { mode: 'terminal', generation: 0, fluidcast: 'available', guiSupported: true },
          chrome,
          null,
        ),
      ),
      [
        [chatToggleCopy.toGui, false, false],
        [fluidcastCopy.toggle.toFluidcast, false, false],
      ],
    );
  });

  test('a terminal without either offers nothing', () => {
    assert.deepEqual(
      agentPaneLeadingActions(
        { mode: 'terminal', generation: 0, fluidcast: 'unavailable', guiSupported: false },
        chrome,
        null,
      ),
      [],
    );
  });

  test('the Chat UI switches to the terminal, and the pending switch sweeps its own button', () => {
    assert.deepEqual(
      labels(
        agentPaneLeadingActions(
          {
            mode: 'gui',
            generation: 1,
            fluidcast: 'available',
            executionId: 'exec-1',
            executionState: 'live',
            fault: null,
          },
          chrome,
          'terminal',
        ),
      ),
      [
        [chatToggleCopy.toTerminal, false, true],
        [fluidcastCopy.toggle.toFluidcast, false, false],
      ],
    );
  });

  test('Fluidcast shows only its pressed toggle, back to where it came from', () => {
    assert.deepEqual(
      labels(
        agentPaneLeadingActions(
          { mode: 'fluidcast', generation: 2, fluidcastSessionId: 'fc-1', returnInterface: 'gui' },
          chrome,
          null,
        ),
      ),
      [[fluidcastCopy.toggle.toChat, true, false]],
    );
  });
});
