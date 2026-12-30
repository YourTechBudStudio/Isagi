import { ArrowRight, TriangleAlert, Workflow } from 'lucide-react';

import type { WorkflowStructureDiagnosticDto } from '@isagi/shared/contracts';

import {
  paletteCopy,
  workflowLoadFailureReasonCopy,
  worktreeActionsCopy,
} from '../../copy/index.js';
import { activateSurface, restoreActivePaneFocus } from '../workspace/activation.js';
import { compactHomePath } from '../workspace/selectors.js';
import { readStackRecency, surfaceStack } from '../workspace/stack-mru.js';
import { selectWorktree } from '../workspace/store.js';
import { browserActionCommands, focusedBrowserCommands } from './commands/browser-actions.js';
import { editorActionCommands } from './commands/editor-actions.js';
import { projectActionCommands } from './commands/project-actions.js';
import { sessionActionCommands } from './commands/session-actions.js';
import { surfaceActionCommands } from './commands/surface-actions.js';
import { worktreeActionCommands } from './commands/worktree-actions.js';
import { configuredCommandEntries } from './configured-commands.js';
import { GLOBAL_COMMANDS } from './registry.js';
import type { CommandErrorContent, PaletteContext, PaletteEntry } from './types.js';

/**
 * Builds a selectable error-detail row from already-formed error content. The row
 * reads as a diagnostic (error-toned `TriangleAlert`, no launch affordance) and
 * its `run()` returns an error outcome that opens the palette's `OutcomePanel`;
 * it has no workflow launch descriptor, so it can never reach workflow start.
 * Shared by broken winning packages and whole-list discovery failures.
 */
export function workflowFailureEntry(input: {
  readonly id: string;
  readonly label: string;
  readonly sub: string;
  readonly content: CommandErrorContent;
}): PaletteEntry {
  return {
    id: input.id,
    label: input.label,
    icon: TriangleAlert,
    group: 'workflows',
    sub: input.sub,
    tone: 'error',
    run: () => ({ kind: 'error', content: input.content }),
  };
}

