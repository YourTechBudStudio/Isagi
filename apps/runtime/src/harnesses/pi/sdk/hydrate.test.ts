import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseGetEntriesResponse,
  projectPiEntriesToHistory,
  walkActivePiBranch,
  type PiEntry,
} from './hydrate.js';

test('walkActivePiBranch follows parentId on a branched tree and breaks safely on cycles', () => {
  const entries: readonly PiEntry[] = [
    { id: 'root', parentId: null, type: 'model_change' },
    { id: 'u1', parentId: 'root', type: 'message', message: { role: 'user', content: 'Turn 1' } },
    // Abandoned branch A
    {
      id: 'a1-old',
      parentId: 'u1',
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Old reply' }] },
    },
    {
      id: 'u2-old',
      parentId: 'a1-old',
      type: 'message',
      message: { role: 'user', content: 'Old turn 2' },
    },
    // Active branch B
    {
      id: 'a1-new',
      parentId: 'u1',
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'text', text: 'New reply' }] },
    },
    {
      id: 'u2-new',
      parentId: 'a1-new',
      type: 'message',
      message: { role: 'user', content: 'New turn 2' },
    },
  ];

  const active = walkActivePiBranch(entries, 'u2-new');
  assert.deepEqual(
    active.map((e) => e.id),
    ['root', 'u1', 'a1-new', 'u2-new'],
  );

  // Cycle safety returns only the partial branch, never unrelated branches
  const cyclic: readonly PiEntry[] = [
    { id: 'other', parentId: null, type: 'message' },
    { id: 'c1', parentId: 'c2', type: 'message' },
    { id: 'c2', parentId: 'c1', type: 'message' },
  ];
  const walked = walkActivePiBranch(cyclic, 'c2');
  assert.deepEqual(
    walked.map((e) => e.id),
    ['c1', 'c2'],
  );
});

test('projectPiEntriesToHistory decodes captured Pi 1.10.0 get_entries shapes, skips system messages, and preserves image-only user prompts', () => {
  // Captured native shape modeled on `pi-fork.json` S3 & `pi-architecture-probe.json`
  const raw = {
    entries: [
      {
        id: '3224dc69',
        parentId: null,
        type: 'model_change',
        timestamp: '2026-12-18T08:58:53.000Z',
      },
      {
        id: '2ac736ef',
        parentId: '3224dc69',
        type: 'thinking_level_change',
        timestamp: '2026-12-18T08:58:53.100Z',
      },
      {
        id: 'ac0d45bb',
        parentId: '2ac736ef',
        type: 'message',
        timestamp: '2026-12-18T08:58:53.200Z',
        message: { role: 'system', content: '' },
      },
      {
        id: '0bca6cf4',
        parentId: 'ac0d45bb',
        type: 'message',
        timestamp: '2026-12-18T08:58:54.000Z',
        message: { role: 'user', content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }] },
      },
      {
        id: 'a97b6ec3',
        parentId: '0bca6cf4',
        type: 'message',
        timestamp: '2026-12-18T08:58:54.500Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Checking the screenshot' },
            { type: 'toolCall', id: 'tc-1', name: 'read', arguments: { path: 'a.txt' } },
          ],
        },
      },
      {
        id: '3f2ab5dd',
        parentId: 'a97b6ec3',
        type: 'message',
        timestamp: '2026-12-18T08:58:54.600Z',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'read',
          content: [{ type: 'text', text: 'v1' }],
          isError: false,
        },
      },
      {
        id: '4a4c28b2',
        parentId: '3f2ab5dd',
        type: 'message',
        timestamp: '2026-12-18T08:58:55.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'R1 done' }],
        },
      },
    ],
    leafId: '4a4c28b2',
  };

  const parsed = parseGetEntriesResponse(raw);
  const projected = projectPiEntriesToHistory(parsed.entries, parsed.leafId);

  assert.equal(projected.lastSeenEntryId, '4a4c28b2');
  assert.equal(projected.promptEntryIds.has('0bca6cf4'), true);
  assert.deepEqual(
    projected.entries.map((e) => e._tag),
    ['prompt', 'thinking', 'toolCall', 'toolResult', 'text'],
  );
  if (projected.entries[0]?._tag === 'prompt') {
    assert.equal(projected.entries[0].id, '0bca6cf4');
    assert.equal(projected.entries[0].text, '[image]');
  }
});
