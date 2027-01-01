import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import {
  browserApiErrorSchema,
  projectApiErrorSchema,
  projectRelocateApiErrorSchema,
  worktreeBranchListApiErrorSchema,
  worktreeDeleteApiErrorSchema,
  worktreeOpenApiErrorSchema,
  worktreeOrderApiErrorSchema,
  worktreeSetupApiErrorSchema,
} from '@isagi/shared/contracts';
import type { ApiError } from '@isagi/shared/contracts';

import { apiErrorDiagnostic, endpointDiagnostic, runtimeErrorCopy } from './errors.js';

function workflowRejected(data: Record<string, unknown>, requestId = 'req-1'): ApiError {
  return {
    code: 'workflow_rejected',
    status: 500,
    message: 'diagnostic message',
    requestId,
    data,
  } as ApiError;
}

test('workflow_discovery_failed maps to singular source-path copy', () => {
  assert.equal(
    runtimeErrorCopy.fromApiError(
      workflowRejected({
        reason: 'workflow_discovery_failed',
        workflowSourceDirectory: '/roots/x',
      }),
    ),
    "Couldn't read a workflow source path.",
  );
});

test('discovery diagnostic frames the failing source directory above code/request', () => {
  const detail = apiErrorDiagnostic(
    workflowRejected(
      { reason: 'workflow_discovery_failed', workflowSourceDirectory: '/roots/extra' },
      'req-disc',
    ),
  );
  assert.equal(detail, 'Source directory: /roots/extra\n\nworkflow_rejected · request req-disc');
});

test('load-failure diagnostic preserves winner then shadowed order', () => {
  const detail = apiErrorDiagnostic(
    workflowRejected(
      {
        reason: 'workflow_load_failed',
        workflowPackageDirectory: '/winner/release',
        shadowedWorkflowPackageDirectories: ['/lower/release', '/lowest/release'],
      },
      'req-load',
    ),
  );
  assert.equal(
    detail,
    [
      'Workflow package: /winner/release',
      'Shadowed package: /lower/release',
      'Shadowed package: /lowest/release',
      '',
      'workflow_rejected · request req-load',
    ].join('\n'),
  );
});

test('a workflow rejection without path fields degrades to code/request only', () => {
  assert.equal(
    apiErrorDiagnostic(workflowRejected({ reason: 'workflow_surface_busy' }, 'req-busy')),
    'workflow_rejected · request req-busy',
  );
});

test('a non-workflow API error yields only the code/request line', () => {
  const apiError = {
    code: 'runtime_database_failed',
    status: 500,
    message: 'db down',
    requestId: 'req-db',
    data: { operation: 'read' },
  } satisfies ApiError;
  assert.equal(apiErrorDiagnostic(apiError), 'runtime_database_failed · request req-db');
});

test('endpoint diagnostic frames the endpoint identifier', () => {
  assert.equal(endpointDiagnostic('workflows.descriptors'), 'Endpoint: workflows.descriptors');
});

/**
 * The reason literals story #38 adds to the versioned wire contract. Each one is
 * decoded through the error union its own endpoint actually declares, so a
 * literal added to a reason union but never reachable through that endpoint's
 * error schema fails here rather than at runtime as an encoding failure.
 *
 * The copy assertion rides along deliberately: proving the literal serializes is
 * only half of a wire change, and a reason that decodes but falls through to the
 * code's generic summary is a silently degraded message. Runtime cannot emit any
 * of these until the eligibility guard and the classifier land — this covers the
 * contract and the copy, not refusal behavior.
 */
interface RejectionCase {
  /** The union the owning endpoint actually declares for its errors. */
  readonly schema: Schema.Codec<unknown, unknown>;
  readonly error: ApiError;
  readonly copy: string;
}

function pathRejected(reason: string): ApiError {
  return {
    code: 'project_path_rejected',
    status: 400,
    message: 'diagnostic message',
    requestId: 'req-kind',
    data: { reason, path: '/work/notes' },
  } as ApiError;
}

const folderNoWorktrees = 'This project is a plain folder, so it has no worktrees.';

