import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import type { WireSchema } from '../api/types.js';
import {
  runtimeEventSchema,
  runtimeEventTypeSchema,
  workspaceChangedEventSchema,
} from './types.js';

const decode = <S extends WireSchema>(schema: S, value: unknown): S['Type'] =>
  Schema.decodeUnknownSync(schema)(value);

test('workspaceChangedEventSchema decodes as a lightweight RuntimeEvent', () => {
  assert.equal(decode(runtimeEventTypeSchema, 'workspace_changed'), 'workspace_changed');
  const event = {
    id: 'evt-1',
    type: 'workspace_changed' as const,
    occurredAt: '2026-12-05T17:00:00.000Z',
    payload: {},
  };
  assert.deepEqual(decode(workspaceChangedEventSchema, event), event);
  assert.deepEqual(decode(runtimeEventSchema, event), event);
});
