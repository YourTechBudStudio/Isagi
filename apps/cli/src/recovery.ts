import type { CliErrorCode } from './error-codes.js';

/**
 * The next concrete step for every failure, written for an agent reading `recovery` in an error
 * document. Usage errors usually carry a sharper step built from the refused line (`usage.ts`); this
 * entry is the fallback.
 */
export const cliRecovery: Readonly<Record<CliErrorCode, string>> = {
  cli_usage_invalid: 'Fix the command line; `--help` on the command shows its usage and examples.',
  runtime_unconfigured:
    'Run inside an Isagi terminal, which sets ISAGI_RUNTIME_URL, or pass --runtime-url with the URL of a running runtime.',
  runtime_unreachable:
    'Check that the runtime at `context.runtimeUrl` is running. If the URL came from ISAGI_RUNTIME_URL in an old terminal, open a new Isagi terminal.',
  runtime_response_invalid:
    "Use the `isagi` on PATH inside an Isagi terminal, which matches its runtime's version.",
  origin_unresolved:
    'Run from inside a registered worktree, or pass the explicit target flag (--project, --worktree, or --origin). Run `isagi workspace show --json` to list project and worktree IDs.',
  filesystem_write_failed:
    'Check `context.path` and `context.errno`, make the destination writable or choose another, then run the command again.',
  runtime_load_failed:
    'Reinstall the package with the Node version you run it with, so its native modules match; other `isagi` commands keep working.',
};

export interface RuntimeErrorHintInput {
  readonly code: string;
  readonly reason?: string | undefined;
  readonly endpointId?: string | undefined;
}

