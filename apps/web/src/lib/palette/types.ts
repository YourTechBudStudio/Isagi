import type { AtomRegistry } from 'effect/reactivity';

import type {
  AgentHarness,
  CommandSummary,
  WorkflowDescriptorResult,
  WorkflowRunSummary,
} from '@isagi/shared/contracts';

import type { FocusedBrowserPane } from '../browser/focused-pane.js';
import type { IconType } from '../icon.js';
import type { AppRun } from '../state/registry.js';
import type { StackItem } from '../workspace/surface-presentation.js';
import type { Project, Surface, Worktree } from '../workspace/types.js';

/**
 * The palette groups, distinguished by how entries are registered.
 *
 * `global` is the extensible static registry: commands are declared in code and
 * new ones are added by extending that registry. `workflows` and
 * `worktree-commands` are internal groups whose entries are populated at runtime
 * from discovered per-worktree configuration. The remaining groups are internal
 * features assembled from workspace state or from server state the palette
 * observes while it is open.
 */
export type PaletteGroup =
  | 'global'
  | 'browser'
  | 'workflows'
  | 'worktree-commands'
  | 'project-actions'
  | 'worktree-actions'
  | 'worktree-surfaces'
  | 'switch-worktree';

/**
 * Why the palette has no valid configured-command catalog to show: the config
 * file is invalid (`config_error`, a *successful* read of a broken file) or the
 * catalog read itself failed (`unavailable`, a terminal query error). A kind
 * only — the commands drawer owns the diagnostics, so no diagnostic copy
 * travels through the palette context.
 */
export type ConfiguredCommandsFailureKind = 'config_error' | 'unavailable';

/**
 * Snapshot of the current workspace context, derived from workspace state.
 * Arg `options`/`default` functions read this so global commands get
 * worktree-optimized defaults (e.g. default project = the active worktree's).
 */
export interface PaletteContext {
  /**
   * The app session the palette runs in. Commands read and write client state through it
   * (`registry.get(atom)`, the store actions) instead of reaching for module state.
   */
  readonly registry: AtomRegistry.AtomRegistry;
  /** Runs an app effect against the same services as the atoms (`useAppRun()`). */
  readonly app: AppRun;
  readonly projects: readonly Project[];
  readonly activeWorktree: Worktree | null;
  readonly activeProject: Project | null;
  readonly activeSurface: Surface | null;
  readonly activePaneId: number | null;
  /**
   * Harnesses the runtime would launch right now (enabled and available), sourced
   * from the control-plane snapshot. Required, never optional: a missing input
   * must read as an empty list, not a silent "no facts yet" fallback that a select
   * could mistake for "nothing available".
   */
  readonly launchableHarnesses: readonly AgentHarness[];
  /**
   * Whether the runtime would open an editor right now, read straight from the
   * control-plane snapshot. Required, never optional, for the same reason as the
   * harness list above: a missing input must read as "not available", not as a
   * silent "no facts yet" that an availability check could mistake for a yes.
   */
  readonly editorAvailable: boolean;
  /** The active pane when it is a browser. Required like the facts above: no browser reads as `null`. */
  readonly focusedBrowserPane: FocusedBrowserPane | null;
  readonly workflowDescriptors?: readonly WorkflowDescriptorResult[] | undefined;
  readonly activeSurfaceWorkflowSummary?: WorkflowRunSummary | undefined;
  /**
   * A whole-list workflow discovery failure (source scan or generic query
   * failure). When present, it replaces the per-key descriptor rows with one
   * synthetic detail row and never touches unrelated palette groups.
   */
  readonly workflowFailure?: WorkflowFailurePresentation | undefined;
  /**
   * The active worktree's launchable commands: configured ones, then temporary
   * ones. Absent means no data has arrived yet; an empty array means the worktree
   * really has none, which is an honest zero-row section rather than a placeholder.
   */
  readonly configuredCommands?: readonly CommandSummary[] | undefined;
  /**
   * When present it adds one failure row and never touches other groups.
   * `unavailable` replaces every command row; `config_error` leads the temporary
   * commands, which do not depend on the config file.
   */
  readonly configuredCommandsFailure?: ConfiguredCommandsFailureKind | undefined;
}

export interface Option<Payload = unknown> {
  readonly value: string;
  readonly label?: string;
  readonly hint?: string;
  readonly isDefault?: boolean;
  /** A synthetic "create new" option (combo steps). */
  readonly create?: boolean;
  /** Command-specific metadata for dynamic wizard decisions. */
  readonly payload?: Payload;
}

export type ArgValues = Record<string, string>;
export type ArgPayloads = Record<string, unknown>;
export type MaybePromise<T> = T | Promise<T>;