const NEW_REJECTION_LITERALS: readonly RejectionCase[] = [
  {
    schema: projectApiErrorSchema,
    error: pathRejected('bare_repository'),
    copy: "That's a bare Git repository — there's no working tree to open.",
  },
  {
    schema: projectApiErrorSchema,
    error: pathRejected('git_unavailable'),
    copy: "Isagi couldn't run Git to check that folder.",
  },
  {
    schema: projectApiErrorSchema,
    error: pathRejected('git_metadata_unreadable'),
    copy: "There's Git data at or above that folder, but Git won't read it. Fix or remove it, then try again.",
  },
  {
    schema: projectApiErrorSchema,
    error: pathRejected('git_metadata_indeterminate'),
    copy: "Isagi couldn't inspect that folder or the ones above it, so it can't tell whether Git is involved.",
  },
  {
    schema: worktreeBranchListApiErrorSchema,
    error: {
      code: 'worktree_branch_list_rejected',
      status: 400,
      message: 'diagnostic message',
      requestId: 'req-kind',
      data: { reason: 'worktrees_not_supported', projectId: 1 },
    },
    copy: folderNoWorktrees,
  },
  {
    schema: worktreeOpenApiErrorSchema,
    error: {
      code: 'worktree_open_rejected',
      status: 400,
      message: 'diagnostic message',
      requestId: 'req-kind',
      data: { reason: 'worktrees_not_supported', projectId: 1 },
    },
    copy: folderNoWorktrees,
  },
  {
    schema: worktreeSetupApiErrorSchema,
    error: {
      code: 'worktree_setup_rejected',
      status: 400,
      message: 'diagnostic message',
      requestId: 'req-kind',
      data: { reason: 'worktrees_not_supported', projectId: 1 },
    },
    copy: folderNoWorktrees,
  },
  {
    schema: worktreeDeleteApiErrorSchema,
    error: {
      code: 'worktree_delete_rejected',
      status: 400,
      message: 'diagnostic message',
      requestId: 'req-kind',
      data: { reason: 'worktrees_not_supported', projectId: 1, worktreeId: 10 },
    },
    copy: folderNoWorktrees,
  },
  {
    schema: worktreeOrderApiErrorSchema,
    error: {
      code: 'worktree_order_rejected',
      status: 400,
      message: 'diagnostic message',
      requestId: 'req-kind',
      data: { reason: 'worktrees_not_supported', projectId: 1, worktreeId: 10 },
    },
    copy: folderNoWorktrees,
  },
  {
    schema: projectRelocateApiErrorSchema,
    error: {
      code: 'project_relocation_rejected',
      status: 400,
      message: 'diagnostic message',
      requestId: 'req-kind',
      data: { reason: 'relocation_not_supported', projectId: 1 },
    },
    copy: "Isagi can't move a folder project. Put the folder back, or remove it and add the new location.",
  },
];

test('every new folder-project rejection literal decodes through its endpoint error schema', () => {
  for (const entry of NEW_REJECTION_LITERALS) {
    const reason = (entry.error.data as { readonly reason: string }).reason;
    assert.doesNotThrow(
      () => Schema.decodeUnknownSync(entry.schema)(entry.error),
      `${entry.error.code}/${reason} should decode through its endpoint error schema`,
    );
  }
});

test('every new folder-project rejection literal has its own copy, not the generic summary', () => {
  for (const entry of NEW_REJECTION_LITERALS) {
    const reason = (entry.error.data as { readonly reason: string }).reason;
    assert.equal(
      runtimeErrorCopy.fromApiError(entry.error),
      entry.copy,
      `${entry.error.code}/${reason} should resolve to its own copy`,
    );
  }
});

test('the reworded inconclusive-probe copy no longer asserts the path is a repository', () => {
  assert.equal(
    runtimeErrorCopy.fromApiError(pathRejected('git_command_failed')),
    "Git couldn't tell Isagi what that folder is.",
  );
});

test('every interaction-mode refusal has its own copy, refined by reason where it matters', () => {
  const copyFor = (code: string, status: number, data?: unknown) =>
    runtimeErrorCopy.fromApiError({
      code,
      status,
      message: 'diagnostic',
      requestId: 'r',
      ...(data === undefined ? {} : { data }),
    } as ApiError);
  const generic = copyFor('not_a_real_code', 500);

  const lines = [
    copyFor('agent_session_not_found', 404),
    copyFor('agent_session_deleting', 409),
    copyFor('agent_session_metadata_unusable', 409, { reason: 'harness_metadata_missing' }),
    copyFor('fluidcast_unavailable', 409, { reason: 'disabled' }),
    copyFor('fluidcast_unavailable', 409, { reason: 'invalid_config' }),
    copyFor('fluidcast_unavailable', 409, { reason: 'harness_unsupported' }),
    copyFor('fluidcast_session_unreadable', 422, { reason: 'SessionUnreadable' }),
    copyFor('fluidcast_start_failed', 500, { reason: 'executable_not_found' }),
    copyFor('fluidcast_start_failed', 500, { reason: 'session_build_failed' }),
    copyFor('fluidcast_start_failed', 500, { reason: 'instrumentation_failed' }),
    copyFor('agent_terminal_stop_failed', 500),
    copyFor('agent_interaction_changed', 409),
    copyFor('surface_rejected', 409, { reason: 'process_incarnation_stale' }),
    copyFor('gui_unavailable', 409, { reason: 'harness_unsupported' }),
    copyFor('gui_session_unreadable', 422),
    copyFor('gui_session_start_failed', 500),
  ];

  for (const line of lines) assert.notEqual(line, generic);
  assert.equal(new Set(lines).size, lines.length);
  // A launch block reuses the existing session-launch copy.
  assert.equal(
    copyFor('session_launch_rejected', 400, { reason: 'harness_disabled' }),
    'This harness is disabled in Isagi configuration.',
  );
});

