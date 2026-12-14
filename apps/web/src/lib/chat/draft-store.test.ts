import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { AtomRegistry } from 'effect/reactivity';

import {
  chatDraftAtom,
  draftSendBlock,
  emptyDraft,
  precheckAttachment,
  prependToDraft,
  readyAttachment,
  updateDraft,
  type DraftAttachment,
} from './draft-store.js';
import { keptStorageAtom } from './persisted.js';
import { memoryStorage } from './test-support.js';

const ref = (id: string) => ({
  id,
  filename: `${id}.png`,
  mimeType: 'image/png' as const,
  byteSize: 10,
  previewUrl: `/api/v1/agent-sessions/1/gui/attachments/${id}`,
});

const registryWith = (storage = memoryStorage()) => {
  const registry = AtomRegistry.make({ initialValues: [[keptStorageAtom, storage]] });
  return { registry, storage };
};

describe('chatDraftAtom', () => {
  test('stores text, skills and uploaded images per agent session, and restores them', () => {
    const { registry, storage } = registryWith();
    const uploading: DraftAttachment = {
      ...readyAttachment(ref('b')),
      localId: 'local-b',
      status: 'uploading',
      ref: null,
    };
    updateDraft(registry, 7, () => ({
      text: 'hello',
      skills: ['/review'],
      attachments: [readyAttachment(ref('a')), uploading],
    }));
    const stored = JSON.parse(storage.get('isagi.chat.draft.7')!);
    // Only the uploaded image has a runtime id to come back to.
    assert.deepEqual(
      stored.attachments.map((item: { id: string }) => item.id),
      ['a'],
    );
    const reloaded = registryWith(storage).registry.get(chatDraftAtom(7));
    assert.equal(reloaded.text, 'hello');
    assert.deepEqual(reloaded.skills, ['/review']);
    assert.equal(reloaded.attachments[0]?.status, 'ready');
    assert.equal(registryWith(storage).registry.get(chatDraftAtom(8)).text, '');
  });

  test('an empty draft clears its storage entry', () => {
    const { registry, storage } = registryWith();
    updateDraft(registry, 7, () => ({ ...emptyDraft, text: 'x' }));
    updateDraft(registry, 7, () => emptyDraft);
    assert.equal(storage.get('isagi.chat.draft.7'), null);
  });

  test('a corrupt entry degrades to an empty draft', () => {
    const storage = memoryStorage();
    storage.set('isagi.chat.draft.7', '{not json');
    assert.deepEqual(registryWith(storage).registry.get(chatDraftAtom(7)), emptyDraft);
  });
});

test('precheckAttachment applies the runtime type list and 10 MiB cap', () => {
  assert.equal(precheckAttachment({ type: 'image/png', size: 100 }), 'uploading');
  assert.equal(precheckAttachment({ type: 'image/svg+xml', size: 100 }), 'invalid');
  assert.equal(precheckAttachment({ type: 'image/png', size: 10_485_761 }), 'too-large');
});

test('draftSendBlock: a failed image blocks until removed, an upload waits', () => {
  const ready = readyAttachment(ref('a'));
  assert.equal(draftSendBlock({ ...emptyDraft, attachments: [ready] }), null);
  assert.deepEqual(
    draftSendBlock({ ...emptyDraft, attachments: [{ ...ready, status: 'uploading' }] }),
    { kind: 'uploading' },
  );
  assert.deepEqual(
    draftSendBlock({ ...emptyDraft, attachments: [{ ...ready, status: 'failed' }] }),
    { kind: 'remove', filename: 'a.png' },
  );
});

test('prependToDraft puts kept work first without duplicating images or skills', () => {
  const draft = { text: 'now', skills: ['/a'], attachments: [readyAttachment(ref('x'))] };
  const merged = prependToDraft(draft, {
    text: 'kept',
    skills: ['/b', '/a'],
    attachments: [ref('x'), ref('y')],
  });
  assert.equal(merged.text, 'kept\nnow');
  assert.deepEqual(merged.skills, ['/b', '/a']);
  assert.deepEqual(
    merged.attachments.map((item) => item.localId),
    ['y', 'x'],
  );
});
