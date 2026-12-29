import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sendAgentComposerNewline } from './agentComposerKeys.js';

function key(init: { key: string; shiftKey: boolean }) {
  let prevented = false;
  let stopped = false;
  const event = {
    ...init,
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
  } as unknown as KeyboardEvent;
  return { event, handled: () => prevented && stopped };
}

describe('sendAgentComposerNewline', () => {
  it("sends the projection's newline unchanged on Shift+Enter", () => {
    for (const newline of ['\n', '\x1b[200~\n\x1b[201~']) {
      const sent: string[] = [];
      const { event, handled } = key({ key: 'Enter', shiftKey: true });
      assert.equal(
        sendAgentComposerNewline(event, (data) => sent.push(data), newline),
        true,
      );
      assert.deepEqual(sent, [newline]);
      assert.equal(handled(), true);
    }
  });

  it('leaves the key to the terminal when the harness has no newline', () => {
    const sent: string[] = [];
    const { event, handled } = key({ key: 'Enter', shiftKey: true });
    assert.equal(
      sendAgentComposerNewline(event, (data) => sent.push(data), null),
      false,
    );
    assert.deepEqual(sent, []);
    assert.equal(handled(), false);
  });

  it('ignores Enter without Shift', () => {
    const sent: string[] = [];
    const { event } = key({ key: 'Enter', shiftKey: false });
    assert.equal(
      sendAgentComposerNewline(event, (data) => sent.push(data), '\n'),
      false,
    );
    assert.deepEqual(sent, []);
  });
});
