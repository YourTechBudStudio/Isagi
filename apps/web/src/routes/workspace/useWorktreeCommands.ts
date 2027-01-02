import { useAtom, useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useCallback, useMemo } from 'react';

import { workbenchCopy } from '../../copy/index.js';
import { disabledQuery } from '../../lib/state/policy.js';
import { useRegistry } from '../../lib/state/registry.js';
import { queryError } from '../../lib/state/result.js';
import {
  presentedCommands,
  type CommandPresentation,
  type PresentedCommand,
} from '../../lib/workspace/command-attention.js';
import { useActiveWorktree } from '../../lib/workspace/hooks.js';
import {
  commandActionAtoms,
  worktreeCommandsAtom,
  type CommandActionResult,
} from '../../lib/workspace/queries.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import {
  drawerAtom,
  selectCommand as selectDrawerCommand,
  type DrawerState,
} from '../../lib/workspace/store.js';

export type CommandListItem = PresentedCommand;

export interface CommandConfigError {
  readonly path: string;
  readonly message: string;
}

export interface CommandListSection {
  readonly title?: string | undefined;
  readonly commands: readonly CommandListItem[];
}

/** One command action's state and its trigger, as a component holds it. */
export interface CommandAction {
  readonly result: CommandActionResult;
  readonly start: (commandName: string) => void;
}

export type WorktreeCommandsState =
  | { readonly kind: 'no_worktree' }
  | {
      readonly kind: 'read_failed';
      readonly title: string;
      readonly body: string;
      readonly onRefresh: () => void;
    }
  | {
      readonly kind: 'config_error_empty';
      readonly title: string;
      readonly body: string;
      readonly diagnostic: string;
      readonly onRefresh: () => void;
    }
  | {
      readonly kind: 'ready';
      readonly worktreeId: number;
      readonly sections: readonly CommandListSection[];
      readonly listed: readonly CommandListItem[];
      /** The explicitly selected item when it is present in `listed`, else `null`. */
      readonly explicitSelected: CommandListItem | null;
      readonly loading: boolean;
      /** Why the config is unreadable, whatever is still listed. */
      readonly configError: CommandConfigError | null;
      readonly onRefreshCatalog?: (() => void) | undefined;
      readonly onSelect: (commandName: string) => void;
      readonly runCommand: CommandAction;
      readonly stopCommand: CommandAction;
      readonly deleteCommand: CommandAction;
    };

/**
 * Run / stop / restart / delete for one worktree, owned by the calling component instance: each caller
 * builds its own fn atoms, so the list and the detail never share a pending or error state.
 */
export function useCommandActions(worktreeId: number | null) {
  const atoms = useMemo(() => commandActionAtoms(worktreeId), [worktreeId]);
  const [run, startRun] = useAtom(atoms.run);
  const [stop, startStop] = useAtom(atoms.stop);
  const [restart, startRestart] = useAtom(atoms.restart);
  const [deletion, startDelete] = useAtom(atoms.delete);
  return {
    run: { result: run, start: startRun } satisfies CommandAction,
    stop: { result: stop, start: startStop } satisfies CommandAction,
    restart: { result: restart, start: startRestart } satisfies CommandAction,
    delete: { result: deletion, start: startDelete } satisfies CommandAction,
  };
}

const selectSelectedCommandId = (drawer: DrawerState) => drawer.selectedCommandId;

/**
 * Shared state for the active worktree's commands, container-free so desktop's two-column
 * drawer and the phone's list-then-detail sheet read the same catalog, errors, and actions.
 * Returns the explicit selection separately; falling back to the first item is desktop's choice.
 */
export function useWorktreeCommands(): WorktreeCommandsState {
  const worktree = useActiveWorktree();
  const registry = useRegistry();
  const selectedId = useAtomValue(drawerAtom, selectSelectedCommandId);
  const onSelect = useCallback(
    (commandName: string) => selectDrawerCommand(registry, commandName),
    [registry],
  );
  const commandsAtom = worktree ? worktreeCommandsAtom(worktree.id) : disabledQuery;
  const commands = useAtomValue(commandsAtom);
  const refetchCommands = useCallback(() => {
    registry.refresh(commandsAtom);
  }, [commandsAtom, registry]);
  const {
    run: runCommand,
    stop: stopCommand,
    delete: deleteCommand,
  } = useCommandActions(worktree?.id ?? null);
  const commandRead = Option.getOrUndefined(AsyncResult.value(commands));

  if (!worktree) {
    return { kind: 'no_worktree' };
  }

  if (commands._tag === 'Failure') {
    return {
      kind: 'read_failed',
      title: workbenchCopy.commandReadFailedTitle,
      body: formatRuntimeError(queryError(commands)),
      onRefresh: refetchCommands,
    };
  }

  const configError = commandRead?.status === 'config_error' ? commandRead.diagnostic : null;
  const listed = presentedCommands(commandRead);

  // Nothing to list, so the diagnostic *is* the content. Without this branch a broken config with
  // no live commands would render an empty list, which says nothing about why they are gone.
  if (configError && listed.length === 0) {
    return {
      kind: 'config_error_empty',
      title: workbenchCopy.commandConfigDiagnosticTitle,
      body: workbenchCopy.commandConfigDiagnosticBody,
      diagnostic: `${configError.path}\n${configError.message}`,
      onRefresh: refetchCommands,
    };
  }

  const withPresentation = (presentation: CommandPresentation) =>
    listed.filter((command) => command.presentation === presentation);

  return {
    kind: 'ready',
    worktreeId: worktree.id,
    sections: [
      { commands: withPresentation('configured') },
      { commands: withPresentation('managed') },
      { title: workbenchCopy.commandTemporaryLabel, commands: withPresentation('temporary') },
      { title: workbenchCopy.commandRemovedSection, commands: withPresentation('removed') },
    ],
    listed,
    explicitSelected:
      selectedId === null ? null : (listed.find((command) => command.name === selectedId) ?? null),
    loading: commands._tag === 'Initial',
    configError,
    onRefreshCatalog: configError ? refetchCommands : undefined,
    onSelect,
    runCommand,
    stopCommand,
    deleteCommand,
  };
}
