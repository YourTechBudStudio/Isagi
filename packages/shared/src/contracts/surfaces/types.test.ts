import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import { sessionLaunchRejectionReasonSchema } from '../api/errors.js';
import type { WireSchema } from '../api/types.js';
import {
  createPaneOutputSchema,
  createSurfaceInputSchema,
  createSurfaceOutputSchema,
  harnessLaunchBlockReasonSchema,
  paneSessionCreateInputSchema,
  paneSessionSpecSchema,
} from './types.js';

const decode = <S extends WireSchema>(schema: S, value: unknown): S['Type'] =>
  Schema.decodeUnknownSync(schema)(value);

test('createSurfaceInputSchema allows empty surfaces, custom titles, and optional model/effort on agent specs', () => {
  assert.deepEqual(decode(createSurfaceInputSchema, {}), {});
  assert.deepEqual(decode(createSurfaceInputSchema, { title: 'Review' }), { title: 'Review' });
  // Empty string title passes wire decoding so SurfaceService.validateSurfaceTitle rejects it as invalid_surface_title.
  assert.deepEqual(decode(createSurfaceInputSchema, { title: '' }), { title: '' });
  assert.deepEqual(
    decode(createSurfaceInputSchema, {
      title: 'Agent',
      initialPane: {
        kind: 'agent_session',
        harness: 'opencode',
        model: 'anthropic/claude-sonnet-4-5',
        effort: 'high',
      },
    }),
    {
      title: 'Agent',
      initialPane: {
        kind: 'agent_session',
        harness: 'opencode',
        model: 'anthropic/claude-sonnet-4-5',
        effort: 'high',
      },
    },
  );
  assert.throws(() =>
    decode(paneSessionSpecSchema, { kind: 'agent_session', harness: 'opencode', model: '' }),
  );
  assert.throws(() =>
    decode(paneSessionCreateInputSchema, {
      kind: 'agent_session',
      paneId: 1,
      harness: 'opencode',
      effort: '',
    }),
  );
});

test('createSurfaceOutputSchema allows nullable paneId and session IDs while createPaneOutputSchema requires non-null paneId', () => {
  assert.deepEqual(
    decode(createSurfaceOutputSchema, {
      worktreeId: 1,
      surfaceId: 2,
      paneId: null,
      title: 'Surface',
      agentSessionId: null,
      terminalSessionId: null,
    }),
    {
      worktreeId: 1,
      surfaceId: 2,
      paneId: null,
      title: 'Surface',
      agentSessionId: null,
      terminalSessionId: null,
    },
  );
  assert.deepEqual(
    decode(createPaneOutputSchema, {
      worktreeId: 1,
      surfaceId: 2,
      paneId: 3,
      title: 'OpenCode',
      agentSessionId: 4,
      terminalSessionId: null,
    }),
    {
      worktreeId: 1,
      surfaceId: 2,
      paneId: 3,
      title: 'OpenCode',
      agentSessionId: 4,
      terminalSessionId: null,
    },
  );
  assert.throws(() =>
    decode(createPaneOutputSchema, {
      worktreeId: 1,
      surfaceId: 2,
      paneId: null,
      title: 'Surface',
      agentSessionId: null,
      terminalSessionId: null,
    }),
  );
});

test('invalid_launch_options belongs to sessionLaunchRejectionReasonSchema and not harnessLaunchBlockReasonSchema', () => {
  assert.equal(
    decode(sessionLaunchRejectionReasonSchema, 'invalid_launch_options'),
    'invalid_launch_options',
  );
  assert.throws(() => decode(harnessLaunchBlockReasonSchema, 'invalid_launch_options'));
});
