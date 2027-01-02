import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { ChevronLeft, Command, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';

import type { WorkflowLaunchOrigin } from '@isagi/shared/contracts';

import { Chip } from '../../components/Chip.js';
import {
  InputFlowBody,
  InputFlowControl,
  inputFlowHasTextInput,
  inputFlowSelectableLength,
  withSelectedIndex,
  type InputFlowPathAria,
  type InputFlowScreen,
} from '../../components/input-flow/index.js';
import { paletteCopy, phoneShellCopy } from '../../copy/index.js';
import { useKeyboardSelection } from '../../hooks/useKeyboardSelection.js';
import { focusedBrowserPaneAtom } from '../../lib/browser/focused-pane.js';
import { useEditorAvailable, useLaunchableHarnesses } from '../../lib/control-plane/queries.js';
import { surfaceTransition, uiTransition } from '../../lib/motion.js';
import { configuredCommandSection } from '../../lib/palette/configured-commands.js';
import { buildPaletteContext, workflowOriginFromSurfaceDetail } from '../../lib/palette/context.js';
import {
  commandForWorkbenchActionId,
  resolveStateCommand,
  runPaletteEffects,
} from '../../lib/palette/effects.js';
import { assembleEntries } from '../../lib/palette/entries.js';
import { commandStepToInputFlowScreen } from '../../lib/palette/input-flow.js';
import {
  currentStep,
  initialPaletteState,
  inlineError,
  isBusy,
  paletteReducer,
  runningCopy,
  type PaletteEvent,
} from '../../lib/palette/machine.js';
import {
  commandForEntryId,
  defaultOptionIndex,
  filterEntries,
  recencyView,
} from '../../lib/palette/model.js';
import { outcomeActions } from '../../lib/palette/outcome.js';
import {
  closePalette,
  openPalette,
  paletteAtom,
  paletteSelectors,
  pushRecent,
} from '../../lib/palette/store.js';
import type { ArgSpec, PaletteEntry, ReviewChoice } from '../../lib/palette/types.js';
import {
  workflowFailurePresentation,
  workflowLaunchOutcome,
} from '../../lib/palette/workflow-failure.js';
import { modKey } from '../../lib/platform.js';
import { useCloseWatcher } from '../../lib/shell/index.js';
import { useShortcut } from '../../lib/shortcuts/index.js';
import { disabledQuery } from '../../lib/state/policy.js';
import { useAppRun, useRegistry } from '../../lib/state/registry.js';
import { queryError } from '../../lib/state/result.js';
import { restoreWorkbenchFocus } from '../../lib/workspace/activation.js';
import { commitPreparedWorkflowFocus } from '../../lib/workspace/commits.js';
import { useWorkspace } from '../../lib/workspace/hooks.js';
import {
  paletteCommandsAtom,
  readCommandsOnPaletteOpen,
  surfaceDetailAtom,
} from '../../lib/workspace/queries.js';
import { activePaneBySurfaceAtom, phoneOverlayOpen } from '../../lib/workspace/store.js';
import { makeWorkflowLaunchDeps } from '../../lib/workspace/workflow/launch.js';
import {
  useAttachedWorkflowRun,
  workflowDescriptorsFor,
} from '../../lib/workspace/workflow/queries.js';
import { EntryList, OutcomePanel, RunningPanel, Tip } from './CommandPaletteViews.js';
import { WorkflowInputFlow, type WorkflowInputAnswers } from './WorkflowInputFlow.js';

function inputFlowDefaultIndex(spec: ArgSpec | null, screen: InputFlowScreen) {
  if (screen.kind === 'select' || screen.kind === 'combo') {
    return spec ? defaultOptionIndex(spec, screen.options) : screen.options.length > 0 ? 0 : null;
  }
  if (screen.kind === 'text') {
    return null;
  }
  if (screen.kind === 'path') {
    // Path screens have no automatic highlight: the machine sets one only when
    // the user explicitly navigates, so Enter means "use what I typed" until then.
    return null;
  }
  return inputFlowSelectableLength(screen) > 0 ? 0 : null;
}

/**
 * `touch` fits the palette to a phone: it fills the visible height the shell publishes in
 * `--visible-height` and `--visible-top`, so results never sit behind the keyboard, drops the key
 * hints, and shows a Back button where Escape or Backspace would be the only way back.
 */
export function CommandPalette({ touch = false }: { readonly touch?: boolean } = {}) {
  const registry = useRegistry();
  const app = useAppRun();
  const open = useAtomValue(paletteAtom, paletteSelectors.open);
  const autostartEntryId = useAtomValue(paletteAtom, paletteSelectors.autostartEntryId);
  const autostartValues = useAtomValue(paletteAtom, paletteSelectors.autostartValues);
  const recents = useAtomValue(paletteAtom, paletteSelectors.recents);
  const pushRecentEntry = useCallback(
    (entryId: string) => pushRecent(registry, entryId),
    [registry],
  );

  const { projects, activeWorktreeId, activeSurfaceByWorktreeId } = useWorkspace();
  const activePaneBySurfaceId = useAtomValue(activePaneBySurfaceAtom);
  const launchableHarnesses = useLaunchableHarnesses();
  const editorAvailable = useEditorAvailable();
  const focusedBrowserPane = useAtomValue(focusedBrowserPaneAtom);
  const baseCtx = useMemo(
    () =>
      buildPaletteContext(projects, activeWorktreeId, {
        registry,
        app,
        launchableHarnesses,
        editorAvailable,
        focusedBrowserPane,
        activeSurfaceByWorktreeId,
        activePaneBySurfaceId,
      }),
    [
      registry,
      app,
      projects,
      activeWorktreeId,
      launchableHarnesses,
      editorAvailable,
      focusedBrowserPane,
      activeSurfaceByWorktreeId,
      activePaneBySurfaceId,
    ],
  );
  const activeSurfaceWorkflowSummary = useAttachedWorkflowRun(baseCtx.activeSurface?.id);
  const activeSurfaceDetailResult = useAtomValue(
    open && baseCtx.activeSurface !== null
      ? surfaceDetailAtom(baseCtx.activeSurface.id)
      : disabledQuery,
  );
  const activeSurfaceDetail = Option.getOrUndefined(AsyncResult.value(activeSurfaceDetailResult));
  // A worktree with no surface open is a valid origin: the run then gets its own
  // surface by default. With a surface open, wait for its detail so the origin
  // can name the pane and agent session in view.
  const workflowLaunchOrigin = useMemo((): WorkflowLaunchOrigin | null => {
    if (!baseCtx.activeWorktree) return null;
    if (!baseCtx.activeSurface) {
      return { worktreeId: baseCtx.activeWorktree.id, surfaceId: null };
    }
    return activeSurfaceDetail
      ? workflowOriginFromSurfaceDetail({
          worktreeId: baseCtx.activeWorktree.id,
          surfaceId: baseCtx.activeSurface.id,
          activePaneId: baseCtx.activePaneId,
          detail: activeSurfaceDetail,
        })
      : null;
  }, [activeSurfaceDetail, baseCtx.activePaneId, baseCtx.activeSurface, baseCtx.activeWorktree]);
  const workflowDescriptors = useAtomValue(
    open && workflowLaunchOrigin !== null
      ? workflowDescriptorsFor(workflowLaunchOrigin)
      : disabledQuery,
  );
  const workflowDescriptorsData = Option.getOrUndefined(AsyncResult.value(workflowDescriptors));
  // A whole-list discovery failure is derived only from the current enabled read:
  // no launch context or a merely-pending read yields no failure row; a terminal
  // error (including a failed refetch over stale data) overrides the cached
  // descriptors via `assembleEntries` suppression.
  const workflowFailure = useMemo(
    () =>
      workflowLaunchOrigin !== null && workflowDescriptors._tag === 'Failure'
        ? workflowFailurePresentation(queryError(workflowDescriptors))
        : undefined,
    [workflowLaunchOrigin, workflowDescriptors],
  );
  // The palette's own view of the catalog: each open, and each worktree switch
  // while open, starts a read (cached data may render meanwhile), and it polls
  // while open. Closing the palette selects nothing, which stops the polling.
  // A layout effect, so the read has started before the browser handles another
  // event (an immediate Escape included).
  useLayoutEffect(() => {
    if (open && activeWorktreeId !== null) readCommandsOnPaletteOpen(registry, activeWorktreeId);
  }, [open, activeWorktreeId, registry]);
  const worktreeCommands = useAtomValue(
    open && activeWorktreeId !== null ? paletteCommandsAtom(activeWorktreeId) : disabledQuery,
  );
  const worktreeCommandsData = Option.getOrUndefined(AsyncResult.value(worktreeCommands));
  const worktreeCommandsFailed = worktreeCommands._tag === 'Failure';
  const configuredCommandsSection = useMemo(
    () =>
      configuredCommandSection({
        data: worktreeCommandsData,
        isError: worktreeCommandsFailed,
      }),
    [worktreeCommandsData, worktreeCommandsFailed],
  );
  const ctx = useMemo(
    () =>
      buildPaletteContext(projects, activeWorktreeId, {
        registry,
        app,
        launchableHarnesses,
        editorAvailable,
        focusedBrowserPane,
        activeSurfaceByWorktreeId,
        activePaneBySurfaceId,
        workflowDescriptors: workflowDescriptorsData?.workflows,
        activeSurfaceWorkflowSummary,
        workflowFailure,
        configuredCommands: configuredCommandsSection.configuredCommands,
        configuredCommandsFailure: configuredCommandsSection.configuredCommandsFailure,
      }),
    [
      registry,
      app,
      projects,
      activeWorktreeId,
      launchableHarnesses,
      editorAvailable,
      focusedBrowserPane,
      activeSurfaceByWorktreeId,
      activePaneBySurfaceId,
      workflowDescriptorsData?.workflows,
      activeSurfaceWorkflowSummary,
      workflowFailure,
      configuredCommandsSection,
    ],
  );
  const allEntries = useMemo(() => assembleEntries(ctx), [ctx]);

  const [machine, dispatch] = useReducer(paletteReducer, initialPaletteState);
  const seenEffectIds = useRef(new Set<number>());
  const consumedEffectIds = useRef<number[]>([]);
  // Every palette event goes through here. Effects the runner below has already
  // started leave the queue in the same batch as the next real event, at that
  // event's priority. Trimming them used to be an update of its own, dispatched
  // from the runner's passive effect, so each path keystroke left a second,
  // default-priority render behind it. Chromium runs queued keystrokes before that
  // render's scheduler task, React counts every keystroke commit that leaves it
  // pending as a nested update, and the 51st key of a fast burst threw "Maximum
  // update depth exceeded" from its own dispatch and lost its character.
  const send = useCallback((event: PaletteEvent) => {
    const consumed = consumedEffectIds.current;
    if (consumed.length > 0) {
      consumedEffectIds.current = [];
      dispatch({ type: 'effects-consumed', ids: consumed });
    }
    dispatch(event);
  }, []);
  const [workflowFormEntryId, setWorkflowFormEntryId] = useState<string | null>(null);
  // The three runtime calls the workflow adapter needs, run against this app session.
  const workflowLaunchDeps = useMemo(() => makeWorkflowLaunchDeps(app), [app]);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Live highlight index for event-time handlers (defined before the selection
  // hook); render reads `selection.selectedIndex` directly.
  const selectedIndexRef = useRef<number | null>(null);
  const pathSuggestTimer = useRef<number | null>(null);
  const lastOpenRequest = useRef<{
    readonly entryId: string | null;
    readonly values: typeof autostartValues;
  } | null>(null);

  const closeCurrentPalette = useCallback(() => {
    send({ type: 'closed' });
  }, [send]);

  // A command's async run (or a workflow launch) is in flight. The machine stays
  // in search/step while the run effect resolves, so without this the palette
  // would keep rendering the frozen list/wizard with no sign of progress.
  // Declared here rather than beside the view because the global-hotkey effect
  // below depends on it.
  const running = isBusy(machine);

  // The open/close transitions and the focus effect below are layout effects, in this order, so
  // the palette owns keyboard focus before the browser handles another event. As passive effects
  // they ran a frame or two after the open request (an "opened" render, then a focus render), and
  // keys typed in that window landed behind the palette and were lost. Their relative order still
  // matters: this close check must see `lastOpenRequest` before the reset below sets it. The
  // early-typing specs in `browser/specs/command-palette.spec.ts` pin the outcome: the input is
  // focused before the browser handles the task after the Mod+K keydown.
  useLayoutEffect(() => {
    if (!open || machine.kind !== 'closed' || lastOpenRequest.current === null) {
      return;
    }
    closePalette(registry);
    // The palette's single focus-relinquish point, so every close — drawer
    // handoffs, Mod+K, Escape, scrim click — routes to the current workbench
    // owner. `closePalette()` must come first: it flips the palette atom's `open`
    // synchronously, so the router and the scheduler's ownership guard both
    // see the palette as closed.
    restoreWorkbenchFocus(registry);
  }, [registry, machine.kind, open]);

  // Global hotkeys: Mod+K toggles the palette, Mod+N opens Add project.
  // The busy lock extends to the shortcuts. Closing or replacing the palette mid-run makes the
  // machine drop the attempt's outcome (`runMatches` fails), so a rejection would vanish unseen and
  // a resolution would act later, detached from any visible action. The scrim and Escape-back are
  // already locked while running; these were the remaining paths that could abandon in-flight work.
  //
  // The keymap still claims a recognized shortcut when the lock makes it a no-op, so native
  // host/browser behavior cannot leak through the lock.
  useShortcut('toggle-palette', {
    run: () => {
      // Only the close half is locked; Mod+K with the palette closed always opens it, so the lock
      // can never make the palette unreachable.
      if (open && running) {
        return;
      }
      if (open) {
        closeCurrentPalette();
      } else if (!phoneOverlayOpen(registry)) {
        openPalette(registry);
      }
    },
  });
  useShortcut('add-project', {
    run: () => {
      if (running || phoneOverlayOpen(registry)) {
        return;
      }
      openPalette(registry, 'add-project');
    },
  });

  // Android's back closes the palette, or waits with it while a run is in flight.
  useCloseWatcher({ open, onClose: closeCurrentPalette, allowClose: !running });

  // Reset on open; jump straight into a command flow when autostarted.
  useLayoutEffect(() => {
    if (!open) {
      setWorkflowFormEntryId(null);
      lastOpenRequest.current = null;
      if (machine.kind !== 'closed') {
        send({ type: 'closed' });
      }
      return;
    }

    const openRequest = { entryId: autostartEntryId, values: autostartValues };
    if (
      lastOpenRequest.current?.entryId === openRequest.entryId &&
      lastOpenRequest.current.values === openRequest.values
    ) {
      return;
    }

    lastOpenRequest.current = openRequest;
    const autostart =
      commandForEntryId(allEntries, autostartEntryId) ??
      commandForWorkbenchActionId(autostartEntryId);
    if (!autostart?.command) {
      send({ type: 'opened' });
      return;
    }
    send({
      type: 'autostart',
      entryId: autostart.entryId,
      command: autostart.command,
      ctx,
      values: { ...(autostart.values ?? {}), ...autostartValues },
    });
  }, [open, machine.kind, autostartEntryId, autostartValues, allEntries, ctx]);

  const command = useMemo(() => resolveStateCommand(machine, allEntries), [machine, allEntries]);
  // The entry whose input form is open, kept while its launch runs so the surface
  // stays named in the chip instead of falling back to the generic label.
  const workflowFormEntry = useMemo(
    () =>
      workflowFormEntryId === null
        ? null
        : (allEntries.find((candidate) => candidate.id === workflowFormEntryId) ?? null),
    [workflowFormEntryId, allEntries],
  );
  const args = command?.args ?? [];
  const spec = currentStep(command, machine);
  const query = machine.kind === 'search' || machine.kind === 'step' ? machine.query : '';
  const commandError = inlineError(machine);

  // A step whose command disappeared from the entries (the workspace changed under an open
  // palette) can no longer be completed. Not while its run is in flight, though: a run can remove
  // its own command (a relocation makes the project present, so "Set project path" is no longer
  // offered), and the workspace re-read it triggers may render before the run settles. The run's
  // own outcome decides then.
  useEffect(() => {
    if (machine.kind !== 'step' || running || (command && spec)) {
      return;
    }
    send({
      type: 'flow-failed',
      content: {
        title: paletteCopy.outcome.commandUnavailableTitle,
        body: paletteCopy.outcome.commandUnavailableBody,
      },
    });
  }, [command, machine.kind, running, spec]);

  const view = useMemo(() => {
    if (running) {
      // The run's own status copy (stored when it started), else the generic one.
      return {
        kind: 'running' as const,
        content: runningCopy(machine) ?? { title: paletteCopy.running.title },
      };
    }
    if (machine.kind === 'result') {
      return { kind: 'result' as const, content: machine.content };
    }
    if (machine.kind === 'error') {
      return { kind: 'error' as const, content: machine.content };
    }
    if (workflowFormEntry?.workflow) {
      return {
        kind: 'workflow-form' as const,
        entry: workflowFormEntry,
        workflow: workflowFormEntry.workflow,
      };
    }
    if (machine.kind === 'step' && command && spec) {
      // The shape is selection-free; the live index is injected at render via
      // `withSelectedIndex`. Who owns that index depends on the screen: the
      // palette machine for path steps, the selection hook (wired below) for
      // every other one.
      return {
        kind: 'input-flow' as const,
        screen: commandStepToInputFlowScreen({
          spec,
          stepData: machine.stepData,
          query: machine.query,
        }),
      };
    }

    const searchQuery = machine.kind === 'search' ? machine.query : '';
    const items = searchQuery
      ? filterEntries(allEntries, searchQuery)
      : recencyView(allEntries, recents);
    return { kind: 'list' as const, items };
  }, [running, machine, workflowFormEntry, allEntries, command, spec, recents]);
  const acceptsInput =
    !running &&
    view.kind !== 'workflow-form' &&
    view.kind !== 'input-flow' &&
    (machine.kind === 'search' || machine.kind === 'step');

  useEffect(() => {
    runPaletteEffects(machine.effects, {
      allEntries,
      ctx,
      send,
      pushRecent: pushRecentEntry,
      pathSuggestTimer,
      seenEffectIds,
      consumedEffectIds,
    });
  }, [machine.effects, allEntries, ctx, send, pushRecentEntry]);

  const renderedLength =
    view.kind === 'running'
      ? 0
      : view.kind === 'input-flow'
        ? inputFlowSelectableLength(view.screen)
        : view.kind === 'list'
          ? view.items.length
          : view.kind === 'result' || view.kind === 'error'
            ? outcomeActions(view.content).length
            : 0;
  const selectableLength = renderedLength;
  const baseViewKey = running
    ? 'running'
    : machine.kind === 'step'
      ? `wizard-${machine.flow.stepIndex}:${query}`
      : machine.kind === 'search'
        ? query
          ? `search:${query}`
          : 'recent'
        : machine.kind === 'result' || machine.kind === 'error'
          ? machine.viewKey
          : 'closed';
  const defaultIndex =
    view.kind === 'running'
      ? null
      : view.kind === 'input-flow'
        ? inputFlowDefaultIndex(spec, view.screen)
        : view.kind === 'workflow-form'
          ? null
          : 0;
  const viewKey = `${baseViewKey}:${selectableLength}:${defaultIndex ?? 'none'}`;
  const panelKey = running
    ? 'running'
    : view.kind === 'workflow-form'
      ? `workflow-form:${view.entry.id}`
      : machine.kind === 'step' && view.kind === 'input-flow' && view.screen.kind === 'path'
        ? `path-${machine.flow.stepIndex}`
        : viewKey;

  // Keep the right element focused so the panel's key handler receives keys:
  // the search input for list/text-bearing steps, the panel itself for screens
  // with no text input (review steps, outcomes). input-flow controls that own a
  // text input autofocus themselves; the workflow form manages its own focus.
  useLayoutEffect(() => {
    // `machine.kind === 'closed'` is a correctness guard, not polish, and `open`
    // cannot do its job. On the render where the machine transitions to closed,
    // this effect re-runs (its `view`/`viewKey` deps changed) and the earlier
    // close effect has already routed focus to the drawer — but React processes
    // a store update scheduled inside an effect only after the current
    // effect traversal, so the captured `open` still reads true here.
    // Without this guard the fall-through below would steal focus back from the
    // just-focused drawer, then drop it to the document body on unmount.
    // `machine.kind` belongs to the very render whose effects are flushing, so
    // the guard is exact.
    if (!open || machine.kind === 'closed' || view.kind === 'workflow-form') {
      return;
    }
    // The busy view unmounts the focused search input, so without this the
    // palette would be a focus owner in name only and focus would fall to the
    // document body — leaving keystrokes free to land behind the overlay. The
    // panel is already focusable and its key handler no-ops while running.
    if (running) {
      panelRef.current?.focus();
      return;
    }
    if (acceptsInput) {
      inputRef.current?.focus();
      return;
    }
    if (view.kind === 'input-flow' && inputFlowHasTextInput(view.screen)) {
      return;
    }
    panelRef.current?.focus();
  }, [open, machine.kind, running, acceptsInput, view, viewKey]);

  const startWorkflowEntry = (entry: PaletteEntry, answers: WorkflowInputAnswers) => {
    const workflow = entry.workflow;
    if (!workflow || !workflowLaunchOrigin) {
      send({
        type: 'flow-failed',
        entryId: entry.id,
        content: {
          title: paletteCopy.outcome.commandUnavailableTitle,
          body: paletteCopy.outcome.commandUnavailableBody,
        },
      });
      return;
    }

    send({
      type: 'start-run',
      run: () =>
        workflowLaunchOutcome(
          {
            workflowKey: workflow.workflowKey,
            inputs: answers,
            origin: workflowLaunchOrigin,
          },
          {
            ...workflowLaunchDeps,
            onPrepared: async (summary) => {
              pushRecentEntry(entry.id);
              await app(commitPreparedWorkflowFocus(summary));
            },
          },
        ),
      running: paletteCopy.workflows.preparing,
    });
  };

  const runEntry = (entry: PaletteEntry) => {
    if (entry.disabled) {
      return;
    }
    if (entry.workflow) {
      const questions = entry.workflow.manifest.inputs ?? [];
      if (questions.length === 0) {
        startWorkflowEntry(entry, {});
        return;
      }
      setWorkflowFormEntryId(entry.id);
      return;
    }
    send({ type: 'activate-entry', entry, ctx });
  };

  const acceptValue = (value: string, label: string, payload?: unknown) => {
    if (!command) {
      return;
    }
    send({ type: 'accept-value', command, ctx, value, label, payload });
  };

  const acceptOption = (option: {
    readonly value: string;
    readonly label?: string | undefined;
    readonly payload?: unknown;
  }) => {
    acceptValue(option.value, option.label ?? option.value, option.payload);
  };

  const acceptReviewChoice = (choice: {
    readonly value: string;
    readonly label: string;
    readonly hint?: string | undefined;
    readonly intent?: ReviewChoice['intent'] | undefined;
    readonly payload?: unknown;
  }) => {
    if (!command) {
      return;
    }
    send({
      type: 'accept-review-choice',
      command,
      ctx,
      choice: {
        value: choice.value,
        label: choice.label,
        ...(choice.hint !== undefined ? { hint: choice.hint } : {}),
        ...(choice.intent !== undefined ? { intent: choice.intent } : {}),
        ...(choice.payload !== undefined ? { payload: choice.payload } : {}),
      },
    });
  };

  const acceptText = () => {
    if (view.kind === 'input-flow' && view.screen.kind === 'text') {
      acceptValue(view.screen.value, view.screen.value);
    }
  };

  const activate = () => {
    if (running) {
      return;
    }
    const index = selectedIndexRef.current;
    if (view.kind === 'list') {
      const entry = index === null ? undefined : view.items[index];
      if (entry) {
        runEntry(entry);
      }
    } else if (
      view.kind === 'input-flow' &&
      (view.screen.kind === 'select' || view.screen.kind === 'combo')
    ) {
      const option = index === null ? undefined : view.screen.options[index];
      if (option) {
        acceptOption(option);
      }
    } else if (view.kind === 'input-flow' && view.screen.kind === 'path') {
      // The reducer resolves accept-vs-submit against the state the keystroke
      // actually lands on, so a stale render can never decide the action.
      if (command) send({ type: 'path-enter', command, ctx });
    } else if (view.kind === 'input-flow' && view.screen.kind === 'review') {
      const choice = index === null ? undefined : view.screen.content?.choices[index];
      if (choice) {
        acceptReviewChoice(choice);
      }
    } else if (view.kind === 'result' || view.kind === 'error') {
      const action = outcomeActions(view.content)[index ?? 0];
      if (action) {
        send({ type: 'outcome-action', action });
      }
    } else {
      acceptText();
    }
  };

  const back = () => {
    send({ type: 'back', command: command ?? undefined, ctx });
  };

  const pathScreen = view.kind === 'input-flow' && view.screen.kind === 'path' ? view.screen : null;
  const pathStepData =
    machine.kind === 'step' && machine.stepData.kind === 'path' ? machine.stepData : null;

  // One selection engine for every navigable view (command list, input-flow
  // step, outcome actions). The workflow form drives its own copy of this hook.
  // Path screens hand it the machine's highlight instead, so the hook holds no
  // second index — but the call itself stays unconditional.
  const selection = useKeyboardSelection({
    length: selectableLength,
    snapKey: viewKey,
    defaultIndex,
    query,
    capabilities: {
      back: !running && view.kind !== 'workflow-form',
      backOnEmptyQuery: !running && command != null && view.kind !== 'workflow-form',
      cycle: !running && pathScreen !== null,
      separator: !running && pathScreen !== null,
    },
    handlers: {
      onAccept: activate,
      onBack: back,
      onDescend: () => send({ type: 'path-descend' }),
    },
    ...(pathScreen && pathStepData
      ? {
          selection: {
            index: pathStepData.highlightedIndex,
            move: (delta: number) => send({ type: 'path-navigate', delta }),
          },
        }
      : {}),
  });
  selectedIndexRef.current = selection.selectedIndex;
  const sel = selection.selectedIndex;

  // The path screen's combobox/listbox ids. Minted here — unconditionally, so
  // the hook rules hold — because a pure screen projection cannot create React
  // ids, and both siblings must derive their relationship from the same `sel`.
  const pathAriaBaseId = useId();
  const pathAria: InputFlowPathAria | undefined = pathScreen
    ? {
        listId: `${pathAriaBaseId}-list`,
        hintId: `${pathAriaBaseId}-hint`,
        // Omitted whenever nothing is highlighted, which includes every stale
        // window and every state after an edit, acceptance, or descent.
        ...(sel !== null && !pathScreen.stale
          ? { activeOptionId: `${pathAriaBaseId}-list-${sel}` }
          : {}),
      }
    : undefined;

  const crumbs =
    command && machine.kind === 'step'
      ? args.slice(0, machine.flow.stepIndex).flatMap((arg) => {
          if (
            arg.kind === 'select' &&
            (arg.skip?.(ctx, machine.flow.values, machine.flow.payloads) ?? false)
          ) {
            return [];
          }

          const label = machine.flow.labels[arg.key];
          return label?.trim() ? [{ key: arg.key, label }] : [];
        })
      : [];

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="scrim"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={uiTransition}
          onPointerDown={(event) => {
            // While a run is in flight the palette is locked to its progress
            // state; an outside click must not abandon the visible work.
            if (running) {
              return;
            }
            if (event.target === event.currentTarget) {
              closeCurrentPalette();
            }
          }}
          className={`fixed inset-0 z-50 flex justify-center bg-scrim/45 backdrop-blur-sm [-webkit-app-region:no-drag] ${
            touch
              ? 'items-start pr-[calc(var(--safe-right)+0.5rem)] pl-[calc(var(--safe-left)+0.5rem)] pt-[calc(var(--visible-top)+var(--safe-top)+0.5rem)]'
              : 'px-4 pt-[14vh]'
          }`}
        >
          {/* No `layout` here: it animates every height change (drilling paths,
              filtering commands) on the expo curve and scale-distorts the
              contents mid-tween — that was the wiggle. The surface is top-anchored
              (scrim `pt-[14vh]`), so without the tween it just sizes to content and
              grows straight down. The open/close animation below is independent. */}
          <motion.div
            ref={panelRef}
            tabIndex={-1}
            initial={{ opacity: 0, y: 6, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.985 }}
            transition={surfaceTransition}
            onKeyDown={selection.onKeyDown}
            className={`h-fit w-145 max-w-full overflow-hidden rounded-lg border border-line/30 shadow-lift outline-none backdrop-blur-2xl ${
              touch
                ? 'flex max-h-[calc(var(--visible-height)-var(--safe-top)-var(--safe-bottom)-1rem)] flex-col bg-elevated/95'
                : 'bg-elevated/85'
            }`}
          >
            <div
              className={`flex flex-none flex-wrap items-center gap-1.5 border-b border-line/16 ${
                touch ? 'relative py-2 pr-13 pl-2' : 'px-4 py-3.5'
              }`}
            >
              {touch && !running && machine.kind === 'step' && view.kind !== 'workflow-form' ? (
                <button
                  type="button"
                  aria-label={phoneShellCopy.back}
                  onClick={back}
                  className="grid size-11 flex-none place-items-center rounded-sm text-fg-muted active:bg-tint/8"
                >
                  <ChevronLeft size={18} />
                </button>
              ) : touch ? (
                <span aria-hidden className="h-11 w-1" />
              ) : null}
              {running ? (
                <Chip tone="command">
                  {command?.label ?? workflowFormEntry?.label ?? paletteCopy.running.chip}
                </Chip>
              ) : view.kind === 'workflow-form' ? (
                <Chip tone="command">{view.workflow.manifest.title}</Chip>
              ) : command ? (
                <>
                  <Chip tone="command">{command.label}</Chip>
                  {crumbs.map((crumb) => (
                    <span key={crumb.key} className="flex items-center gap-1.5">
                      <span className="text-[11px] text-fg-subtle">›</span>
                      <Chip tone="crumb">{crumb.label}</Chip>
                    </span>
                  ))}
                  <span className="text-[11px] text-fg-subtle">›</span>
                </>
              ) : machine.kind === 'result' ? (
                <Chip tone="command">{paletteCopy.outcome.resultLabel}</Chip>
              ) : machine.kind === 'error' ? (
                <Chip tone="command">{paletteCopy.outcome.errorLabel}</Chip>
              ) : touch ? (
                <Command aria-hidden size={17} className="mr-1 text-fg-subtle" />
              ) : (
                <span className="font-mono text-[13px] text-blue">{modKey}K</span>
              )}
              {acceptsInput ? (
                <input
                  ref={inputRef}
                  value={query}
                  onChange={(event) => {
                    send({
                      type: 'query-changed',
                      query: event.target.value,
                      spec: spec ?? undefined,
                    });
                  }}
                  placeholder={
                    command
                      ? spec?.kind === 'combo'
                        ? paletteCopy.placeholders.chooseOrTypeName
                        : spec?.kind === 'text' || spec?.kind === 'path'
                          ? (spec.placeholder ?? paletteCopy.placeholders.typedValue)
                          : paletteCopy.placeholders.choose
                      : paletteCopy.placeholders.command
                  }
                  className="min-w-30 flex-1 bg-transparent font-sans text-[15px] text-fg outline-none placeholder:text-fg-subtle"
                />
              ) : view.kind === 'input-flow' ? (
                <InputFlowControl
                  screen={view.screen}
                  pathAria={pathAria}
                  autoFocus
                  onQueryChange={(nextQuery) => {
                    send({
                      type: 'query-changed',
                      query: nextQuery,
                      spec: spec ?? undefined,
                    });
                  }}
                />
              ) : (
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-subtle">
                  {running
                    ? ''
                    : view.kind === 'workflow-form'
                      ? (view.workflow.manifest.description ?? view.workflow.workflowKey)
                      : paletteCopy.outcome.localFeedback}
                </span>
              )}
              {/* The list fills the visible height, so there is no scrim left to tap. */}
              {touch && !running ? (
                <button
                  type="button"
                  aria-label={phoneShellCopy.close}
                  onClick={closeCurrentPalette}
                  className="absolute top-2 right-1 grid size-11 place-items-center rounded-sm text-fg-muted active:bg-tint/8"
                >
                  <X size={18} />
                </button>
              ) : null}
            </div>

            {commandError && (
              <p className="wrap-break-word whitespace-pre-wrap border-b border-error/18 bg-error/8 px-4 py-2.5 font-mono text-[11.5px] text-error">
                {commandError}
              </p>
            )}

            {running && <div aria-hidden className="command-sweep" />}

            <motion.div
              key={panelKey}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={uiTransition}
              className={`overflow-y-auto overscroll-contain p-1.5 ${
                touch ? 'min-h-0 flex-1 [&_button]:min-h-11' : 'max-h-[46vh]'
              }`}
            >
              {view.kind === 'running' ? (
                <RunningPanel content={view.content} />
              ) : view.kind === 'workflow-form' ? (
                <div>
                  <WorkflowInputFlow
                    questions={view.workflow.manifest.inputs ?? []}
                    disabled={running}
                    autoFocus
                    touch={touch}
                    onBack={() => setWorkflowFormEntryId(null)}
                    onSubmit={(answers) => startWorkflowEntry(view.entry, answers)}
                  />
                </div>
              ) : view.kind === 'input-flow' ? (
                <InputFlowBody
                  screen={withSelectedIndex(view.screen, sel)}
                  pathAria={pathAria}
                  onPick={(index) => {
                    if (view.screen.kind === 'select' || view.screen.kind === 'combo') {
                      const option = view.screen.options[index];
                      if (option) acceptOption(option);
                    } else if (view.screen.kind === 'path') {
                      // Accept-vs-submit is a path-text comparison the reducer
                      // owns; the row index is all the component knows.
                      if (command) send({ type: 'path-pick', index, command, ctx });
                    } else if (view.screen.kind === 'review') {
                      const choice = view.screen.content?.choices[index];
                      if (choice) acceptReviewChoice(choice);
                    }
                  }}
                  onAccept={activate}
                />
              ) : view.kind === 'result' ? (
                <OutcomePanel
                  content={view.content}
                  kind="result"
                  sel={sel}
                  onAction={(action) => send({ type: 'outcome-action', action })}
                />
              ) : view.kind === 'error' ? (
                <OutcomePanel
                  content={view.content}
                  kind="error"
                  sel={sel}
                  onAction={(action) => send({ type: 'outcome-action', action })}
                />
              ) : (
                <EntryList
                  items={view.items}
                  sel={sel}
                  onPick={(index) => {
                    const entry = view.items[index];
                    if (entry) {
                      runEntry(entry);
                    }
                  }}
                />
              )}
            </motion.div>

            {touch ? null : (
              <Tip
                {...(pathScreen
                  ? {
                      enterHint:
                        pathScreen.enterIntent === 'accept'
                          ? paletteCopy.tips.fill
                          : paletteCopy.tips.use,
                    }
                  : {})}
                mode={
                  running
                    ? 'running'
                    : view.kind === 'result' || view.kind === 'error'
                      ? 'outcome'
                      : view.kind === 'workflow-form'
                        ? 'wizard'
                        : command
                          ? view.kind === 'input-flow' && view.screen.kind === 'path'
                            ? 'path'
                            : 'wizard'
                          : 'list'
                }
              />
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
