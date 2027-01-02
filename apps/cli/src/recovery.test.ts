import assert from 'node:assert/strict';
import test from 'node:test';

import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { fromRuntimeError } from './errors.js';
import { cliRecovery, runtimeRecovery } from './recovery.js';

test('cliRecovery.origin_unresolved mentions explicit flags and workspace show', () => {
  assert.match(cliRecovery.origin_unresolved, /--project/);
  assert.match(cliRecovery.origin_unresolved, /--worktree/);
  assert.match(cliRecovery.origin_unresolved, /--origin/);
  assert.match(cliRecovery.origin_unresolved, /isagi workspace show --json/);
});

test('runtimeRecovery maps every operational domain code and reason to an actionable hint', () => {
  const cases: ReadonlyArray<readonly [string, string | undefined, RegExp]> = [
    ['api_request_decoding_failed', undefined, /--help/],
    ['worktree_open_rejected', 'setup_trust_required', /worktrees setup preflight.*setup trust/],
    ['worktree_open_rejected', 'setup_config_invalid', /\.isagi\/config\.yaml/],
    ['worktree_open_rejected', 'branch_not_found', /worktrees branches --json/],
    ['worktree_open_rejected', 'branch_exists', /Omit `--mode create_new`/],
    ['worktree_open_rejected', 'checkout_path_exists', /workspace reconcile --json/],
    ['worktree_open_rejected', 'project_not_found', /workspace show --json/],
    ['worktree_setup_rejected', 'setup_trust_mismatch', /worktrees setup preflight --json/],
    ['worktree_setup_rejected', 'setup_not_configured', /worktrees open <branch>/],
    ['worktree_setup_rejected', 'setup_config_invalid', /\.isagi\/config\.yaml/],
    ['worktree_delete_rejected', 'dirty_checkout_requires_force', /delete preflight.*--force/],
    ['worktree_delete_rejected', 'root_worktree_not_deletable', /projects delete <projectId>/],
    ['worktree_delete_rejected', 'command_cleanup_failed', /commands stop <name>/],
    ['worktree_branch_list_rejected', 'project_not_found', /workspace show --json/],
    ['project_path_rejected', 'not_repository_root', /main Git repository root/],
    ['project_path_rejected', 'path_not_found', /existing, readable directory/],
    ['project_relocation_rejected', 'project_not_missing', /workspace reconcile --json/],
    ['project_relocation_rejected', 'project_path_already_registered', /conflictingProjectId/],
    ['project_delete_rejected', 'command_cleanup_failed', /commands stop <name>/],
    ['workspace_reconcile_rejected', 'project_not_found', /omit `--project`/],
    [
      'not_in_isagi_context',
      undefined,
      /inside an Isagi pane or command.*isagi workspace show --json/,
    ],
    ['worktree_commands_rejected', 'worktree_not_found', /workspace show --json/],
    ['worktree_commands_rejected', 'command_not_found', /commands list --json/],
    ['worktree_commands_rejected', 'command_already_exists', /commands stop <name>/],
    ['worktree_commands_rejected', 'command_running', /commands stop <name>/],
    ['worktree_commands_rejected', 'command_config_invalid', /\.isagi\/config\.yaml/],
    ['worktree_commands_rejected', 'command_action_failed', /commands logs <name>/],
    ['surface_rejected', 'surface_not_empty', /panes split <paneId>/],
    ['surface_rejected', 'surface_not_found', /workspace show --json/],
    ['surface_rejected', 'pane_not_found', /--worktree <id>/],
    ['surface_rejected', 'invalid_surface_title', /1 and 80 characters/],
    ['session_launch_rejected', 'invalid_launch_options', /--model provider\/model/],
    ['session_launch_rejected', 'worktree_not_found', /workspace show --json/],
    [
      'session_launch_rejected',
      'harness_missing',
      /global `config\.yaml` under the runtime's data root/,
    ],
    ['workflow_rejected', 'workflow_run_not_found', /workflows runs list --json/],
    ['workflow_rejected', 'workflow_wait_not_found', /workflows runs show <runId>/],
    ['workflow_rejected', 'workflow_user_input_invalid', /--answers/],
    ['workflow_rejected', 'workflow_control_unavailable', /run\.controls/],
    ['workflow_rejected', 'workflow_surface_busy', /--surface-placement create:<title>/],
    ['workflow_rejected', 'unknown_workflow_key', /workflows list --json/],
    ['workflow_rejected', 'surface_worktree_mismatch', /--origin/],
    ['invalid_prompt_input', 'empty_input', /agents send --help/],
    ['invalid_prompt_input', 'invalid_modifier', /omit leading `\/` or `\$`/],
    ['invalid_prompt_input', 'invalid_prompt', /agents send --help/],
    ['agent_session_not_found', undefined, /surfaces show <surfaceId>/],
    ['not_in_terminal_mode', undefined, /agents mode <agentSessionId> terminal/],
    ['agent_interaction_changed', undefined, /agents status <agentSessionId> --json/],
    ['agent_session_deleting', undefined, /workspace show --json/],
    ['agent_not_running', 'active_process_missing', /agents mode <agentSessionId> terminal/],
    ['agent_not_running', 'active_process_not_running', /agents mode <agentSessionId> terminal/],
    ['agent_session_metadata_unusable', 'harness_metadata_missing', /panes start/],
    ['fluidcast_unavailable', 'disabled', /`fluidcast` section/],
    ['fluidcast_unavailable', 'harness_unsupported', /terminal mode/],
    ['agent_terminal_stop_failed', undefined, /agents mode <agentSessionId> terminal/],
    ['fluidcast_session_unreadable', 'SessionNotFound', /agents mode <agentSessionId> terminal/],
    ['fluidcast_start_failed', 'executable_not_found', /agents mode <agentSessionId> terminal/],
    ['agent_not_ready', 'harness_unavailable', /global `config\.yaml`/],
    ['agent_not_ready', 'capture_gap', /agents status <agentSessionId> --json/],
    ['agent_not_ready', 'readiness_timeout', /retry `isagi agents send`/],
    ['agent_not_ready', 'program_status_unreported', /retry `isagi agents send`/],
    ['agent_busy', 'working', /agents wait <agentSessionId>.*agents interrupt <agentSessionId>/],
    ['agent_busy', 'blocked', /blockedKind.*agents interrupt <agentSessionId>/],
    ['agent_busy', 'capture_advanced', /retry `isagi agents send`/],
    ['conversation_unavailable', 'turn_not_ended', /agents wait <agentSessionId>.*agents reply/],
    ['conversation_unavailable', 'reply_not_found', /agents history <agentSessionId> --json/],
    ['conversation_unavailable', 'harness_unavailable', /global `config\.yaml`/],
    ['conversation_unavailable', 'observation_unavailable', /requestId/],
    ['conversation_unavailable', 'native_source_unreadable', /requestId/],
    ['agent_input_write_failed', undefined, /agents status <agentSessionId>.*requestId/],
    ['git_command_failed', undefined, /requestId/],
    ['runtime_database_failed', undefined, /requestId/],
  ];

  for (const [code, reason, pattern] of cases) {
    const hint = runtimeRecovery({ code, reason });
    assert.match(hint, pattern, `${code} (${reason ?? 'none'}): ${hint}`);
  }
});