export type CommandOutcomeTone = 'info' | 'success' | 'warning' | 'danger';

export interface CommandOutcomeDiagnostic {
  readonly label: string;
  readonly detail: string;
}

export interface CommandOutcomeAction {
  readonly value: 'close' | 'cancel' | (string & {});
  readonly label: string;
  readonly intent?: 'default' | 'primary' | 'danger' | 'cancel';
  /**
   * A follow-up this action runs instead of dismissing the panel.
   *
   * The palette runs it through the same cycle a command's `run` goes through:
   * the running panel while it is in flight, then the returned outcome rendered
   * in place. A returned outcome may carry actions of its own, which is how an
   * action that fails again can offer itself a second time. An action without
   * `run` behaves exactly as before — `close` and `cancel` dismiss, anything
   * else is inert.
   */
  readonly run?: () => MaybePromise<CommandOutcome | void>;
  /** Calm status shown while this action's `run` is in flight. */
  readonly running?: PaletteRunningCopy;
}

/**
 * What the palette says about work it is waiting on.
 *
 * One shape wherever a run is in flight: a command's declared `running`, an
 * outcome action's follow-up, or a caller-supplied run. Naming the work keeps a
 * long operation honest instead of looking frozen.
 */
export interface PaletteRunningCopy {
  readonly title: string;
  readonly hint?: string;
}

export interface CommandResultContent {
  readonly tone: CommandOutcomeTone;
  readonly title: string;
  readonly body?: string | undefined;
  readonly diagnostic?: CommandOutcomeDiagnostic | undefined;
  readonly actions?: readonly CommandOutcomeAction[] | undefined;
}

export interface CommandErrorContent {
  readonly tone?: CommandOutcomeTone | undefined;
  readonly title: string;
  readonly body?: string | undefined;
  readonly diagnostic?: CommandOutcomeDiagnostic | undefined;
  readonly actions?: readonly CommandOutcomeAction[] | undefined;
}

/**
 * Already-formed presentation for a whole-list workflow discovery failure: the
 * synthetic row's `label`/`sub` plus the error `content` shown when it is
 * selected. The palette layer only renders this; it never decodes an API error
 * to produce it. The web query layer forms it (source-scan vs generic transport)
 * and hands it in, so precedence and copy stay web-owned.
 */
export interface WorkflowFailurePresentation {
  readonly label: string;
  readonly sub: string;
  readonly content: CommandErrorContent;
}

export type CommandOutcome =
  | {
      readonly kind: 'close';
    }
  | {
      readonly kind: 'result';
      readonly content: CommandResultContent;
    }
  | {
      readonly kind: 'error';
      readonly content: CommandErrorContent;
    };

export type CommandPreflightResult =
  | {
      readonly mode: 'run';
      readonly values?: ArgValues;
      readonly payloads?: ArgPayloads;
    }
  | {
      readonly mode: 'palette';
      readonly values?: ArgValues;
    }
  | {
      readonly mode: 'unavailable';
    };

export interface ReviewChoice<Payload = unknown> {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
  /**
   * Visual + semantic weight of the choice. `danger` is the destructive accept
   * (red, reserved per the design system); `cancel` is the quiet back-out. The
   * palette wizard owns what each value does — `intent` only drives presentation.
   */
  readonly intent?: 'default' | 'danger' | 'cancel';
  readonly payload?: Payload;
}

export interface ReviewContent<Payload = unknown> {
  readonly title: string;
  readonly body: string;
  readonly items: readonly {
    readonly label: string;
    readonly detail?: string | undefined;
    readonly envKeys?: readonly string[] | undefined;
  }[];
  readonly choices: readonly ReviewChoice<Payload>[];
}

