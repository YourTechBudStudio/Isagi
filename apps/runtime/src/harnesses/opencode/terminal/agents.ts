/**
 * The agent check (A D-16, program design §4.3): before a fresh TUI launch with an agent, `opencode debug agents`
 * lists the agents OpenCode sees in the session's directory, and an unknown, subagent or hidden one is refused. It is
 * the only process the terminal driver spawns. A check that cannot run does not refuse the launch (W-6).
 */
import { Effect } from 'effect';

import { runUserShellCommand, userShellBaseEnv } from '../../../platform/process/index.js';
import { openCodeCliConfigContent } from '../launch.js';

export interface OpenCodeAgentEntry {
  readonly id: string;
  readonly mode: string;
  readonly hidden: boolean;
}

export type OpenCodeAgentCheck =
  | { readonly _tag: 'Usable' }
  | { readonly _tag: 'Refused'; readonly reason: 'unknown' | 'subagent' | 'hidden' }
  | { readonly _tag: 'Unchecked'; readonly diagnostic: string };

/** Measured 0.44–0.76 s; the bound stays well inside the 30 s spawn budget. */
export const openCodeAgentCheckTimeoutMs = 10_000;
/** A minimal configuration prints about 14 KB; agent system prompts are part of the output. */
export const openCodeAgentCheckOutputBytes = 4 * 1024 * 1024;

/**
 * The agent array in `debug agents` output, tolerating login-shell output before and after it (including a bare `[`
 * line): for each line that is `[` (first to last) and each later line that is `]` (last to first), the first span
 * that parses as an array wins. Null when none does.
 */
export function parseOpenCodeAgents(stdout: string): readonly OpenCodeAgentEntry[] | null {
  const lines = stdout.split(/\r?\n/);
  for (let open = 0; open < lines.length; open += 1) {
    if (lines[open]?.trim() !== '[') continue;
    for (let close = lines.length - 1; close > open; close -= 1) {
      if (lines[close]?.trim() !== ']') continue;
      const parsed = parseJson(lines.slice(open, close + 1).join('\n'));
      if (Array.isArray(parsed)) return parsed.flatMap(agentEntry);
    }
  }
  return null;
}

function agentEntry(value: unknown): OpenCodeAgentEntry[] {
  if (typeof value !== 'object' || value === null) return [];
  const entry = value as {
    readonly id?: unknown;
    readonly mode?: unknown;
    readonly hidden?: unknown;
  };
  if (typeof entry.id !== 'string') return [];
  return [
    {
      id: entry.id,
      mode: typeof entry.mode === 'string' ? entry.mode : '',
      hidden: entry.hidden === true,
    },
  ];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** `primary` and `all` agents are usable; a subagent as `default_agent` would silently fall back to `build`. */
export function decideOpenCodeAgent(
  agents: readonly OpenCodeAgentEntry[],
  agent: string,
): OpenCodeAgentCheck {
  const entry = agents.find((candidate) => candidate.id === agent);
  if (entry === undefined) return { _tag: 'Refused', reason: 'unknown' };
  if (entry.mode === 'subagent') return { _tag: 'Refused', reason: 'subagent' };
  if (entry.hidden) return { _tag: 'Refused', reason: 'hidden' };
  return { _tag: 'Usable' };
}

/**
 * Runs `opencode debug agents --standalone` through the user's login shell in `cwd`, so project agents are found.
 * The inherited `OPENCODE_CONFIG_CONTENT` is removed so the list is the user's and the project's own.
 */
export const checkOpenCodeAgent = Effect.fn('harnesses.checkOpenCodeAgent')(function* (input: {
  readonly agent: string;
  readonly cwd: string;
}) {
  const { OPENCODE_CONFIG_CONTENT: _inherited, ...base } = userShellBaseEnv();
  const result = yield* runUserShellCommand(
    {
      command: 'opencode',
      args: ['debug', 'agents', '--standalone'],
      cwd: input.cwd,
      timeoutMs: openCodeAgentCheckTimeoutMs,
      maxOutputBytes: openCodeAgentCheckOutputBytes,
    },
    { ...base, OPENCODE_CLI_CONFIG_CONTENT: openCodeCliConfigContent },
  );
  const failure = result.spawnError
    ? `could not start: ${result.spawnError}`
    : result.timedOut
      ? `timed out after ${openCodeAgentCheckTimeoutMs} ms`
      : result.outputTruncated
        ? `output exceeded ${openCodeAgentCheckOutputBytes} bytes`
        : result.exitCode !== 0
          ? `exited with ${result.exitCode ?? result.signal ?? 'no status'}`
          : null;
  if (failure !== null) {
    // Only the failure and the size of stderr: OpenCode's stderr can echo the user's config (provider keys) or shell
    // startup output, so its content never reaches the log.
    const stderrLength = result.stderr.trim().length;
    return {
      _tag: 'Unchecked',
      diagnostic: stderrLength > 0 ? `${failure} (stderr: ${stderrLength} characters)` : failure,
    } satisfies OpenCodeAgentCheck;
  }
  const agents = parseOpenCodeAgents(result.stdout);
  if (agents === null) {
    return { _tag: 'Unchecked', diagnostic: 'unparsable agent list' } satisfies OpenCodeAgentCheck;
  }
  return decideOpenCodeAgent(agents, input.agent);
});
