import { useAtomValue } from '@effect/atom-react';
import { ChevronLeft, X } from 'lucide-react';
import { useCallback, useEffect } from 'react';

import { SideDrawer } from '../../../components/phone/index.js';
import { phoneShellCopy, workbenchCopy } from '../../../copy/index.js';
import { useCloseWatcher } from '../../../lib/shell/index.js';
import { useRegistry } from '../../../lib/state/registry.js';
import { mutationError } from '../../../lib/state/result.js';
import { formatRuntimeError } from '../../../lib/workspace/runtime-data.js';
import {
  clearSelectedCommand,
  closeDrawer,
  drawerAtom,
  type DrawerState,
} from '../../../lib/workspace/store.js';
import { useWorktreeCommands } from '../useWorktreeCommands.js';
import {
  CommandDetail,
  CommandDiagnosticState,
  CommandList,
  EmptyCommandsState,
} from '../WorkbenchCommands.js';

const selectOpen = (drawer: DrawerState) => drawer.open;

/**
 * The worktree's commands on a phone: a list, and one command's log in its place. It reads the same
 * drawer state as the desktop drawer, so anything that opens a command's log opens it here too;
 * closing or going back forgets the command, so the next visit starts at the list.
 */
export function PhoneCommandsDrawer() {
  const registry = useRegistry();
  const open = useAtomValue(drawerAtom, selectOpen);
  const close = useCallback(() => {
    closeDrawer(registry);
    clearSelectedCommand(registry);
  }, [registry]);
  // The drawer goes with this shell, and an open flag left behind would keep every pane from focus.
  useEffect(() => () => closeDrawer(registry), [registry]);

  return (
    <SideDrawer
      open={open}
      onClose={close}
      side="right"
      ariaLabel={phoneShellCopy.commands}
      widthClassName="w-[min(92vw,480px)]"
    >
      <div className="flex h-13 flex-none items-center justify-between pr-1 pl-4">
        <h2 className="font-display text-[15px] font-semibold text-fg">
          {phoneShellCopy.commands}
        </h2>
        <button
          type="button"
          aria-label={phoneShellCopy.close}
          onClick={close}
          className="grid size-11 place-items-center rounded-sm text-fg-muted active:bg-tint/8"
        >
          <X size={18} />
        </button>
      </div>
      <Commands open={open} />
    </SideDrawer>
  );
}

function Commands({ open }: { readonly open: boolean }) {
  const registry = useRegistry();
  const state = useWorktreeCommands();
  const back = useCallback(() => clearSelectedCommand(registry), [registry]);
  const selected = state.kind === 'ready' ? state.explicitSelected : null;
  // Android's back leaves the log for the list before it closes the drawer.
  useCloseWatcher({ open: open && selected !== null, onClose: back });

  if (state.kind === 'no_worktree') {
    return <EmptyCommandsState label={workbenchCopy.emptyCommands} />;
  }
  if (state.kind !== 'ready') {
    return (
      <CommandDiagnosticState
        title={state.title}
        body={state.body}
        diagnostic={state.kind === 'config_error_empty' ? state.diagnostic : undefined}
        onRefresh={state.onRefresh}
      />
    );
  }
  if (selected) {
    return (
      <div key={selected.name} className="flex min-h-0 flex-1 flex-col">
        <CommandDetail
          touch
          command={selected}
          worktreeId={state.worktreeId}
          configBroken={state.configError !== null}
          onRefreshCatalog={state.onRefreshCatalog}
          leading={
            <button
              type="button"
              aria-label={phoneShellCopy.back}
              onClick={back}
              className="grid size-11 flex-none place-items-center rounded-sm text-fg-muted active:bg-tint/8"
            >
              <ChevronLeft size={18} />
            </button>
          }
        />
      </div>
    );
  }
  const error = mutationError(state.runCommand.result) ?? mutationError(state.stopCommand.result);
  return (
    <>
      {error === null ? null : (
        <p
          role="status"
          className="mx-3 mb-2 rounded-md border border-error/20 bg-error/8 px-2.5 py-2 text-[12.5px] text-error"
        >
          {formatRuntimeError(error)}
        </p>
      )}
      <CommandList
        touch
        configError={state.configError}
        sections={state.sections}
        selected={null}
        onSelect={state.onSelect}
        loading={state.loading}
        runCommand={state.runCommand}
        stopCommand={state.stopCommand}
        className="min-h-0 flex-1"
      />
    </>
  );
}