/** The next step for a runtime API failure, by its envelope code and domain reason. */
export function runtimeRecovery({ code, reason, endpointId }: RuntimeErrorHintInput): string {
  switch (code) {
    case 'api_route_not_found':
      return "This runtime does not serve that command's route; use the `isagi` on PATH inside an Isagi terminal, which matches its runtime's version.";
    case 'api_host_not_allowed':
      return "The runtime refused the request's Host (`data.host`). Add that host to server.allowedHosts in the runtime's config.yaml and restart the runtime; a runtime listening on a specific non-loopback address must list that address.";
    case 'auth_required':
      return 'This runtime has login on. Run `isagi` inside an Isagi terminal or agent, which sets ISAGI_RUNTIME_TOKEN; a plain shell cannot call it. A terminal that outlived a runtime restart needs to be reopened.';
    case 'api_request_parsing_failed':
      return "The runtime refused the request's shape; check the command's flags with `--help`, then report `requestId` if they are right.";
    case 'api_request_decoding_failed':
      return 'Check the flag and JSON value formats with `--help` and retry.';
    case 'worktree_open_rejected':
      return worktreeOpenRecovery(reason);
    case 'worktree_setup_rejected':
      return worktreeSetupRecovery(reason);
    case 'worktree_delete_rejected':
      return worktreeDeleteRecovery(reason);
    case 'worktree_branch_list_rejected':
      return 'Run `isagi workspace show --json` to verify the Git project ID and status.';
    case 'project_path_rejected':
      return projectPathRecovery(reason);
    case 'project_relocation_rejected':
      return projectRelocationRecovery(reason);
    case 'project_delete_rejected':
    case 'project_operation_rejected':
      return 'Stop active commands (`isagi commands list --json` -> `isagi commands stop <name>`) and retry.';
    case 'workspace_reconcile_rejected':
      return reason === 'project_not_found'
        ? 'Run `isagi workspace show --json` to check `--project <projectId>`, or omit `--project` to reconcile all projects.'
        : 'Stop active commands and retry `isagi workspace reconcile --json`.';
    case 'not_in_isagi_context':
      return 'Run this command from inside an Isagi pane or command, or use `isagi workspace show --json` to inspect projects, worktrees, and surfaces.';
    case 'worktree_commands_rejected':
      return worktreeCommandsRecovery(reason, endpointId);
    case 'surface_rejected':
      return surfaceRecovery(reason);
    case 'session_launch_rejected':
      return sessionLaunchRecovery(reason);
    case 'workflow_rejected':
      return workflowRecovery(reason);
    case 'invalid_prompt_input':
      return invalidPromptInputRecovery(reason);
    case 'agent_session_not_found':
      return 'Run `isagi workspace show --json` and `isagi surfaces show <surfaceId> --json` to find a valid `agentSessionId`, or start one with `isagi panes start <surfaceId> --agent <harness> --json`.';
    case 'agent_in_voice_mode':
      return 'The agent is in Fluidcast voice mode. Run `isagi agents mode <agentSessionId> gui --json` (zero-restart when backed by GUI) or `isagi agents mode <agentSessionId> terminal --json` to leave voice mode, then retry.';
    case 'not_in_terminal_mode':
      return 'The agent is under Fluidcast voice mode. Run `isagi agents mode <agentSessionId> terminal --json` to return it to its terminal (this restarts its process, so wait until `isagi agents status` shows it idle), then retry.';
    case 'gui_unavailable':
      return "This agent's harness does not support GUI chat mode; keep it in terminal mode.";
    case 'gui_session_unreadable':
    case 'gui_session_start_failed':
      return 'The GUI session could not be started. Keep using terminal mode or start a new agent pane, or report `requestId`.';
    case 'agent_interaction_changed':
      return 'The agent session controller changed while the request was running. Run `isagi agents status <agentSessionId> --json` and retry.';
    case 'agent_session_deleting':
      return 'This agent session is being deleted with its worktree or project. Run `isagi workspace show --json` to target an active worktree and agent.';
    case 'agent_not_running':
      return 'The agent session has no running terminal process. Run `isagi agents mode <agentSessionId> terminal --json` to restart it and resume its conversation, then retry.';
    case 'agent_session_metadata_unusable':
      return "The agent's native session cannot be identified, so it cannot be switched. Start a new agent with `isagi panes start <surfaceId> --agent <harness> --json` or `isagi panes split`.";
    case 'fluidcast_unavailable':
      return reason === 'harness_unsupported'
        ? "This agent's harness has no Fluidcast support; keep it in terminal mode."
        : 'Fluidcast is not set up. Configure the `fluidcast` section of the global `config.yaml` and restart the runtime, then retry.';
    case 'agent_terminal_stop_failed':
    case 'fluidcast_session_unreadable':
    case 'fluidcast_start_failed':
      return 'The switch to Fluidcast failed and left the agent in `fluidcast_failed`. Run `isagi agents mode <agentSessionId> terminal --json` to return it to its terminal, or report `requestId`.';
    case 'agent_not_ready':
      return agentNotReadyRecovery(reason);
    case 'agent_busy':
      return agentBusyRecovery(reason);
    case 'conversation_unavailable':
      return conversationUnavailableRecovery(reason);
    case 'agent_input_write_failed':
      return 'Writing to the agent terminal failed. Run `isagi agents status <agentSessionId> --json` to check if the session is still live, then retry or report `requestId`.';
    case 'BROWSER_CONTROL_HELD_BY_HUMAN':
      return 'A human currently holds control of this browser pane (see `data.idleExpiresAt`). Run `isagi browsers request-control <id> --json` to ask for control, `isagi browsers wait <id> --json` to wait until it is unclaimed, or `isagi browsers open --json` to open a separate pane.';
    case 'BROWSER_CONTROL_HELD_BY_AGENT':
      return 'An agent already holds control of this browser pane (see `data.leaseExpiresAt`). If you already hold it, connect to `cdp.wsUrl` from `isagi browsers info <id> --json`; otherwise run `isagi browsers wait <id> --json` or open another pane with `isagi browsers open --json`.';
    case 'browser_rejected':
      return browserRejectedRecovery(reason);
    case 'browser_launch_failed':
      return 'Chromium failed to start or open the browser target. Inspect `data.diagnostic` (if `data.browserSessionId` is present, the pane was created and can be retried or closed with `isagi browsers close <id> --json`).';
    case 'browser_host_setup_required':
      return 'Host setup is required before Chromium can run (see `data.missingLibraries` and `data.diagnostic`). Install the missing libraries on the runtime host and retry (if `data.browserSessionId` is present, you can reuse or close that pane with `isagi browsers close <id> --json`).';
    case 'git_command_failed':
    case 'runtime_database_failed':
    case 'runtime_state_file_failed':
    case 'runtime_data_directory_failed':
      return 'Check runtime diagnostics in `data` and retry, or report `requestId`.';
    default:
      return 'Read `reason` and `data` for what the runtime refused; correct the request, or report `requestId`.';
  }
}

function worktreeOpenRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'setup_trust_required':
    case 'setup_trust_mismatch':
      return 'Run `isagi worktrees setup preflight --json` to inspect hooks and hash, then `isagi worktrees setup trust --hash <hash>` (or `--disable`).';
    case 'setup_config_invalid':
      return 'Fix worktree setup hooks in `.isagi/config.yaml`, then run `isagi worktrees setup preflight --json`.';
    case 'branch_not_found':
    case 'base_ref_not_found':
    case 'new_branch_requires_base':
    case 'invalid_branch_name':
      return 'Run `isagi worktrees branches --json` to inspect branches, or pass `--base <ref>` with a valid branch name.';
    case 'branch_exists':
    case 'worktree_exists':
      return 'Omit `--mode create_new` to adopt the existing branch/worktree, or pick a new branch name.';
    case 'checkout_path_exists':
    case 'checkout_path_registered':
    case 'checkout_parent_unavailable':
      return 'Run `isagi workspace reconcile --json` or clear the conflicting path on the runtime host, then retry.';
    default:
      return 'Run `isagi workspace show --json` to verify the Git project ID and status (or `isagi projects relocate` if missing).';
  }
}

function worktreeSetupRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'setup_trust_mismatch':
      return 'Run `isagi worktrees setup preflight --json` to get the current hash, then retry `isagi worktrees setup trust --hash <hash>`.';
    case 'setup_not_configured':
      return 'No setup hooks are configured in `.isagi/config.yaml`; open worktrees directly with `isagi worktrees open <branch>`.';
    case 'setup_config_invalid':
      return 'Fix worktree setup hooks in `.isagi/config.yaml`, then re-run `isagi worktrees setup preflight --json`.';
    default:
      return 'Run `isagi workspace show --json` to verify the Git project ID and status.';
  }
}

function worktreeDeleteRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'dirty_checkout_requires_force':
      return 'Run `isagi worktrees delete preflight --project <projectId> --worktree <worktreeId> --json` to inspect state, then re-run `isagi worktrees delete --project <projectId> --worktree <worktreeId> --force` to remove a dirty checkout.';
    case 'root_worktree_not_deletable':
      return 'Root worktrees cannot be deleted; run `isagi projects delete <projectId>` to remove the project instead.';
    case 'command_cleanup_failed':
    case 'pty_teardown_failed':
      return 'Stop active commands (`isagi commands list --json` -> `isagi commands stop <name>`) and retry `isagi worktrees delete`.';
    default:
      return 'Run `isagi workspace show --json` to verify the project and worktree IDs.';
  }
}

function projectPathRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'not_repository_root':
    case 'linked_worktree_checkout':
    case 'bare_repository':
      return 'Pass the main Git repository root directory rather than a subdirectory, linked worktree, or bare repository.';
    default:
      return 'Pass an existing, readable directory path on the runtime host (run `isagi workspace show --json` to inspect current roots).';
  }
}

function projectRelocationRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'project_not_missing':
      return 'Run `isagi workspace reconcile --json` first; only projects with status `missing` can be relocated.';
    case 'project_path_already_registered':
      return 'Run `isagi workspace show --json` to inspect `data.conflictingProjectId` or delete the duplicate project.';
    default:
      return 'Run `isagi workspace show --json` to verify the project ID and kind.';
  }
}

function worktreeCommandsRecovery(
  reason: string | undefined,
  endpointId?: string | undefined,
): string {
  switch (reason) {
    case 'worktree_not_found':
      return 'Run `isagi workspace show --json` to find a valid `--worktree <id>`.';
    case 'command_not_found':
      return 'Run `isagi commands list --json` to list configured and retained command names for this worktree.';
    case 'command_config_invalid':
      return endpointId === 'commands.spawn'
        ? 'Fix the invalid field in your `--config` JSON or spawn flags, and run `isagi commands spawn --help` for the full schema.'
        : 'Run `isagi commands list --json` to read the `.isagi/config.yaml` diagnostic, fix the config, and retry.';
    case 'command_running':
      return 'Stop it first with `isagi commands stop <name>`, then retry.';
    case 'command_already_exists':
      return 'Choose a different command name (for example, append a short hex suffix), run `isagi commands list --json` and use `run`/`restart` on an existing command, or stop an active removed command first with `isagi commands stop <name>`.';
    default:
      return 'Inspect `isagi commands logs <name> --json` for diagnostics, or report `requestId`.';
  }
}

function surfaceRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'surface_not_empty':
      return 'Surface already has panes; run `isagi surfaces show <surfaceId> --json` and use `isagi panes split <paneId> --direction <dir>` instead.';
    case 'surface_not_found':
    case 'worktree_not_found':
      return 'Run `isagi workspace show --json` to list current worktree and surface IDs.';
    case 'pane_not_found':
      return 'Run `isagi surfaces show <surfaceId> --json` or `isagi workspace show --json` to verify the pane ID and pass `--worktree <id>` for its owning worktree.';
    case 'invalid_surface_title':
      return 'Pass a non-empty surface title between 1 and 80 characters.';
    default:
      return 'Run `isagi surfaces show <surfaceId> --json` or `isagi workspace show --json` to inspect current layout state.';
  }
}

function sessionLaunchRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'invalid_launch_options':
      return 'Fix `--model`/`--effort` per `data.diagnostic` (for OpenCode, pass `--model provider/model`, and include `--model` whenever `--effort` is set).';
    case 'worktree_not_found':
      return 'Run `isagi workspace show --json` to verify the target worktree.';
    default:
      return "Check harness availability/config in the global `config.yaml` under the runtime's data root, or retry with another `--agent <harness>` or `--terminal`.";
  }
}

function workflowRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'workflow_run_not_found':
      return 'Run `isagi workflows runs list --json` to find a valid run ID.';
    case 'workflow_execution_not_found':
    case 'workflow_wait_not_found':
      return 'Run `isagi workflows runs show <runId> --json` to read `run.current.executionId` and active wait state.';
    case 'workflow_user_input_invalid':
      return 'Read `run.current.wait.questions` via `isagi workflows runs show <runId> --json` and pass matching `--answers` (omit `--answers` for `user_continue`).';
    case 'workflow_control_unavailable':
      return 'Run `isagi workflows runs show <runId> --json` and check `run.controls` (for example, `cancel` a run before `dismiss`).';
    case 'workflow_surface_busy':
      return 'Cancel/dismiss `data.activeWorkflowRunId` (`isagi workflows runs cancel` / `dismiss`), or pass `--surface-placement create:<title>`.';
    case 'unknown_workflow_key':
      return 'Run `isagi workflows list --json` to see available workflow keys for the origin.';
    case 'worktree_not_found':
    case 'surface_not_found':
    case 'surface_worktree_mismatch':
    case 'pane_not_found':
    case 'agent_session_not_on_surface':
      return 'Run `isagi workspace show --json` or `isagi surfaces show <surfaceId> --json` and correct `--origin` or placement flags.';
    default:
      return 'Inspect `reason` and `data`, or run `isagi workflows runs show <runId> --json`.';
  }
}

function invalidPromptInputRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'empty_input':
      return 'Pass prompt text, `@<path>`, `-` to read stdin, or at least one `--skill` / `--command` modifier (`isagi agents send --help`).';
    case 'invalid_modifier':
      return 'Fix `--skill` / `--command` names: omit leading `/` or `$`, avoid whitespace/control characters, and do not mix `--command` with other modifiers (`isagi agents send --help`).';
    default:
      return 'Check prompt and modifier values with `isagi agents send --help` and retry.';
  }
}

function agentNotReadyRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'harness_unavailable':
      return "This session's harness is unavailable in this runtime. Check harness enablement in global `config.yaml` or start a pane with another `--agent <harness>`.";
    case 'capture_gap':
      return 'Status capture lost events so readiness is uncertain. Run `isagi agents status <agentSessionId> --json` to inspect current activity before retrying.';
    default:
      return 'The agent has not become ready for input yet. Run `isagi agents status <agentSessionId> --json` and retry `isagi agents send` once it is ready.';
  }
}

function agentBusyRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'working':
      return 'The agent is working on a turn. Run `isagi agents wait <agentSessionId> --json` for it to finish, or run `isagi agents interrupt <agentSessionId> --json` followed by `isagi agents wait <agentSessionId> --json` to steer it.';
    case 'blocked':
      return 'The agent is waiting on a human prompt. Run `isagi agents status <agentSessionId> --json` to inspect `blockedKind`, or run `isagi agents interrupt <agentSessionId> --json` followed by `isagi agents wait <agentSessionId> --json` to dismiss/cancel it.';
    default:
      return 'The agent status changed right before input was written. Run `isagi agents status <agentSessionId> --json` or `isagi agents wait <agentSessionId> --json`, then retry `isagi agents send`.';
  }
}

function conversationUnavailableRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'turn_not_ended':
      return 'The latest turn has not ended yet. Run `isagi agents wait <agentSessionId> --json` until it settles, then retry `isagi agents reply`.';
    case 'reply_not_found':
      return 'No assistant reply was found for that turn or session. Run `isagi agents status <agentSessionId> --json` or `isagi agents history <agentSessionId> --json` to inspect what was recorded.';
    case 'harness_unavailable':
      return "Run `isagi agents status <agentSessionId> --json` to inspect the session's harness; enable it in global `config.yaml` and restart the runtime, or start a pane with an available harness via `isagi panes start <surfaceId> --agent <harness> --json`.";
    default:
      return 'The session observation or native transcript could not be read. Run `isagi agents status <agentSessionId> --json` and retry, or report `requestId`.';
  }
}

function browserRejectedRecovery(reason: string | undefined): string {
  switch (reason) {
    case 'browser_not_running':
      return 'This browser pane does not have a running Chromium window yet. Run `isagi browsers request-control <id> --json` to start it and acquire agent control, then connect to `cdp.wsUrl`.';
    case 'browser_starting':
      return 'This browser pane is currently starting Chromium. Wait a moment, inspect `isagi browsers info <id> --json`, and retry.';
    case 'control_request_pending':
      return 'Another control request is already pending for this browser pane. Run `isagi browsers wait <id> --json` or open a separate pane with `isagi browsers open --json`.';
    case 'target_not_found':
      return 'Browser pane was not found. Run `isagi browsers list --json` to list active browser session IDs in this worktree.';
    case 'browser_unavailable':
      return 'Chromium is not ready on the runtime host yet. Check `data.diagnostic` (if `data.browserSessionId` is present, you can reuse or close that pane with `isagi browsers close <id> --json`) and retry.';
    default:
      return 'Inspect `reason` and `data` (and `isagi browsers list --json`), correct the request, and retry.';
  }
}
