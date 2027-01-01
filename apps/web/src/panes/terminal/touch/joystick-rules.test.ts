import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  stepJoystick,
  type JoystickEffect,
  type JoystickEvent,
  type JoystickState,
} from './joystick-rules.js';

const CENTRE = { x: 100, y: 100 };

function play(events: readonly JoystickEvent[]) {
  let state: JoystickState = null;
  const effects: JoystickEffect[] = [];
  for (const event of events) {
    const step = stepJoystick(state, event);
    state = step.state;
    effects.push(...step.effects);
  }
  const sent = effects.flatMap((effect) =>
    effect.type === 'arrow' ? [effect.direction] : effect.type === 'enter' ? ['enter'] : [],
  );
  return { state, effects, sent };
}
const press = (x = 100, y = 100, at = 0): JoystickEvent => ({
  type: 'press',
  at,
  point: { x, y },
  centre: CENTRE,
});
const move = (x: number, y: number): JoystickEvent => ({ type: 'move', point: { x, y } });
const release = (at = 100): JoystickEvent => ({ type: 'release', at });
const repeat: JoystickEvent = { type: 'repeat' };

describe('joystick', () => {
  it('sends one arrow for a flick, whichever way it goes, and no Enter after it', () => {
    assert.deepEqual(play([press(), move(100, 70), release()]).sent, ['up']);
    assert.deepEqual(play([press(), move(100, 130), release()]).sent, ['down']);
    assert.deepEqual(play([press(), move(70, 100), release()]).sent, ['left']);
    assert.deepEqual(play([press(), move(130, 100), release()]).sent, ['right']);
    assert.deepEqual(
      play([press(), move(100, 130), move(100, 101), release()]).sent,
      ['down'],
      'not even when the thumb comes back to where it started',
    );
  });

  it('repeats while held, after a pause, and faster when pushed further', () => {
    const held = play([press(), move(100, 130), repeat, move(100, 160), repeat]);
    assert.deepEqual(held.sent, ['down', 'down', 'down']);
    assert.deepEqual(
      held.effects.flatMap((effect) => (effect.type === 'schedule-repeat' ? [effect.ms] : [])),
      [340, 130, 65],
    );
    assert.deepEqual(play([press(), move(100, 130), repeat, release()]).sent, ['down', 'down']);
  });

  it('changes direction at once, with the first pause again', () => {
    const turned = play([press(), move(100, 130), move(130, 100)]);
    assert.deepEqual(turned.sent, ['down', 'right']);
    assert.deepEqual(turned.effects.at(-1), { type: 'schedule-repeat', ms: 340 });
  });

  it('sends Enter only for a short, still press on the middle', () => {
    assert.deepEqual(play([press(), release()]).sent, ['enter']);
    assert.deepEqual(play([press(), move(103, 102), release()]).sent, ['enter']);
    assert.deepEqual(play([press(), move(110, 100), release()]).sent, [], 'it moved');
    assert.deepEqual(play([press(), release(900)]).sent, [], 'it rested');
  });

  it('sends one arrow for a tap on an edge', () => {
    assert.deepEqual(play([press(100, 82), release()]).sent, ['up']);
    assert.deepEqual(play([press(120, 101), release()]).sent, ['right']);
  });

  it('stops for good when the gesture is taken away', () => {
    for (const before of [
      [press()],
      [press(), move(100, 130)],
      [press(), move(100, 130), repeat],
    ]) {
      const cancelled = play([...before, { type: 'cancel' }]);
      assert.equal(cancelled.state, null);
      assert.deepEqual(cancelled.effects.at(-1), { type: 'stop-repeat' });
      const after = play([...before, { type: 'cancel' }, repeat, move(0, 0), release()]);
      assert.deepEqual(after.sent, cancelled.sent, 'nothing more is sent, Enter least of all');
    }
  });

  it('ignores a second finger', () => {
    assert.deepEqual(play([press(), move(100, 130), press(), release()]).sent, ['down']);
  });
});
