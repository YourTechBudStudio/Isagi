import assert from 'node:assert/strict';
import { test } from 'node:test';

import { trayParts, trayTiles } from './context-tray.js';

const count = (tiles: readonly unknown[], kind: string) =>
  tiles.filter((tile) => tile === kind).length;

test('tiles fill in window order, fixed parts first, one per percent of the scale', () => {
  const parts = trayParts(184_000, [
    { kind: 'conversation', tokens: 143_000 },
    { kind: 'system', tokens: 21_000 },
    { kind: 'tools', tokens: 14_000 },
    { kind: 'memory', tokens: 6_000 },
  ]);
  const tiles = trayTiles(184_000, parts, 200_000);
  assert.equal(tiles.length, 100);
  assert.equal(tiles.filter((tile) => tile !== null).length, 92);
  assert.equal(tiles[0], 'system');
  assert.equal(tiles[91], 'conversation');
  assert.equal(tiles[92], null);
  assert.equal(count(tiles, 'memory'), 3);
});

test('a total with no groups is one color; anything used shows; more than the scale stays full', () => {
  assert.equal(count(trayTiles(47_000, trayParts(47_000, null), 200_000), 'used'), 24);
  assert.equal(count(trayTiles(10, trayParts(10, null), 200_000), 'used'), 1);
  assert.equal(count(trayTiles(300_000, trayParts(300_000, null), 200_000), 'used'), 100);
  assert.equal(count(trayTiles(0, trayParts(0, null), 200_000), 'used'), 0);
  assert.equal(count(trayTiles(10, trayParts(10, null), 0), 'used'), 0);
});
