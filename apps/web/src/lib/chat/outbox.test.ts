import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { AtomRegistry } from 'effect/reactivity';

import {
  chatOutboxAtom,
  dueForSend,
  enqueue,
  isTransientSendFailure,
  keepAsDraft,
  markAttempt,
  markFailed,
  markUnsent,
  reconcile,
  sendRequest,
  updateOutbox,
  type OutboxItem,
} from './outbox.js';
import { keptStorageAtom } from './persisted.js';
import { memoryStorage } from './test-support.js';

const item = (overrides: Partial<Parameters<typeof enqueue>[1]> = {}) =>
  enqueue([], {
    id: 'gui-1',
    text: 'hello',
    modifiers: [{ name: 'review' }],
    attachments: [],
    delivery: 'steer',
    skipActivePrompt: true,
    createdAt: 1,
    ...overrides,
  });

describe('outbox', () => {
  test('a new item is due once, as the user chose it', () => {
    const items = item();
    assert.equal(dueForSend(items, true).length, 1);
    assert.equal(dueForSend(items, false).length, 0);
    assert.deepEqual(sendRequest(items[0]!, true), {
      id: 'gui-1',
      prompt: 'hello',
      modifiers: [{ name: 'review' }],
      delivery: 'steer',
      skipActivePrompt: true,
    });
    const posted = markAttempt(items, 'gui-1');
    assert.equal(dueForSend(posted, true).length, 0);
  });

  test('leaving live makes in-flight items unsent; the resend keeps the id and re-resolves', () => {
    const unsent = markUnsent(markAttempt(item(), 'gui-1'));
    assert.equal(unsent[0]?.status, 'unsent');
    const [due] = dueForSend(unsent, true);
    assert.deepEqual(sendRequest(due!, true), {
      id: 'gui-1',
      prompt: 'hello',
      modifiers: [{ name: 'review' }],
      delivery: 'queue',
    });
    assert.equal(sendRequest(due!, false).delivery, 'send');
  });

  test('reconcile drops what the runtime recorded', () => {
    const items = [...item(), ...item({ id: 'gui-2' })];
    assert.deepEqual(
      reconcile(items, new Set(['gui-1'])).map((entry) => entry.id),
      ['gui-2'],
    );
    assert.equal(reconcile(items, new Set()), items);
  });

  test('keep as draft cancels the resend and hands the item back', () => {
    const { items, kept } = keepAsDraft(markUnsent(item()), 'gui-1');
    assert.deepEqual(items, []);
    assert.equal(kept?.text, 'hello');
  });

  test('a refused send is failed with its reason and never resent', () => {
    const failed = markFailed(item(), 'gui-1', 'Too large');
    assert.equal(failed[0]?.error, 'Too large');
    assert.deepEqual(dueForSend(failed, true), []);
    assert.equal(isTransientSendFailure('gui_session_not_live'), true);
    assert.equal(isTransientSendFailure(null), true);
    assert.equal(isTransientSendFailure('invalid_attachment'), false);
  });

  test('stored items come back unsent after a reload', () => {
    const storage = memoryStorage();
    const registry = AtomRegistry.make({ initialValues: [[keptStorageAtom, storage]] });
    updateOutbox(registry, 3, () => markAttempt(item(), 'gui-1'));
    const reloaded = AtomRegistry.make({ initialValues: [[keptStorageAtom, storage]] });
    const [restored] = reloaded.get(chatOutboxAtom(3)) as readonly OutboxItem[];
    assert.equal(restored?.status, 'unsent');
    updateOutbox(reloaded, 3, () => []);
    assert.equal(storage.get('isagi.chat.outbox.3'), null);
  });
});
