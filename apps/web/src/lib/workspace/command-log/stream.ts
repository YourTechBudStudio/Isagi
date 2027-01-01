import { Schema } from 'effect';
import type { AtomRegistry } from 'effect/reactivity';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  commandLogStreamOutputMessageSchema,
  type CommandLogMetadataLatestRun,
  type CommandLogStreamOutputMessage,
  type CommandStatus,
} from '@isagi/shared/contracts';

import { workbenchCopy } from '../../../copy/index.js';
import { connectionLostAtom } from '../../state/connection.js';
import { keys } from '../../state/keys.js';
import { useRegistry } from '../../state/registry.js';
import { invalidateKeys, provideApp } from '../../state/runtime.js';
import {
  type PtyStreamConnectionState,
  type PtyStreamTransport,
  type PtyStreamTransportController,
  usePtyStream,
} from '../pty-stream/index.js';
import { formatRuntimeError, resolveCommandLogStreamWebSocketUrl } from '../runtime-data.js';

export type CommandLogStreamState = {
  readonly connection: PtyStreamConnectionState;
  readonly status: CommandStatus | null;
  readonly latestRun: CommandLogMetadataLatestRun | null;
  readonly live: boolean;
  readonly exit: { readonly exitCode: number | null; readonly signal: string | null } | null;
};

export function useCommandLogStream({
  worktreeId,
  commandName,
  latestRunId,
}: {
  readonly worktreeId: number;
  readonly commandName: string;
  readonly latestRunId: number;
}): {
  readonly transport: PtyStreamTransport;
  readonly streamKey: string;
  readonly state: CommandLogStreamState;
  readonly rendererWarning: string | null;
  readonly setRendererWarning: (message: string | null) => void;
} {
  const registry = useRegistry();
  // A lost connection reopens the log as a new stream, which replays it into a fresh terminal.
  const [reopened, setReopened] = useState(0);
  const streamKey = `${worktreeId}:${commandName}:${latestRunId}:${reopened}`;
  const [status, setStatus] = useState<CommandStatus | null>(null);
  const [latestRun, setLatestRun] = useState<CommandLogMetadataLatestRun | null>(null);
  const [live, setLive] = useState(false);
  const [exit, setExit] = useState<CommandLogStreamState['exit']>(null);
  const [rendererWarning, setRendererWarning] = useState<string | null>(null);

  useEffect(() => {
    setStatus(null);
    setLatestRun(null);
    setLive(false);
    setExit(null);
    setRendererWarning(null);
  }, [streamKey]);

  const ended = useRef(false);
  ended.current = exit !== null;
  useEffect(() => {
    const openedAt = Date.now();
    return registry.get(connectionLostAtom).subscribe(({ openedBefore }) => {
      // A finished run's log is complete; there is nothing to recover.
      if (openedAt < openedBefore && !ended.current) setReopened((count) => count + 1);
    });
  }, [registry, streamKey]);

  // The stream runs this effect itself, so it gets the app's services bound in.
  const resolveUrl = useCallback(
    () => provideApp(registry, resolveCommandLogStreamWebSocketUrl(worktreeId, commandName)),
    [commandName, registry, worktreeId],
  );

  const handleDomainMessage = useCallback(
    (message: CommandLogStreamOutputMessage, _transport: PtyStreamTransportController) => {
      if (message.type !== 'command_log_state') {
        return;
      }
      setStatus(message.status);
      setLatestRun(message.latestRun);
      setLive(message.live);
    },
    [],
  );

  const handleExit = useCallback(
    (
      nextExit: { readonly exitCode: number | null; readonly signal: string | null },
      _transport: PtyStreamTransportController,
    ) => {
      setExit(nextExit);
      setLive(false);
      invalidateCommandReadModel(registry, worktreeId, commandName);
    },
    [commandName, registry, worktreeId],
  );

  const handleResolveError = useCallback(
    (error: unknown) => ({ message: formatRuntimeError(error) }),
    [],
  );

  const handleSocketError = useCallback(
    () => ({ message: workbenchCopy.commandLogConnectionFailed }),
    [],
  );

  const { transport, connection } = usePtyStream({
    enabled: true,
    resetKey: streamKey,
    connectKey: streamKey,
    initialInteractive: false,
    resolveUrl,
    decodeMessage: decodeCommandLogStreamMessage,
    onDomainMessage: handleDomainMessage,
    onExit: handleExit,
    onResolveError: handleResolveError,
    onSocketError: handleSocketError,
  });

  return {
    transport,
    streamKey,
    state: { connection, status, latestRun, live, exit },
    rendererWarning,
    setRendererWarning,
  };
}

export function decodeCommandLogStreamMessage(data: unknown): CommandLogStreamOutputMessage | null {
  try {
    return Schema.decodeUnknownSync(commandLogStreamOutputMessageSchema)(JSON.parse(String(data)));
  } catch {
    return null;
  }
}

/**
 * A command's run ended: its catalog status and its log metadata are both stale. The two keys are
 * exact, so other commands' log metadata is untouched.
 */
export function invalidateCommandReadModel(
  registry: AtomRegistry.AtomRegistry,
  worktreeId: number,
  commandName: string,
): void {
  invalidateKeys(registry, [keys.commands(worktreeId), keys.commandLog(worktreeId, commandName)]);
}
