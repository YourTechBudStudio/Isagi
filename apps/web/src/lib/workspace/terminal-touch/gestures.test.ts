import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { glide, GLIDE_MS, releaseVelocity } from '../../touch/glide.js';
import { createRowAccumulator, PROGRAM_GLIDE_MS } from './scroll-motion.js';
import { selectArguments, spanning, wordAt } from './selection.js';

describe('scrolling by finger', () => {
  it('moves whole rows and loses nothing of a slow drag', () => {
    const rows = createRowAccumulator();
    const moved = Array.from({ length: 10 }, () => rows.add(5, 20));
    assert.equal(
      moved.reduce((sum, count) => sum + count, 0),
      2,
    );
    assert.equal(rows.add(-50, 20), -2);
  });

  it('glides in the direction of the flick and comes to rest, sooner inside a program', () => {
    const velocity = releaseVelocity(
      [
        { y: 300, at: 0 },
        { y: 200, at: 50 },
        { y: 100, at: 100 },
      ],
      100,
    );
    assert.equal(velocity, 2);
    const distance = (glideMs: number) => {
      let speed = velocity;
      let total = 0;
      let frames = 0;
      while (speed !== 0) {
        const step = glide(speed, 16, glideMs);
        speed = step.velocity;
        total += step.pixels;
        frames += 1;
        assert.ok(frames < 300, 'it stops');
      }
      return total;
    };
    assert.ok(distance(GLIDE_MS) > 500);
    assert.ok(distance(PROGRAM_GLIDE_MS) < 200);
  });

  it('does not glide after a finger that rested before lifting', () => {
    const samples = [
      { y: 300, at: 0 },
      { y: 100, at: 50 },
    ];
    assert.equal(releaseVelocity(samples, 400), 0);
  });
});

describe('selecting by finger', () => {
  const cells = (text: string) => [...text];

  it('takes the whole word, and keeps paths and flags whole', () => {
    const line = cells('git add ./src/a-b.ts --force');
    assert.deepEqual(wordAt(line, 10), { start: 8, end: 19 });
    assert.deepEqual(wordAt(line, 23), { start: 21, end: 27 });
    assert.deepEqual(wordAt(line, 3), { start: 3, end: 3 }, 'a gap is one cell');
    assert.deepEqual(wordAt(cells('say "hi"'), 5), { start: 5, end: 6 });
  });

  it('counts both cells of a wide character', () => {
    assert.deepEqual(wordAt(['a', ' ', '漢', '', '字', '', ' '], 3), { start: 2, end: 5 });
  });

  it('extends both ways from the word pressed, across rows', () => {
    const anchor = { start: { row: 5, column: 10 }, end: { row: 5, column: 14 } };
    const later = { start: { row: 7, column: 2 }, end: { row: 7, column: 4 } };
    const earlier = { start: { row: 4, column: 30 }, end: { row: 4, column: 33 } };
    assert.deepEqual(selectArguments(spanning(anchor, later), 40), {
      column: 10,
      row: 5,
      length: 75,
    });
    assert.deepEqual(selectArguments(spanning(anchor, earlier), 40), {
      column: 30,
      row: 4,
      length: 25,
    });
  });
});
