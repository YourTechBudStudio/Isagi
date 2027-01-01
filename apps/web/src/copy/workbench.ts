import type { CommandLogStreamErrorCode } from '@isagi/shared/contracts';

const commandLogStreamErrorSummaries: Readonly<Record<CommandLogStreamErrorCode, string>> = {
  invalid_message: 'Command output stream sent an unreadable message.',
  stream_superseded: 'Command output opened somewhere else.',
  backend_unavailable: "The command output backend isn't available.",
  backend_session_missing: 'The command output backend is gone.',
  backend_attach_failed: "Couldn't attach to command output.",
  log_read_failed: "Couldn't replay command output.",
  pty_state_load_failed: "Couldn't load command output state.",
  read_only_stream: 'Command output is read-only.',
  worktree_not_found: "Can't find that worktree. Did it get removed?",
  command_config_invalid: "Couldn't read this command's config.",
  command_not_found: "That command isn't available anymore.",
  unknown: 'Command output stream gave out.',
};

export const workbenchCopy = {
  emptyCommands: '// no commands yet',
  noCommandsRunning: '// no commands running',
  commandsLoading: '// loading commands',
  commandsConfigError: 'commands config error',
  commandsUnavailable: 'commands unavailable',
  openCommandLogsTitle: (label: string) => `Open ${label} monitor`,
  commandExecutionUnavailableTitle: 'Command execution lands in the next phase',
  commandIdleDetail: 'This command has not run yet.',
  commandRemovedDetail: 'This command is no longer in .isagi/config.yaml.',
  commandRemovedSection: 'removed commands',
  /** Names the drawer section and, muted, the detail header of a CLI-spawned command. */
  commandTemporaryLabel: 'temporary',
  commandManagedDetail:
    'Command config needs a look, but this command still has live runtime state.',
  commandRemovedMarker: 'removed',
  /** The narrow list-row badge. The detail header has room to name the subject too. */
  commandConfigMarker: 'broken',
  commandConfigLabel: 'config broken',
  // Suspension copy, keyed by presentation because the facts genuinely differ.
  // None of these promise "it starts when you come back": after a runtime
  // restart the user *is* back and nothing auto-starts, so "the next activation
  // — run it to resume now" is the phrasing that stays true in both the
  // switch-away case and the restart case, and names both manual recoveries.
  commandSuspendedDetail:
    'Suspended when you left this worktree or Isagi stopped. It resumes on the next activation — run it to resume now, or stop it to clear the resume intent.',
  commandSuspendedRemovedDetail:
    "Suspended when you left this worktree or Isagi stopped, but its config entry is gone, so it can't resume on its own. Stop it to clear the resume intent.",
  commandSuspendedManagedDetail:
    "Suspended when you left this worktree or Isagi stopped, but the command config can't be read right now, so it won't resume until the config is fixed. Stop it to clear the resume intent.",
  commandSuspendedTemporaryConfigErrorDetail:
    "Suspended when you left this worktree or Isagi stopped. It won't resume on its own until .isagi/config.yaml is fixed — run it to resume now, or stop it to clear the resume intent.",
  commandOutputNotRecorded: 'No terminal output was recorded for this run.',
  commandOutputStatusCurrent: 'Command status is still current.',
  commandOutputWillStream: 'This run has PTY output ready for the streaming view.',
  commandLogConnecting: 'Connecting to command output...',
  commandLogReplaying: 'Replaying command output...',
  commandLogStreaming: 'Streaming command output.',
  commandLogFrozen: 'Command output frozen.',
  commandLogClosed: 'Command output stream closed.',
  commandLogDropped: 'Command output stream stopped.',
  commandLogProtocolError: 'Command output stream sent an unreadable message.',
  commandLogReadOnlyRejected: 'Command output is read-only.',
  commandLogUnavailable: 'Command output stream unavailable.',
  commandLogConnectionFailed: 'Command log stream connection failed.',
  commandLogStreamError: (code: CommandLogStreamErrorCode) => commandLogStreamErrorSummaries[code],
  commandLogExit: (exitCode: number | null, signal: string | null) =>
    signal ? `Exited by signal ${signal}.` : `Exited with code ${exitCode ?? 'unknown'}.`,
  commandRunDiagnosticDetailLabel: 'Diagnostic detail',
  commandRunDiagnostic: {
    missing_cwd: 'The configured working directory does not exist.',
    env_invalid: 'The command environment could not be prepared.',
    pty_launch_failed: 'The command could not start a PTY process.',
    port_allocation_failed: 'A port for this command could not be allocated.',
    runtime_stopped: 'The runtime stopped while this command was running.',
    process_control_failed: "Isagi couldn't stop or verify this command's process.",
  },
  // Endpoint chrome. Working chrome the user sees on every running command, so
  // it stays dry and factual — no humour, no toast, no exclamation.
  commandEndpointsLabel: 'endpoints',
  commandEndpointsShow: 'Show endpoints',
  commandEndpointsHide: 'Hide endpoints',
  /** The closed toggle's word: URLs when there are any to open, ports otherwise. */
  commandEndpointsUrlCount: (count: number) => (count === 1 ? '1 url' : `${count} urls`),
  commandEndpointsPortCount: (count: number) => (count === 1 ? '1 port' : `${count} ports`),
  commandEndpointsUnknown: 'ports unknown',
  /** Said of a resolved port that declared no paths — a real port with nothing to open. */
  commandPortNoPaths: 'no paths declared',
  commandUrlOpenTitle: (url: string) => `Open ${url}`,
  commandUrlOpenFailed: 'open failed',
  commandUrlCopied: 'copied',
  commandUrlCopyFailed: 'copy failed',
  commandPortsUnavailable:
    'Port metadata is unavailable for this run. It will resolve on the next launch.',
  commandConfigDiagnosticTitle: 'Command config needs a look.',
  commandConfigDiagnosticBody:
    'Fix .isagi/config.yaml in this worktree, then refresh the command drawer.',
  commandReadFailedTitle: 'Commands are unavailable.',
  refreshCommands: 'Refresh',
} as const;
