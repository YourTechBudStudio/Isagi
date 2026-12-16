import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { AtomRegistry } from 'effect/reactivity';

import { dismissedChecklistKeyAtom } from './checklist-dismiss.js';
import { keptStorageAtom } from './persisted.js';
import { memoryStorage } from './test-support.js';

describe('dismissedChecklistKeyAtom', () => {
  test('persists dismissed checklist version per session and restores across registries', () => {
    const storage = memoryStorage();
    const first = AtomRegistry.make();
    first.set(keptStorageAtom, storage);

    const atom = dismissedChecklistKeyAtom(42);
    assert.equal(first.get(atom), null);

    first.set(atom, '3:in_progress:Halfway');
    assert.equal(first.get(atom), '3:in_progress:Halfway');

    const reloaded = AtomRegistry.make();
    reloaded.set(keptStorageAtom, storage);
    assert.equal(reloaded.get(atom), '3:in_progress:Halfway');

    reloaded.set(atom, null);
    assert.equal(reloaded.get(atom), null);
  });
});