test('fromRuntimeError passes both code and lifted reason to runtimeRecovery', () => {
  const failure = fromRuntimeError(
    new RuntimeApiError({
      endpointId: 'surfaces.startPane',
      apiError: {
        code: 'session_launch_rejected',
        status: 400,
        message: 'Invalid launch options.',
        requestId: 'req-1',
        data: { reason: 'invalid_launch_options', diagnostic: 'Model must be provider/model.' },
      },
    }),
    { endpointId: 'surfaces.startPane', runtimeUrl: 'http://127.0.0.1:4100/' },
  );
  assert.equal(failure.document.code, 'session_launch_rejected');
  assert.equal(failure.document.reason, 'invalid_launch_options');
  assert.match(failure.document.recovery, /provider\/model/);

  const spawnInvalid = fromRuntimeError(
    new RuntimeApiError({
      endpointId: 'commands.spawn',
      apiError: {
        code: 'worktree_commands_rejected',
        status: 400,
        message: 'config.cwd must stay inside the worktree root.',
        requestId: 'req-2',
        data: { reason: 'command_config_invalid', worktreeId: 10, commandName: 'x' },
      },
    }),
    { endpointId: 'commands.spawn', runtimeUrl: 'http://127.0.0.1:4100/' },
  );
  assert.match(spawnInvalid.document.recovery, /commands spawn --help/);
  assert.doesNotMatch(spawnInvalid.document.recovery, /\.isagi\/config\.yaml/);
});