test('api_host_not_allowed names the setting that admits the address', () => {
  assert.equal(
    runtimeErrorCopy.fromApiError({
      code: 'api_host_not_allowed',
      status: 403,
      message: 'diagnostic message',
      requestId: 'req-1',
      data: { host: '192.168.1.20:11299' },
    } as ApiError),
    'The runtime turned this address away. List it in server.allowedHosts on the runtime, then restart it.',
  );
});

test('every Chat UI error code has its own copy', () => {
  const generic = runtimeErrorCopy.fromApiError({
    code: 'not_a_real_code',
    status: 500,
    message: 'diagnostic',
    requestId: 'r',
  } as ApiError);
  const codes = [
    'agent_in_voice_mode',
    'gui_mode_required',
    'gui_session_not_live',
    'gui_session_faulted',
    'gui_action_failed',
    'steer_unsupported',
    'invalid_attachment',
    'attachment_too_large',
    'attachment_write_failed',
    'attachment_not_found',
    'invalid_interaction_response',
    'interaction_not_found',
    'invalid_gui_setting',
    'option_unavailable',
    'plan_unsupported',
  ];
  const lines = codes.map((code) =>
    runtimeErrorCopy.fromApiError({
      code,
      status: 409,
      message: 'diagnostic',
      requestId: 'r',
    } as ApiError),
  );
  for (const line of lines) assert.notEqual(line, generic);
  assert.equal(new Set(lines).size, lines.length);
});

test('every PATCH /config failure has web-owned copy rather than the generic line', () => {
  const generic = runtimeErrorCopy.fromApiError({
    code: 'not_a_real_code',
    status: 500,
    message: 'm',
    requestId: 'r',
  } as unknown as ApiError);
  const cases: ReadonlyArray<readonly [string, number, RegExp]> = [
    ['harness_policy_conflict', 409, /changed before this save could apply/],
    ['harness_config_invalid', 409, /config\.yaml is invalid and was left untouched/],
    ['control_plane_not_ready', 503, /still checking your environment/],
    ['config_patch_invalid', 400, /nothing was saved/],
  ];
  for (const [code, status, pattern] of cases) {
    const line = runtimeErrorCopy.fromApiError({
      code,
      status,
      message: 'runtime-authored, never shown',
      requestId: 'req-1',
      data: { reason: 'inventory_unavailable' },
    } as ApiError);
    assert.notEqual(line, generic, code);
    assert.match(line, pattern, code);
  }
});

test('every refusal about browser control decodes and has copy of its own', () => {
  const envelope = { message: 'diagnostic message', requestId: 'req-1' };
  const data = { browserSessionId: 7 };
  const at = '2099-01-01T00:00:00.000Z';
  const rejected = (reason: string) => ({
    ...envelope,
    code: 'browser_rejected',
    status: 400,
    data: { ...data, reason },
  });
  const generic = runtimeErrorCopy.fromApiError({
    ...rejected('unknown'),
  } as unknown as ApiError);
  const seen = new Set([generic]);
  const errors = [
    {
      ...envelope,
      code: 'BROWSER_CONTROL_HELD_BY_HUMAN',
      status: 423,
      data: { ...data, idleExpiresAt: at },
    },
    {
      ...envelope,
      code: 'BROWSER_CONTROL_HELD_BY_AGENT',
      status: 423,
      data: { ...data, leaseExpiresAt: null },
    },
    rejected('control_request_pending'),
    rejected('browser_starting'),
    rejected('browser_not_running'),
  ];
  for (const error of errors) {
    const text = runtimeErrorCopy.fromApiError(
      Schema.decodeUnknownSync(browserApiErrorSchema)(error) as ApiError,
    );
    assert.ok(!text.includes('diagnostic message'));
    assert.ok(!seen.has(text), `${error.code} falls back to shared copy: ${text}`);
    seen.add(text);
  }
});
