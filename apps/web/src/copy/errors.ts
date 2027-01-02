import { Schema } from 'effect';

import { workflowRejectedErrorSchema } from '@isagi/shared/contracts';
import type {
  ApiError,
  BrowserHostSetupReason,
  BrowserLaunchFailureReason,
  BrowserRejectionReason,
  EditorAttemptFailureReason,
  EditorRejectionReason,
  ProjectOrderRejectionReason,
  ProjectPathRejectionReason,
  ProjectRelocationRejectionReason,
  PtyWebSocketErrorCode,
  SessionLaunchRejectionReason,
  SurfaceOrderRejectionReason,
  ToolRejectionReason,
  WorktreeDeleteRejectionReason,
  WorktreeOperationRejectionReason,
  WorktreeOrderRejectionReason,
  WorkflowRejectionReason,
  WorktreeSetupRejectionReason,
} from '@isagi/shared/contracts';

import { guiErrorCodeCopy } from './chat.js';
import { editorAttemptFailureCopy } from './editor.js';
import { workflowLoadFailureReasonCopyOrFallback } from './workflows.js';

// User-facing copy for runtime failures. The runtime and contracts emit stable
// error codes (plus dry, diagnostic-only `message` strings for logs and bug
// reports); every word a person actually reads is authored here, keyed off those
// codes. A runtime-supplied string never becomes primary copy here; it appears
// only as framed detail inside a diagnostic.

// Shared phrasings so the same fact reads the same way wherever it surfaces.
const projectGone = "That project isn't on Isagi's list anymore.";
const projectFilesGone = "That project's files aren't where Isagi left them.";
const worktreeGone = "Can't find that worktree. Did it get removed?";
const surfaceGone = "That surface isn't here anymore.";
const orderNotSaved = "Couldn't save that order.";
const setupConfigInvalid = "This project's .isagi setup config is malformed.";
const setupTrustMismatch = 'The setup hooks changed since you last trusted them.';
// A folder project maintains its own single environment, so every checkout
// management family refuses with the same fact.
const folderProjectNoWorktrees = 'This project is a plain folder, so it has no worktrees.';
// The same two Git facts refuse a worktree the person opened by hand and a
// worktree a workflow asked for, so they read identically in both places.
const branchNameRejected = "Git won't accept that branch name.";
const baseRefMissing = "Couldn't find the base ref to branch from.";
// A create that found the thing already there. The same two facts refuse a
// worktree the person asked for by hand and one a workflow's placement asked for.
const branchAlreadyExists = 'That branch already exists.';
const worktreeAlreadyExists = "There's already a worktree for that branch.";
const harnessLaunchBlockCopy = {
  onboarding_incomplete: 'Harness setup is incomplete, so Isagi cannot start this session.',
  config_invalid: 'Harness configuration is invalid, so Isagi cannot start this session.',
  inventory_pending: 'Isagi is still checking this harness. Try opening the session again shortly.',
  harness_disabled: 'This harness is disabled in Isagi configuration.',
  harness_missing: 'This harness is not installed in the runtime environment.',
  harness_incompatible: 'This harness version is not compatible with Isagi.',
  harness_probe_failed: 'Isagi could not determine whether this harness is available.',
  harness_unavailable: 'This harness is not available in this version of Isagi.',
} as const;

interface CodeCopy {
  readonly summary: string;
  readonly byReason?: Readonly<Record<string, string>>;
}

/**
 * A partial reason map checked against a contract reason union. Reasons left out
 * fall through to the code's `summary` on purpose; the point of the constraint is
 * that a reason which is *listed* must actually exist, so a renamed or misspelled
 * literal fails the build instead of quietly never matching.
 */
function byReason<Reason extends string>(
  map: Partial<Record<Reason, string>>,
): Readonly<Record<string, string>> {
  // The constraint is on the argument, where it does its work. Reason lookups
  // are already treated as possibly-absent at the call site, which is exactly
  // what a partial map is.
  return map as Readonly<Record<string, string>>;
}