export function assembleEntries(ctx: PaletteContext): PaletteEntry[] {
  const entries: PaletteEntry[] = [];

  for (const command of GLOBAL_COMMANDS) {
    if (command.available && !command.available(ctx)) {
      continue;
    }
    entries.push({
      id: command.id,
      label: command.label,
      icon: command.icon,
      group: 'global',
      command,
      run: () => command.run({}, ctx),
    });
  }

  // Directly after `Global`: they act on the pane the user came from.
  for (const command of focusedBrowserCommands) {
    if (!(command.available?.(ctx) ?? true)) continue;
    entries.push({
      id: command.id,
      label: command.label,
      icon: command.icon,
      group: command.group,
      command,
      run: () => command.run({}, ctx),
    });
  }

  const worktree = ctx.activeWorktree;
  if (worktree) {
    // A whole-list discovery failure replaces the per-key descriptor rows with
    // one synthetic detail row, but never suppresses the unrelated groups below.
    if (ctx.workflowFailure) {
      entries.push(
        workflowFailureEntry({
          id: 'workflow-failure',
          label: ctx.workflowFailure.label,
          sub: ctx.workflowFailure.sub,
          content: ctx.workflowFailure.content,
        }),
      );
    } else {
      for (const descriptor of ctx.workflowDescriptors ?? []) {
        if (descriptor.ok) {
          // Hidden workflows still launch through the runtime API and CLI; only the palette omits them.
          if (descriptor.manifest.hidden) continue;
          const occupied = ctx.activeSurfaceWorkflowSummary !== undefined;
          entries.push({
            id: `workflow:${descriptor.workflowKey}`,
            label: descriptor.manifest.title,
            icon: Workflow,
            group: 'workflows',
            sub: occupied
              ? paletteCopy.workflows.disabled.occupied
              : (descriptor.manifest.description ?? descriptor.workflowKey),
            workflow: descriptor,
            ...(occupied ? { disabled: { reason: paletteCopy.workflows.disabled.occupied } } : {}),
            run: () => {},
          });
          continue;
        }

        // A broken winning package: visible, selectable, and reason-specific, but
        // never runnable. Its `diagnostic` (winner + shadowed paths) is framed in
        // the outcome panel only when the runtime supplied one.
        entries.push(
          workflowFailureEntry({
            id: `workflow:${descriptor.workflowKey}`,
            label: descriptor.workflowKey,
            sub: paletteCopy.workflows.failure.broken.sub,
            content: {
              title: paletteCopy.workflows.failure.broken.title,
              body: workflowLoadFailureReasonCopy(descriptor.reason),
              // Structural diagnostics are addressable records, so the panel lists them as the
              // runtime reported them rather than folding several problems into one sentence.
              ...(descriptor.diagnostics.length > 0
                ? {
                    diagnostic: {
                      label: paletteCopy.workflows.failure.diagnosticLabel,
                      detail: descriptor.diagnostics.map(formatStructureDiagnostic).join('\n'),
                    },
                  }
                : {}),
            },
          }),
        );
      }
    }

    // Between the workflow rows and the worktree actions: `EntryList` starts a
    // new group header wherever `group` changes and `filterEntries` preserves
    // assembly order, so this placement is what makes the section contiguous and
    // puts `Commands` between `Workflows` and `This worktree`.
    entries.push(...configuredCommandEntries(ctx));

    // `This project` sits directly above `This worktree`, targeting the active
    // worktree's project.
    const activeProject = ctx.activeProject;
    if (activeProject) {
      for (const command of projectActionCommands) {
        if (!(command.available?.(ctx) ?? true)) {
          continue;
        }
        const values = { projectId: String(activeProject.id) };
        entries.push({
          id: command.id,
          label: command.label,
          icon: command.icon,
          group: command.group,
          command,
          values,
          run: () => command.run(values, ctx),
          sub: activeProject.name,
        });
      }
    }

    const activeSurfaceTitle = ctx.activeSurface?.title;
    const activeWorktreeCommands = worktreeActionCommands.filter(
      (command) => command.available?.(ctx) ?? true,
    );
    const activeSurfaceCommands = surfaceActionCommands.filter(
      (command) => command.available?.(ctx) ?? true,
    );
    const activeSessionCommands = sessionActionCommands.filter(
      (command) => command.available?.(ctx) ?? true,
    );
    const activeEditorCommands = editorActionCommands.filter(
      (command) => command.available?.(ctx) ?? true,
    );
    const activeBrowserCommands = browserActionCommands.filter(
      (command) => command.available?.(ctx) ?? true,
    );

    for (const command of activeWorktreeCommands) {
      const values = {
        projectId: String(worktree.projectId),
        worktreeId: String(worktree.id),
      };
      entries.push({
        id: command.id,
        label: command.label,
        icon: command.icon,
        group: command.group,
        command,
        values,
        run: () => command.run(values, ctx),
        sub: worktree.title,
      });
    }

    for (const command of activeSurfaceCommands) {
      const paneTargeted = isPaneTargetedSurfaceCommand(command.id);
      const sub = paneTargeted ? (activeSurfaceTitle ?? 'active pane') : activeSurfaceTitle;
      const values = ctx.activeSurface
        ? {
            worktreeId: String(worktree.id),
            surfaceId: String(ctx.activeSurface.id),
            ...(command.id === 'rename-active-surface' ? { title: ctx.activeSurface.title } : {}),
            ...(paneTargeted && ctx.activePaneId ? { paneId: String(ctx.activePaneId) } : {}),
          }
        : { worktreeId: String(worktree.id) };
      entries.push({
        id: command.id,
        label: command.label,
        icon: command.icon,
        group: command.group,
        command,
        values,
        run: () => command.run(values, ctx),
        ...(sub ? { sub } : {}),
      });
    }

    for (const command of activeSessionCommands) {
      const values = {
        projectId: String(worktree.projectId),
        worktreeId: String(worktree.id),
      };
      entries.push({
        id: command.id,
        label: command.label,
        icon: command.icon,
        group: command.group,
        command,
        values,
        run: () => command.run(values, ctx),
        sub: command.id === 'start-agent-session' ? 'choose a harness' : 'open shell',
      });
    }

    // Its own loop rather than a fourth branch inside the session one: an editor
    // context is not a session, and the two lists have different subtitles for
    // reasons that will keep diverging.
    for (const command of activeEditorCommands) {
      const values = {
        projectId: String(worktree.projectId),
        worktreeId: String(worktree.id),
      };
      entries.push({
        id: command.id,
        label: command.label,
        icon: command.icon,
        group: command.group,
        command,
        values,
        run: () => command.run(values, ctx),
        sub: worktreeActionsCopy.openEditorHint,
      });
    }

    for (const command of activeBrowserCommands) {
      const values = {
        projectId: String(worktree.projectId),
        worktreeId: String(worktree.id),
      };
      entries.push({
        id: command.id,
        label: command.label,
        icon: command.icon,
        group: command.group,
        command,
        values,
        run: () => command.run(values, ctx),
        sub: worktreeActionsCopy.startBrowserHint,
      });
    }

    // The same recency the rail orders its stacks by, read once for this listing.
    const recency = readStackRecency(ctx.registry);
    for (const surface of worktree.surfaces) {
      entries.push({
        id: `surface:${surface.id}`,
        label: surface.title,
        stack: surfaceStack(surface, recency),
        group: 'worktree-surfaces',
        sub: 'go to surface',
        run: () =>
          activateSurface(ctx.registry, { worktreeId: worktree.id, surfaceId: surface.id }),
      });
    }
  }

  for (const project of ctx.projects) {
    for (const candidate of project.worktrees) {
      if (candidate.id === worktree?.id) {
        continue;
      }
      entries.push({
        id: `worktree:${candidate.id}`,
        label: candidate.title,
        icon: ArrowRight,
        group: 'switch-worktree',
        // The project, then the environment's path — never a ref. This list
        // names *environments*, and a folder environment has no branch, so the
        // old `?? 'detached'` fallback stated something false about it. The path
        // also tells apart identically titled environments, which several
        // folder projects produce by construction, and avoids reprinting a Git
        // branch that is already this row's own label.
        sub: `${project.name} · ${compactHomePath(candidate.path)}`,
        run: () => {
          selectWorktree(ctx.registry, project.id, candidate.id);
          restoreActivePaneFocus(ctx.registry);
        },
      });
    }
  }

  return entries;
}

function isPaneTargetedSurfaceCommand(commandId: string) {
  return (
    commandId === 'delete-active-pane' ||
    commandId === 'split-pane-right' ||
    commandId === 'split-pane-down' ||
    commandId === 'toggle-pane-interaction' ||
    commandId === 'toggle-pane-interface'
  );
}

/**
 * One structural diagnostic as a line a person can act on.
 *
 * The location is the reason these are records rather than a sentence: "which node in which graph"
 * is what turns a verification failure into something the author can go and fix.
 */
function formatStructureDiagnostic(diagnostic: WorkflowStructureDiagnosticDto): string {
  const at = [
    diagnostic.at.graphKey,
    diagnostic.at.nodeId ?? diagnostic.at.edgeId ?? diagnostic.at.outcomeId,
    diagnostic.at.field,
  ]
    .filter((part): part is string => part !== undefined)
    .join('.');
  return at.length > 0
    ? `${diagnostic.code} at ${at}: ${diagnostic.message}`
    : `${diagnostic.code}: ${diagnostic.message}`;
}