export type ArgSpec =
  | {
      readonly kind: 'select';
      readonly key: string;
      readonly label: string;
      readonly options: (ctx: PaletteContext, values: ArgValues) => MaybePromise<readonly Option[]>;
      /** Empty-query selection behavior. Defaults to selecting the first/default option. */
      readonly defaultSelection?: 'first' | 'none';
      readonly emptyHint?: string;
      readonly finishOnAccept?: (
        value: string,
        payload: unknown,
        ctx: PaletteContext,
        values: ArgValues,
      ) => boolean;
      /**
       * Skip this step entirely when the prior steps make it irrelevant (e.g. an
       * existing branch needs no "create from" base). Evaluated synchronously
       * from the values/payloads gathered so far.
       */
      readonly skip?: (ctx: PaletteContext, values: ArgValues, payloads: ArgPayloads) => boolean;
    }
  | {
      readonly kind: 'combo';
      readonly key: string;
      readonly label: string;
      readonly prefix?: string;
      readonly options: (ctx: PaletteContext, values: ArgValues) => MaybePromise<readonly Option[]>;
      /** Empty-query selection behavior. Defaults to selecting the first/default option. */
      readonly defaultSelection?: 'first' | 'none';
      readonly emptyHint?: string;
      readonly createHint?: string;
      readonly finishOnAccept?: (
        value: string,
        payload: unknown,
        ctx: PaletteContext,
        values: ArgValues,
      ) => boolean;
    }
  | {
      readonly kind: 'review';
      readonly key: string;
      readonly label: string;
      /**
       * Loads the review screen. Returning `null` means there is nothing to
       * review — the wizard skips this screen and advances to the next visible
       * step, or runs the command if this is the final visible step.
       */
      readonly load: (ctx: PaletteContext, values: ArgValues) => MaybePromise<ReviewContent | null>;
    }
  | {
      readonly kind: 'text';
      readonly key: string;
      readonly label: string;
      readonly placeholder?: string;
      readonly default?: (ctx: PaletteContext, values: ArgValues) => string;
    }
  | {
      readonly kind: 'path';
      readonly key: string;
      readonly label: string;
      readonly placeholder?: string;
    };

/**
 * A config-driven global command. Self-contained and append-only so adding one
 * never edits a shared list (merge-conflict-friendly). `args` empty/absent = a
 * zero-arg command; otherwise the generic wizard runner drives the steps.
 */
export interface PaletteCommand {
  readonly id: string;
  readonly label: string;
  readonly icon: IconType;
  readonly group: PaletteGroup;
  /**
   * Applies only when a command is invoked from an external workbench affordance
   * (rail row, pane button, shortcut), not when the user runs it from palette
   * search. `direct` preserves the current behavior: external dispatch may
   * preflight/run directly and use caller or fallback error handling. `palette`
   * routes external dispatch through the palette so command-owned reviews,
   * localized errors, results, and diagnostics stay at the action site.
   */
  readonly feedbackSurface?: 'direct' | 'palette';
  readonly available?: (ctx: PaletteContext) => boolean;
  readonly preflight?: (
    ctx: PaletteContext,
    values: ArgValues,
  ) => MaybePromise<CommandPreflightResult>;
  readonly args?: readonly ArgSpec[];
  /**
   * Calm status shown in the palette while this command's async `run` is in
   * flight. Worktree creation runs setup hooks server-side and can take real
   * time; naming the work keeps the palette honest instead of looking frozen.
   * Omit it for fast commands — they fall back to a generic working status.
   */
  readonly running?: PaletteRunningCopy;
  readonly run: (
    values: ArgValues,
    ctx: PaletteContext,
    payloads?: ArgPayloads,
  ) => CommandOutcome | void | Promise<CommandOutcome | void>;
}

/**
 * A palette row's leading mark: a glyph for commands and places, or a static
 * tool stack for an entry that stands for a surface, so a surface reads the
 * same in the palette as it does in the rail.
 */
export type PaletteEntryMark =
  | { readonly icon: IconType; readonly stack?: undefined }
  | { readonly stack: readonly StackItem[]; readonly icon?: undefined };

/** A resolved, runnable item shown in the palette list. */
export type PaletteEntry = PaletteEntryMark & {
  readonly id: string;
  readonly label: string;
  readonly group: PaletteGroup;
  readonly sub?: string;
  readonly accent?: boolean;
  /**
   * Presentation-only state marker; behavior always stays defined by `run()`.
   *
   * `error` marks an error-detail row (a broken workflow package, a discovery
   * failure, an unreadable command catalog): it tints the row as a genuine error
   * and reads as a detail action rather than a runnable command.
   *
   * `working` marks a row whose subject is a live process — a configured command
   * that is already running. It tints the icon with the `working` attention
   * token, which is the same signal the rail and status strip use, so "this is
   * already up" reads the same everywhere. It is a state tint, not decoration:
   * `accent` remains the decorative marker.
   *
   * Deliberately not a `warning`/`success` union until a real entry needs one.
   */
  readonly tone?: 'error' | 'working';
  /** Values captured when the entry was assembled, before async command effects run. */
  readonly values?: ArgValues;
  readonly disabled?: { readonly reason: string } | undefined;
  readonly workflow?: Extract<WorkflowDescriptorResult, { ok: true }> | undefined;
  /**
   * The command this entry runs, when it is one. The palette runs it through
   * its wizard when it has args, or immediately when it has none, and reads its
   * `running` copy either way. Entries without one (workflow rows, worktree
   * switches, configured commands) run through `run` alone.
   */
  readonly command?: PaletteCommand;
  readonly run: () => MaybePromise<CommandOutcome | void>;
};