// Keyed by API error `code`. `byReason` refines on `data.reason` where the reason
// changes what the user should do; otherwise `summary` carries the whole message.
const apiErrorCopy: Readonly<Record<string, CodeCopy>> = {
  // `PATCH /api/v1/config`, the one config write path (onboarding's Launch).
  harness_policy_conflict: {
    summary: 'Your harness configuration changed before this save could apply. Try again.',
  },
  harness_config_invalid: {
    summary: 'Your harness configuration in config.yaml is invalid and was left untouched.',
  },
  control_plane_not_ready: {
    summary: 'Isagi is still checking your environment. Try again in a moment.',
  },
  config_patch_invalid: {
    summary: 'The runtime refused this config change, so nothing was saved.',
  },
  // Reachable when a client calls the runtime at an address its Host guard refuses, such as a browser opening the
  // runtime at an unlisted non-loopback name. The generic line would hide the fix.
  api_host_not_allowed: {
    summary:
      'The runtime turned this address away. List it in server.allowedHosts on the runtime, then restart it.',
  },
  project_path_rejected: {
    summary: "Isagi can't use that path.",
    byReason: byReason<ProjectPathRejectionReason>({
      path_not_found: "There's nothing at that path.",
      not_directory: "That path isn't a folder.",
      not_git_repository: "That folder isn't a Git repository.",
      not_repository_root: "That's inside a repo, but not its root. Point Isagi at the top.",
      linked_worktree_checkout:
        "That's a linked worktree, not the main checkout. Use the repo root.",
      bare_repository: "That's a bare Git repository — there's no working tree to open.",
      git_unavailable: "Isagi couldn't run Git to check that folder.",
      git_metadata_unreadable:
        "There's Git data at or above that folder, but Git won't read it. Fix or remove it, then try again.",
      git_metadata_indeterminate:
        "Isagi couldn't inspect that folder or the ones above it, so it can't tell whether Git is involved.",
      permission_denied: "Isagi isn't allowed to read that path.",
      // Reworded: the probe was inconclusive, so this must not assert that the
      // path is a repository at all.
      git_command_failed: "Git couldn't tell Isagi what that folder is.",
    }),
  },
  workspace_active_context_rejected: {
    summary: "Couldn't switch to that worktree.",
    byReason: {
      project_not_found: projectGone,
      worktree_not_found: worktreeGone,
      project_not_present: projectFilesGone,
    },
  },
  worktree_branch_list_rejected: {
    summary: "Couldn't list branches for that project.",
    byReason: byReason<WorktreeOperationRejectionReason>({
      project_not_found: projectGone,
      project_not_present: projectFilesGone,
      worktrees_not_supported: folderProjectNoWorktrees,
    }),
  },
  worktree_open_rejected: {
    summary: "Couldn't open that worktree.",
    byReason: byReason<WorktreeOperationRejectionReason>({
      project_not_found: projectGone,
      project_not_present: projectFilesGone,
      branch_not_found: "Git doesn't have that branch.",
      new_branch_requires_base: 'A new branch needs a base ref to grow from.',
      invalid_branch_name: branchNameRejected,
      base_ref_not_found: baseRefMissing,
      checkout_path_exists: "Something's already sitting at that checkout path.",
      checkout_path_registered: 'Another worktree already claims that checkout path.',
      checkout_parent_unavailable: "The folder that should hold this worktree isn't there.",
      worktree_not_found: worktreeGone,
      setup_config_invalid: setupConfigInvalid,
      setup_trust_required: 'These setup hooks need your OK before they can run.',
      setup_trust_mismatch: setupTrustMismatch,
      worktrees_not_supported: folderProjectNoWorktrees,
      // Only reachable when the caller asked to create rather than adopt, so
      // "already exists" is the refusal, not a state to work with.
      branch_exists: branchAlreadyExists,
      worktree_exists: worktreeAlreadyExists,
    }),
  },
  worktree_setup_rejected: {
    summary: "Couldn't run setup for that worktree.",
    byReason: byReason<WorktreeSetupRejectionReason>({
      project_not_found: projectGone,
      project_not_present: projectFilesGone,
      setup_not_configured: 'This project has no setup hooks to run.',
      setup_config_invalid: setupConfigInvalid,
      setup_trust_mismatch: setupTrustMismatch,
      worktrees_not_supported: folderProjectNoWorktrees,
    }),
  },
  worktree_delete_rejected: {
    summary: "Couldn't delete that worktree.",
    byReason: byReason<WorktreeDeleteRejectionReason>({
      project_not_found: projectGone,
      project_not_present: projectFilesGone,
      worktree_not_found: worktreeGone,
      root_worktree_not_deletable: 'The root worktree cannot be deleted.',
      dirty_checkout_requires_force: 'That checkout has changes. Confirm checkout removal first.',
      root_worktree_not_found: "Couldn't find the root checkout to select afterward.",
      worktrees_not_supported: folderProjectNoWorktrees,
      pty_teardown_failed: "Couldn't stop active sessions in that worktree.",
    }),
  },
  workspace_reconcile_rejected: {
    summary: "Couldn't refresh that project.",
    byReason: {
      project_not_found: projectGone,
    },
  },
  surface_rejected: {
    summary: surfaceGone,
    byReason: {
      surface_not_found: surfaceGone,
      pane_not_found: "That pane isn't here anymore.",
      invalid_surface_title: "That surface title won't work.",
      surface_not_empty: 'That surface already has panes. Split one instead.',
      // A claim made under a controller the agent has since left.
      process_incarnation_stale: 'The process this pane was following has already moved on.',
    },
  },
  worktree_environment_focus_rejected: {
    summary: "Couldn't save that focus change.",
    byReason: {
      worktree_not_found: worktreeGone,
      surface_not_found: surfaceGone,
      pane_not_found: "That pane isn't here anymore.",
    },
  },
  agent_session_not_found: {
    summary: "That agent isn't in a pane anymore.",
  },
  agent_session_deleting: {
    summary: "That agent's worktree is being deleted, so it can't switch now.",
  },
  agent_session_metadata_unusable: {
    summary:
      "Isagi can't tell which conversation this agent was in, so it left the terminal alone.",
  },
  fluidcast_unavailable: {
    summary: "Fluidcast isn't available for this agent.",
    byReason: {
      disabled: 'Fluidcast is turned off in Isagi configuration.',
      invalid_config: "Isagi's fluidcast configuration is invalid. Fix it and restart the runtime.",
      harness_unsupported: "This agent's harness doesn't support Fluidcast.",
    },
  },
  fluidcast_session_unreadable: {
    summary: "Fluidcast couldn't read this agent's conversation. The terminal was stopped.",
  },
  fluidcast_start_failed: {
    summary: "Fluidcast didn't start. The terminal was stopped.",
    byReason: {
      executable_not_found:
        "Couldn't find the agent's executable for Fluidcast. The terminal was stopped.",
      instrumentation_failed:
        "Couldn't set up the agent's hooks for Fluidcast. The terminal was stopped.",
      session_build_failed: "The Fluidcast session didn't come up. The terminal was stopped.",
    },
  },
  agent_terminal_stop_failed: {
    summary: "Couldn't stop the terminal, so Fluidcast didn't start.",
  },
  agent_interaction_changed: {
    summary: 'This agent changed before your request reached it. Try again.',
  },
  ...guiErrorCodeCopy,
  session_launch_rejected: {
    summary: "Couldn't start a session there.",
    byReason: {
      worktree_not_found: worktreeGone,
      invalid_launch_options: "Those session launch options won't work for this harness.",
      ...harnessLaunchBlockCopy,
    } satisfies Record<SessionLaunchRejectionReason, string>,
  },
  workflow_rejected: {
    summary: "Isagi couldn't complete that workflow action.",
    byReason: byReason<WorkflowRejectionReason>({
      unknown_workflow_key: "Isagi doesn't recognize that workflow.",
      workflow_discovery_failed: "Couldn't read a workflow source path.",
      workflow_load_failed: "Couldn't load that workflow's verified build.",
      worktree_not_found: worktreeGone,
      surface_not_found: surfaceGone,
      surface_worktree_mismatch: 'That surface belongs to a different worktree.',
      pane_not_found: "That pane isn't here anymore.",
      agent_session_not_on_surface: "That agent session isn't on this surface.",
      workflow_launch_context_mismatch: "That pane and agent session don't match.",
      workflow_command_failed: "That workflow couldn't describe itself, so Isagi can't start it.",
      // The fallback body only: the palette shows the workflow's own refusal when it gave one.
      workflow_parse_rejected:
        'The workflow turned this launch down. Its reason is in the details.',
      workflow_parameters_invalid: "This workflow returned launch parameters Isagi can't store.",
      // Destination wording: the busy surface is the one the run was aimed at, which is not
      // necessarily the one the person is looking at.
      workflow_surface_busy: 'That surface already has a workflow on it. Dismiss that one first.',
      workflow_run_not_found: "That workflow run isn't here anymore.",
      workflow_execution_not_found: "That step isn't part of this run.",
      workflow_operation_not_found: "That recorded call isn't part of this run.",
      workflow_checkpoint_not_found: "That checkpoint isn't here anymore.",
      workflow_checkpoint_file_not_found: "That file isn't in this checkpoint.",
      // The run moved on between the bar drawing the button and the click landing.
      workflow_control_unavailable: "That doesn't apply to this run right now. It's moved on.",
      workflow_wait_not_found: "That question isn't waiting for an answer anymore.",
      workflow_user_input_invalid:
        "Those answers didn't go through. Check the fields and try again.",
      workflow_agent_observation_unavailable:
        "Isagi couldn't refresh that agent session, so the retry didn't change the run.",
      workflow_placement_failed:
        "This workflow couldn't decide where to run, so nothing was started.",
      workflow_placement_invalid: "That isn't a place this workflow can run.",
      workflow_worktree_creation_unsupported: folderProjectNoWorktrees,
      workflow_branch_invalid: branchNameRejected,
      workflow_base_ref_not_found: baseRefMissing,
      workflow_environment_collision:
        'Something already sits where this workflow wanted to set up.',
      workflow_preparation_failed: "Couldn't set up this workflow's worktree or surface.",
      // Commits are recorded, not kept; Git may have discarded this one. The message says which.
      workflow_checkpoint_commit_unavailable:
        "The commit that checkpoint was taken on isn't available anymore.",
      // The file's path, size and digest stay on screen, so this names the saved bytes.
      workflow_checkpoint_content_unavailable:
        "Isagi couldn't read the bytes this checkpoint saved for that file.",
      workflow_checkpoint_export_failed:
        'The export stopped part-way. Whatever it already created is still there.',
      workflow_structure_validation_failed: "That workflow's graph didn't pass verification.",
      // Resume and Retry reload the latest build; this one no longer fits where the run is parked.
      workflow_code_incompatible:
        "The latest build doesn't fit where this run is parked, so nothing changed. Put the graph back, rebuild, and try again.",
      workflow_checkpoint_destination_rejected: "That folder can't hold the export.",
    }),
  },
  worktree_commands_rejected: {
    summary: "Isagi couldn't complete that command action.",
    byReason: {
      worktree_not_found: worktreeGone,
      command_config_invalid: "Couldn't read this command's config.",
      command_not_found: "Isagi doesn't know that command anymore.",
      command_running: 'That command is still running. Stop it before deleting it.',
      command_action_failed: "Couldn't stop that command — it may still be running.",
    },
  },
  project_relocation_rejected: {
    summary: "Couldn't move that project.",
    byReason: byReason<ProjectRelocationRejectionReason>({
      project_not_found: projectGone,
      project_not_missing: "That project isn't missing — there's nothing to relocate.",
      project_path_already_registered: 'Another project already lives at that path.',
      relocation_not_supported:
        "Isagi can't move a folder project. Put the folder back, or remove it and add the new location.",
    }),
  },
  // Sibling reorder refusals. Most of the runtime's reasons describe a client
  // that asked for something the rail cannot express — a cross-project move, or
  // the pinned root — so they are trust-boundary checks rather than states a
  // person can reach or act on, and they deliberately read as the summary. Only
  // a concurrent disappearance tells the user something they did not already
  // know, so only those get their own line.
  //
  // The `before_*` reasons are deliberately absent. They mean the *anchor* went
  // away, and the disappearance lines all name the thing the user dragged —
  // which is still on screen, hosting the message. Saying it is gone would be
  // false, so those reasons read as the summary instead.
  project_order_rejected: {
    summary: orderNotSaved,
    byReason: byReason<ProjectOrderRejectionReason>({
      project_not_found: projectGone,
      project_not_present: projectFilesGone,
    }),
  },
  worktree_order_rejected: {
    summary: orderNotSaved,
    byReason: byReason<WorktreeOrderRejectionReason>({
      project_not_found: projectGone,
      project_not_present: projectFilesGone,
      worktree_not_found: worktreeGone,
      worktrees_not_supported: folderProjectNoWorktrees,
    }),
  },
  surface_order_rejected: {
    summary: orderNotSaved,
    byReason: byReason<SurfaceOrderRejectionReason>({
      worktree_not_found: worktreeGone,
      surface_not_found: surfaceGone,
    }),
  },
  browser_rejected: {
    summary: "Isagi couldn't open that address.",
    byReason: byReason<BrowserRejectionReason>({
      browser_unavailable: 'Chromium is not ready yet. Wait for provisioning to finish and retry.',
      invalid_url: "That doesn't look like a valid URL or file path.",
      scheme_not_allowed: 'Only http, https, and file addresses can be opened here.',
      artifact_unsupported: "That file type can't be previewed in the browser.",
      file_not_found: "Isagi couldn't find that file on the machine running the runtime.",
      target_not_found: 'This browser page is no longer open.',
      file_chooser_not_open: 'The page is no longer waiting for files.',
      download_not_found: 'That download is no longer available.',
      control_request_pending: 'Another agent is already asking for control of this browser.',
      browser_starting: 'The browser is still starting. Control can change hands once it runs.',
      browser_not_running: "The browser isn't running. Open its pane to start it.",
    }),
  },
  browser_launch_failed: {
    summary: "Couldn't start or reach Chromium.",
    byReason: byReason<BrowserLaunchFailureReason>({
      launch_failed: "Couldn't start Chromium on this host.",
      chromium_crashed: 'Chromium stopped unexpectedly. Open the page again.',
      target_create_failed: "Chromium couldn't open a new browser window.",
    }),
  },
  browser_host_setup_required: {
    summary: 'Host setup is required before Chromium can run.',
    byReason: byReason<BrowserHostSetupReason>({
      missing_libraries: 'Chromium is missing required shared libraries on this host.',
      sandbox_blocked: 'Linux sandboxing blocked Chromium on this host.',
      root_sandbox_unsupported: "Chromium won't run as root.",
    }),
  },
  browser_upload_too_large: {
    summary: 'Those files exceed the 48 MiB / 20 file upload limit.',
  },
  BROWSER_CONTROL_HELD_BY_HUMAN: {
    summary: 'A person is in control of this browser.',
  },
  BROWSER_CONTROL_HELD_BY_AGENT: {
    summary: 'An agent is in control of this browser. Take control first.',
  },
  tool_rejected: {
    summary: "Couldn't retry the download.",
    byReason: byReason<ToolRejectionReason>({
      tool_provisioning_busy: 'The download is already retrying.',
    }),
  },
  editor_rejected: {
    summary: "Couldn't open the editor.",
    byReason: byReason<EditorRejectionReason>({
      worktree_not_found: worktreeGone,
      editor_context_not_found: "That editor isn't here anymore.",
      editor_unavailable: "The editor isn't installed yet.",
      editor_incarnation_superseded: 'That editor process has already been replaced.',
    }),
  },
  editor_launch_failed: {
    summary: "The editor didn't start.",
    // Built from the pane's own map so a launch failure reads identically
    // whether it arrives as this response or is read back from the projection.
    byReason: byReason<EditorAttemptFailureReason>(editorAttemptFailureCopy),
  },
  editor_diagnostics_unavailable: {
    summary: "Couldn't read the editor's startup output.",
  },
  git_command_failed: {
    summary: "A Git command didn't go through.",
  },
  runtime_database_failed: {
    summary: "Isagi's local database didn't cooperate.",
  },
  runtime_state_file_failed: {
    summary: "Isagi couldn't read or write its saved state.",
  },
  runtime_data_directory_failed: {
    summary: "Isagi couldn't prepare its data folder.",
  },
  api_request_decoding_failed: {
    summary: 'The runtime turned down a request it should have understood.',
  },
  api_request_parsing_failed: {
    summary: 'The runtime turned down a request it should have understood.',
  },
  api_response_encoding_failed: {
    summary: "The runtime's reply didn't match what Isagi expected.",
  },
  api_route_not_found: {
    summary: 'Isagi asked the runtime for something it does not offer.',
  },
  api_unhandled_error: {
    summary: 'Something went wrong inside the runtime.',
  },
  // The access guard's refusal. The page flips to the sign-in view on any 401, so this line shows
  // only where a request's own failure is printed before that happens.
  auth_required: {
    summary: 'The runtime wants you to sign in first.',
  },
  // The sign-in form prints it after the code, terminal style: `auth_login_failed · …`.
  auth_login_failed: {
    summary: "that pair didn't match.",
  },
};

