import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { AlertTriangle, Play, RefreshCw, RotateCcw, Square, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';

import type { CommandRunStatus } from '@isagi/shared/contracts';

import { AttentionDot } from '../../components/AttentionDot.js';
import { workbenchCopy } from '../../copy/index.js';
import { mutationError, queryError } from '../../lib/state/result.js';
import {
  commandAffordances,
  commandAttentionState,
  commandDetailNotice,
  type CommandDetailNotice as CommandDetailNoticeValue,
  type CommandNoticeTone,
} from '../../lib/workspace/command-attention.js';
import { commandLogDisplayState } from '../../lib/workspace/command-log/display.js';
import { useCommandLogStream } from '../../lib/workspace/command-log/stream.js';
import { commandEndpointsPresentation } from '../../lib/workspace/command-ports.js';
import { commandLogMetadataAtom } from '../../lib/workspace/queries.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { CommandEndpoints, CommandEndpointsList } from './CommandEndpoints.js';
import {
  useCommandActions,
  useWorktreeCommands,
  type CommandAction,
  type CommandConfigError,
  type CommandListItem,
  type CommandListSection,
} from './useWorktreeCommands.js';
import { XtermSurface } from './XtermSurface.js';

/**
 * The desktop commands master-detail shown inside the workbench drawer. Commands are
 * processes you *watch* (logs, ports, run/stop); interactive shells live on the
 * canvas as terminal surfaces, not here.
 */
export function CommandsView() {
  const state = useWorktreeCommands();

  if (state.kind === 'no_worktree') {
    return <EmptyCommandsState label={workbenchCopy.emptyCommands} />;
  }

  if (state.kind === 'read_failed') {
    return (
      <CommandDiagnosticState title={state.title} body={state.body} onRefresh={state.onRefresh} />
    );
  }

  if (state.kind === 'config_error_empty') {
    return (
      <CommandDiagnosticState
        title={state.title}
        body={state.body}
        diagnostic={state.diagnostic}
        onRefresh={state.onRefresh}
      />
    );
  }

  const selected = state.explicitSelected ?? state.listed[0] ?? null;

  return (
    <>
      <CommandList
        // Shown whatever is selected: the palette and the strip open this drawer
        // to explain the error without choosing a command.
        configError={state.configError}
        sections={state.sections}
        selected={selected}
        onSelect={state.onSelect}
        loading={state.loading}
        runCommand={state.runCommand}
        stopCommand={state.stopCommand}
        deleteCommand={state.deleteCommand}
        className="w-52 flex-none border-r border-line/12"
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {selected ? (
          <CommandDetail
            command={selected}
            worktreeId={state.worktreeId}
            configBroken={state.configError !== null}
            onRefreshCatalog={state.onRefreshCatalog}
          />
        ) : null}
      </div>
    </>
  );
}

export function CommandList({
  configError,
  sections,
  selected,
  onSelect,
  loading = false,
  runCommand,
  stopCommand,
  deleteCommand,
  className = '',
  touch = false,
}: {
  readonly configError: CommandConfigError | null;
  readonly sections: readonly CommandListSection[];
  readonly selected: CommandListItem | null;
  readonly onSelect: (commandName: string) => void;
  readonly loading?: boolean | undefined;
  readonly runCommand: CommandAction;
  readonly stopCommand: CommandAction;
  /** Offers a hover-revealed delete on rows that allow it; omitted where there is no hover. */
  readonly deleteCommand?: CommandAction | undefined;
  readonly className?: string | undefined;
  /** Thumb-sized rows that spell out their status and run without opening the command. */
  readonly touch?: boolean | undefined;
}) {
  const hasCommands = sections.some((section) => section.commands.length > 0);
  const deleteError = deleteCommand ? mutationError(deleteCommand.result) : null;

  return (
    <div className={`flex flex-col overflow-auto p-2 ${className}`}>
      {configError && (
        <div className="mb-1 border-b border-line/12 px-2 pt-1 pb-2.5">
          <p className="text-[12px] leading-snug text-fg-muted">
            {workbenchCopy.commandConfigDiagnosticTitle}
          </p>
          <p className="mt-1 font-mono text-[10.5px] leading-relaxed wrap-break-word text-fg-subtle">
            {configError.path} — {configError.message}
          </p>
        </div>
      )}
      {deleteError !== null && (
        <p
          role="status"
          className="mb-1 rounded-md border border-error/20 bg-error/8 px-2 py-1.5 text-[12px] text-error"
        >
          {formatRuntimeError(deleteError)}
        </p>
      )}
      {loading ? (
        <p className="px-2 pt-1 font-mono text-[11px] text-fg-subtle opacity-55">
          {workbenchCopy.commandsLoading}
        </p>
      ) : !hasCommands ? (
        <p className="px-2 pt-1 font-mono text-[11px] text-fg-subtle opacity-55">
          {workbenchCopy.emptyCommands}
        </p>
      ) : (
        sections.map((section, sectionIndex) =>
          section.commands.length > 0 ? (
            <div key={section.title ?? `commands-${sectionIndex}`} className="mb-1 last:mb-0">
              {section.title && (
                <p className="px-2 pb-1 pt-2 font-mono text-[10px] tracking-widest text-fg-subtle uppercase opacity-70">
                  {section.title}
                </p>
              )}
              {section.commands.map((command) => (
                <CommandListRow
                  touch={touch}
                  key={`${command.presentation}:${command.name}`}
                  command={command}
                  selected={command.name === selected?.name}
                  onSelect={onSelect}
                  runCommand={runCommand}
                  stopCommand={stopCommand}
                  // The runtime refuses deletes while the config is unreadable: the name may
                  // belong to a configured command it cannot see.
                  deleteCommand={configError ? undefined : deleteCommand}
                />
              ))}
            </div>
          ) : null,
        )
      )}
    </div>
  );
}

function CommandListRow({
  touch,
  command,
  selected,
  onSelect,
  runCommand,
  stopCommand,
  deleteCommand,
}: {
  readonly touch: boolean;
  readonly command: CommandListItem;
  readonly selected: boolean;
  readonly onSelect: (commandName: string) => void;
  readonly runCommand: CommandAction;
  readonly stopCommand: CommandAction;
  readonly deleteCommand: CommandAction | undefined;
}) {
  const { canRun, canStop, canDelete } = commandAffordances(command.status, command.presentation);
  // The row has space for one affordance, so it carries the likelier intent and
  // the detail header carries the full set. Run wins wherever it is offered: a
  // suspended command is far more often resumed than abandoned, and Stop is
  // never more than one click further on. A running command has no Run, so the
  // row still shows Stop exactly as it always did.
  const rowAction = canRun ? 'run' : canStop ? 'stop' : null;
  const runAction = () => {
    // Where the list and the log take turns, running a command is not a reason to leave the list.
    if (!touch) onSelect(command.name);
    if (rowAction === 'stop') {
      stopCommand.start(command.name);
      return;
    }
    runCommand.start(command.name);
  };

  const deletable = canDelete && deleteCommand !== undefined;
  const actionSize = touch ? 13 : 9;
  const action = rowAction ? (
    <button
      type="button"
      onClick={runAction}
      disabled={runCommand.result.waiting || stopCommand.result.waiting}
      title={`${rowAction === 'stop' ? 'Stop' : 'Run'} ${command.name}`}
      aria-label={`${rowAction === 'stop' ? 'Stop' : 'Run'} ${command.name}`}
      className={`grid flex-none place-items-center text-fg-subtle transition-colors hover:text-fg disabled:cursor-not-allowed disabled:opacity-45 ${
        touch
          ? 'size-11 rounded-sm active:bg-tint/8'
          : 'size-5 rounded-md border border-line/20 hover:border-blue/45'
      }`}
    >
      {rowAction === 'stop' ? <Square size={actionSize} /> : <Play size={actionSize} />}
    </button>
  ) : (
    <span className={`flex-none ${touch ? 'size-11' : 'size-5'}`} />
  );

  return (
    <div
      className={`group/command relative flex w-full items-center gap-2 rounded-lg transition-colors ${
        touch ? 'min-h-13 pl-2' : 'px-2 py-2'
      } ${selected ? 'bg-tint/8' : 'hover:bg-tint/4'}`}
    >
      {touch ? null : action}
      <button
        type="button"
        onClick={() => onSelect(command.name)}
        aria-current={selected ? 'true' : undefined}
        className={`flex min-w-0 flex-1 items-center gap-2.5 text-left ${touch ? 'min-h-11' : ''} ${
          deletable
            ? 'group-focus-within/command:[mask-image:linear-gradient(to_right,black_calc(100%-34px),transparent_calc(100%-14px))] group-hover/command:[mask-image:linear-gradient(to_right,black_calc(100%-34px),transparent_calc(100%-14px))]'
            : ''
        }`}
      >
        <AttentionDot state={commandAttentionState(command.status)} />
        <span className={`truncate font-mono text-fg ${touch ? 'text-[13.5px]' : 'text-[12px]'}`}>
          {command.name}
        </span>
        {(command.presentation === 'removed' || command.presentation === 'managed') && (
          <span className="rounded-md border border-amber/24 bg-amber/10 px-1.5 py-px font-mono text-[9.5px] text-amber">
            {command.presentation === 'removed'
              ? workbenchCopy.commandRemovedMarker
              : workbenchCopy.commandConfigMarker}
          </span>
        )}
        {touch && (
          <span
            className={`ml-auto flex-none font-mono text-[11px] ${
              commandAttentionState(command.status) === 'error' ? 'text-error' : 'text-fg-subtle'
            }`}
          >
            {command.status}
          </span>
        )}
      </button>
      {touch ? action : null}
      {/* The rail's surface-row delete, same reveal: the name fades out beneath it. */}
      {deletable && (
        <span className="pointer-events-none absolute inset-y-0 right-1.5 flex items-center opacity-0 transition-opacity duration-micro ease-expo group-focus-within/command:pointer-events-auto group-focus-within/command:opacity-100 group-hover/command:pointer-events-auto group-hover/command:opacity-100">
          <button
            type="button"
            onClick={() => deleteCommand.start(command.name)}
            disabled={deleteCommand.result.waiting}
            title={`Delete ${command.name}`}
            aria-label={`Delete ${command.name}`}
            className="grid size-5 place-items-center rounded-md border border-transparent text-fg-subtle/80 transition duration-micro ease-expo focus-visible:border-error/40 focus-visible:bg-error/12 focus-visible:text-error focus-visible:outline-none enabled:hover:border-error/30 enabled:hover:bg-error/12 enabled:hover:text-error disabled:cursor-default disabled:opacity-40"
          >
            <Trash2 size={12} />
          </button>
        </span>
      )}
    </div>
  );
}

export function CommandDetail({
  command,
  worktreeId,
  configBroken,
  onRefreshCatalog,
  leading,
  touch = false,
}: {
  readonly command: CommandListItem;
  readonly worktreeId: number;
  readonly configBroken: boolean;
  /** Offered only while the config is unreadable: the fix happens on disk and needs a re-read. */
  readonly onRefreshCatalog?: (() => void) | undefined;
  /** Optional leading control (e.g. a back button in a stacked phone sheet). */
  readonly leading?: ReactNode | undefined;
  /** Thumb-sized header controls, with the endpoints listed under the header. */
  readonly touch?: boolean | undefined;
}) {
  const logMetadata = useAtomValue(commandLogMetadataAtom([worktreeId, command.name]));
  const {
    restart: restartCommand,
    run: runCommand,
    stop: stopCommand,
  } = useCommandActions(worktreeId);
  const actionError =
    mutationError(restartCommand.result) ??
    mutationError(runCommand.result) ??
    mutationError(stopCommand.result);
  const latestRun = Option.getOrUndefined(AsyncResult.value(logMetadata))?.latestRun;
  // The separator only earns its place when there is a toggle to separate. A
  // command that declared no ports keeps exactly the header it has today.
  const endpointsPresent = commandEndpointsPresentation(command.ports) !== null;
  const { canRun, canStop, canRestart } = commandAffordances(command.status, command.presentation);
  const notice = commandDetailNotice({
    status: command.status,
    presentation: command.presentation,
    runDiagnostic: latestRun?.diagnostic ?? null,
    configBroken,
  });
  const iconSize = touch ? 15 : 12;
  const controlClass = `grid place-items-center text-fg-subtle transition-colors hover:bg-tint/6 hover:text-fg disabled:cursor-not-allowed disabled:opacity-45 ${
    touch ? 'size-11 rounded-sm' : 'size-6 rounded-md'
  }`;

  return (
    <>
      <div
        className={`flex flex-none items-center gap-2.5 border-b border-line/12 ${
          touch ? 'min-h-13 pr-1' : 'h-11 px-3.5'
        }`}
      >
        {leading}
        <AttentionDot state={commandAttentionState(command.status)} />
        <span
          className={`font-mono text-fg ${touch ? 'min-w-0 truncate text-[13.5px]' : 'text-[12px]'}`}
        >
          {command.name}
        </span>
        <span className="font-mono text-[10.5px] text-fg-subtle">{command.status}</span>
        {command.presentation === 'temporary' && (
          <span className="font-mono text-[10.5px] text-fg-subtle opacity-70">
            {workbenchCopy.commandTemporaryLabel}
          </span>
        )}
        {(command.presentation === 'removed' || command.presentation === 'managed') && (
          <span className="rounded-md border border-amber/24 bg-amber/10 px-1.5 py-px font-mono text-[10px] text-amber">
            {command.presentation === 'removed'
              ? workbenchCopy.commandRemovedMarker
              : workbenchCopy.commandConfigLabel}
          </span>
        )}
        <span className={`ml-auto flex items-center ${touch ? 'flex-none' : 'gap-1.5'}`}>
          {/* Endpoints sit in the header's action cluster but are separated from
              it by a rule. Restart and Stop act on the process; this reveals
              information, and an undifferentiated row of grey squares would make
              the first thing a user tries with it an action on their server. */}
          {touch ? null : (
            <CommandEndpoints
              worktreeId={worktreeId}
              commandName={command.name}
              ports={command.ports}
            />
          )}
          {endpointsPresent && !touch && <span className="h-4 w-px flex-none bg-line/26" />}
          {onRefreshCatalog && (
            <button
              type="button"
              onClick={onRefreshCatalog}
              title={workbenchCopy.refreshCommands}
              aria-label={workbenchCopy.refreshCommands}
              className={controlClass}
            >
              <RefreshCw size={iconSize} />
            </button>
          )}
          {canRestart && (
            <button
              type="button"
              onClick={() => restartCommand.start(command.name)}
              disabled={restartCommand.result.waiting}
              title={`Restart ${command.name}`}
              className={controlClass}
            >
              <RotateCcw size={iconSize} />
            </button>
          )}
          {/* Two buttons, not one. Until `suspended` existed these were mutually
              exclusive — a command was either startable or stoppable — and one
              button that flipped its icon was enough. A suspended command is
              both: Run resumes it now, Stop clears the resume intent. Collapsing
              them would silently drop whichever one lost. */}
          {canRun && (
            <button
              type="button"
              onClick={() => runCommand.start(command.name)}
              disabled={runCommand.result.waiting || stopCommand.result.waiting}
              title={`Run ${command.name}`}
              aria-label={`Run ${command.name}`}
              className={controlClass}
            >
              <Play size={iconSize} />
            </button>
          )}
          {canStop && (
            <button
              type="button"
              onClick={() => stopCommand.start(command.name)}
              disabled={runCommand.result.waiting || stopCommand.result.waiting}
              title={`Stop ${command.name}`}
              aria-label={`Stop ${command.name}`}
              className={controlClass}
            >
              <Square size={iconSize} />
            </button>
          )}
        </span>
      </div>
      {touch && <CommandEndpointsList worktreeId={worktreeId} ports={command.ports} />}
      <div className={`flex min-h-0 flex-1 flex-col ${touch ? 'p-3' : 'px-4 py-3'}`}>
        {notice && <CommandDetailNotice notice={notice} />}
        {actionError !== null && (
          <p className="mb-3 rounded-md border border-error/20 bg-error/8 px-2.5 py-2 text-[12px] text-error">
            {formatRuntimeError(actionError)}
          </p>
        )}
        {logMetadata._tag === 'Failure' ? (
          <p className="font-mono text-[11.5px] text-error">
            {formatRuntimeError(queryError(logMetadata))}
          </p>
        ) : logMetadata._tag === 'Initial' ? (
          <p className="font-mono text-[11.5px] text-fg-subtle opacity-70">
            {workbenchCopy.commandsLoading}
          </p>
        ) : latestRun?.hasPtyProcess ? (
          <CommandLogTerminal
            worktreeId={worktreeId}
            commandName={command.name}
            latestRunId={latestRun.id}
            touch={touch}
          />
        ) : latestRun ? (
          <CommandRunMetadataState
            status={latestRun.status}
            hasPtyProcess={latestRun.hasPtyProcess}
          />
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <p className="font-mono text-[11.5px] text-fg-subtle opacity-70">
              {workbenchCopy.commandIdleDetail}
            </p>
          </div>
        )}
      </div>
    </>
  );
}

function CommandLogTerminal({
  worktreeId,
  commandName,
  latestRunId,
  touch,
}: {
  readonly worktreeId: number;
  readonly commandName: string;
  readonly latestRunId: number;
  readonly touch: boolean;
}) {
  const { transport, streamKey, state, rendererWarning, setRendererWarning } = useCommandLogStream({
    worktreeId,
    commandName,
    latestRunId,
  });
  const display = commandLogDisplayState({ state, rendererWarning });
  const notice = display.notice ?? (display.kind === 'errored' ? { summary: display.label } : null);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-md border border-line/14">
        <XtermSurface
          key={streamKey}
          transport={transport}
          initiallyInteractive={false}
          touchScroll={touch}
          className="isagi-xterm isagi-xterm-edge h-full min-h-0"
          onRendererWarning={setRendererWarning}
        />
        {notice ? (
          <div className="pointer-events-none absolute top-2 right-2 left-2 z-10 max-w-2xl rounded-md border border-line/18 bg-canvas/88 px-2.5 py-2 font-mono text-[10.5px] leading-relaxed text-fg-muted shadow-soft backdrop-blur-sm">
            <span>{notice.summary}</span>
            {notice.detail ? (
              <span className="ml-2 opacity-65">
                {workbenchCopy.commandRunDiagnosticDetailLabel}: {notice.detail}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The one notice a command's detail pane shows. Which notice that is — and that
 * there is never a second one stacked under it — is decided by
 * `commandDetailNotice`; this component only paints it.
 */
function CommandDetailNotice({ notice }: { readonly notice: CommandDetailNoticeValue }) {
  return (
    <div className={`mb-3 rounded-md border px-2.5 py-2 ${noticeTone(notice.tone)}`}>
      <p className="text-[12px] leading-relaxed text-fg-muted">{notice.text}</p>
      {notice.detail && (
        <p className="mt-1.5 font-mono text-[10.5px] leading-relaxed text-fg-subtle opacity-75">
          {workbenchCopy.commandRunDiagnosticDetailLabel}: {notice.detail}
        </p>
      )}
    </div>
  );
}

function noticeTone(tone: CommandNoticeTone): string {
  switch (tone) {
    case 'waiting':
      return 'border-waiting/18 bg-waiting/8';
    case 'warning':
      return 'border-amber/18 bg-amber/8';
    case 'neutral':
      return 'border-line/16 bg-tint/4';
  }
}

/**
 * The run's own summary, for a run with no PTY output to show. Run diagnostics
 * are deliberately absent here: they are voiced once, by the notice band above,
 * for both PTY-linked and metadata-only runs. Saying it twice on the same screen
 * was the duplication the single-band rule exists to prevent.
 */
function CommandRunMetadataState({
  status,
  hasPtyProcess,
}: {
  readonly status: CommandRunStatus;
  readonly hasPtyProcess: boolean;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-center gap-3 rounded-md border border-line/14 bg-scrim/12 px-3.5 py-3">
      <div className="flex items-center gap-2">
        <AttentionDot state={commandAttentionState(status)} />
        <p className="font-mono text-[11.5px] text-fg-muted">
          {hasPtyProcess
            ? workbenchCopy.commandOutputWillStream
            : workbenchCopy.commandOutputNotRecorded}
        </p>
      </div>
      <p className="font-mono text-[10.5px] text-fg-subtle opacity-65">
        {workbenchCopy.commandOutputStatusCurrent}
      </p>
    </div>
  );
}

export function EmptyCommandsState({ label }: { readonly label: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-start p-4">
      <p className="font-mono text-[11px] text-fg-subtle opacity-55">{label}</p>
    </div>
  );
}

export function CommandDiagnosticState({
  title,
  body,
  diagnostic,
  onRefresh,
}: {
  readonly title: string;
  readonly body: string;
  readonly diagnostic?: string | undefined;
  readonly onRefresh: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col p-4">
      <div className="flex items-center gap-2">
        <AlertTriangle size={15} className="text-error" />
        <h2 className="font-mono text-[12px] text-fg">{title}</h2>
      </div>
      <p className="mt-2 max-w-xl text-[13px] leading-relaxed text-fg-muted">{body}</p>
      {diagnostic && (
        <pre className="mt-4 max-h-56 overflow-auto rounded-md border border-line/18 bg-scrim/15 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-subtle">
          {diagnostic}
        </pre>
      )}
      <button
        type="button"
        onClick={onRefresh}
        className="mt-4 flex w-fit items-center gap-2 rounded-md border border-line/24 px-2.5 py-1.5 font-mono text-[11px] text-fg-muted transition-colors hover:border-blue/45 hover:text-fg"
      >
        <RefreshCw size={12} />
        {workbenchCopy.refreshCommands}
      </button>
    </div>
  );
}