const genericApiError = 'The runtime ran into a problem.';
const transportError = "Couldn't reach the runtime. Is it still running?";
const decodeError = "The runtime sent something Isagi couldn't read.";
const unknownError = 'Something went wrong.';

function readReason(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'reason' in data) {
    const reason = (data as { readonly reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : undefined;
  }
  return undefined;
}

export const runtimeErrorCopy = {
  // The human-readable line for a structured API error, chosen by code + reason.
  fromApiError: (apiError: ApiError): string => {
    const entry = apiErrorCopy[apiError.code];
    if (!entry) {
      return genericApiError;
    }
    const reason = readReason(apiError.data);
    if (reason === 'workflow_load_failed' && Schema.is(workflowRejectedErrorSchema)(apiError)) {
      const loadReason = apiError.data.workflowLoadFailureReason;
      if (loadReason) return workflowLoadFailureReasonCopyOrFallback(loadReason);
    }
    return (reason && entry.byReason?.[reason]) || entry.summary;
  },
  // Compact diagnostic suffix so early users can quote something in a bug report.
  diagnostic: (apiError: ApiError): string => `${apiError.code} · request ${apiError.requestId}`,
  transport: transportError,
  decode: decodeError,
  unknown: unknownError,
} as const;

/**
 * The launch failures whose `message` is worth quoting: the workflow's own `command`, `parse` or
 * `placement` code threw it (verbatim), or the runtime named the parameter path `parse` got wrong.
 * Every other reason's message repeats what the body already says.
 */
const messageSourceByReason: Partial<Record<WorkflowRejectionReason, string>> = {
  workflow_command_failed: 'Workflow message',
  workflow_parse_rejected: 'Workflow message',
  workflow_placement_failed: 'Workflow message',
  workflow_parameters_invalid: 'Runtime message',
};

/**
 * Structured diagnostic detail for a workflow rejection: framed absolute source
 * and package paths above the stable `code · request` line. Paths are diagnostic
 * facts, never primary copy. Sections are omitted (not left as empty labels) when
 * their optional contract fields are absent, and shadowed-package order is
 * preserved. A launch failure whose message is worth quoting adds it as a framed
 * line (see `messageSourceByReason`). A non-`workflow_rejected` error (or one
 * carrying none of these) degrades to the plain `code · request` line. Rendered
 * in a `whitespace-pre-wrap` mono panel, so newlines are meaningful.
 */
export function apiErrorDiagnostic(apiError: ApiError): string {
  const lines: string[] = [];
  if (Schema.is(workflowRejectedErrorSchema)(apiError)) {
    const { data } = apiError;
    if (data.workflowSourceDirectory) {
      lines.push(`Source directory: ${data.workflowSourceDirectory}`);
    }
    if (data.workflowPackageDirectory) {
      lines.push(`Workflow package: ${data.workflowPackageDirectory}`);
    }
    for (const shadowed of data.shadowedWorkflowPackageDirectories ?? []) {
      lines.push(`Shadowed package: ${shadowed}`);
    }
    // Which registrations no longer fit, as the verifier reported them.
    if ('diagnostics' in data) {
      for (const diagnostic of data.diagnostics) {
        const at = [diagnostic.at.graphKey, diagnostic.at.nodeId ?? diagnostic.at.edgeId]
          .filter(Boolean)
          .join('/');
        lines.push(`${diagnostic.code}${at ? ` (${at})` : ''}: ${diagnostic.message}`);
      }
    }
    if ('destinationPath' in data) {
      lines.push(`Destination: ${data.destinationPath} (${data.destinationIssue})`);
    }
    const messageSource = messageSourceByReason[data.reason];
    const message = apiError.message.trim();
    if (messageSource && message) lines.push(`${messageSource}: ${message}`);
  }
  const trailing = runtimeErrorCopy.diagnostic(apiError);
  return lines.length > 0 ? `${lines.join('\n')}\n\n${trailing}` : trailing;
}

export function endpointDiagnostic(endpointId: string): string {
  return `Endpoint: ${endpointId}`;
}

// Local pseudo-codes for socket conditions the client detects itself (the runtime
// never reports them), folded into the same registry so PTY copy reads as one set.
export type PtySocketErrorReason =
  | PtyWebSocketErrorCode
  | 'socket_unavailable'
  | 'socket_disconnected';

const ptySocketErrorByReason: Readonly<Record<PtySocketErrorReason, string>> = {
  invalid_session_id: "That isn't a session Isagi recognizes.",
  invalid_message: "Isagi couldn't read that terminal message.",
  session_not_found: "That session's gone — looks like it already wrapped up.",
  session_not_running: "This session isn't running anymore.",
  active_process_missing: 'This session has no active process to attach to yet.',
  active_process_not_running: "This session's active process is not running.",
  process_incarnation_stale: 'The process this pane was following has already moved on.',
  harness_metadata_missing:
    'The harness session record is missing, so this pane needs a replacement.',
  harness_metadata_invalid:
    'The harness session record is unreadable, so this pane needs a replacement.',
  unsupported_harness: 'This harness is not wired into Isagi yet.',
  ...harnessLaunchBlockCopy,
  session_already_attached: 'This session is already attached in another pane.',
  session_attachment_moved: 'This session moved to another pane, window or device.',
  stream_superseded: 'This stream opened somewhere else.',
  attach_token_missing: 'This pane needs to claim the session before attaching.',
  attach_token_invalid: 'This pane no longer has the current attach claim.',
  attach_token_expired: 'This attach claim expired. Claim the session again.',
  log_read_failed: "Couldn't replay this session's history.",
  backend_unavailable: "This session's backend isn't available.",
  backend_session_missing: "This session's backend is gone.",
  backend_attach_failed: "Couldn't attach to this session.",
  pty_write_failed: "The session wouldn't take that input.",
  pty_state_load_failed: "Couldn't load this session's state.",
  unknown: 'The terminal connection gave out.',
  socket_unavailable: 'Lost the terminal connection.',
  socket_disconnected: 'Terminal connection dropped.',
};

export const ptySocketErrorCopy = {
  byReason: (reason: PtySocketErrorReason): string => ptySocketErrorByReason[reason],
  /**
   * The line a terminal shows in its own buffer when the attach never happened.
   * `detail` is the already-formatted, web-owned failure line (summary plus its
   * diagnostic `code · request` suffix) — never a runtime-authored message.
   */
  connectFailed: (detail: string) => `\r\n${detail}\r\n`,
} as const;
