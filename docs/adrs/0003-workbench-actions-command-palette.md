# 0003-workbench-actions-command-palette

status: accepted
date: 2026-06-12
amended: 2026-11-22 (one keymap owns app shortcuts); 2026-12-14 (Escape interrupts active chat); 2026-12-15 (Escape in the GUI chat composer interrupts when unclaimed); 2026-12-15 (GUI rewind Escape/arrow/Enter exception scoped to the active pane composer while the rewind strip is open)

## Decision

Workbench-level frontend actions should be modeled as command palette commands first. Mouse, keyboard, rail, pane, and other chrome affordances should invoke those commands instead of each surface reimplementing its own action workflow.

A command owns the frontend action orchestration for its product intent: resolving the active target, collecting arguments, showing confirmation, calling runtime mutations, handling warnings/errors, invalidating server-state queries, and preserving or updating frontend selection where appropriate.

UI affordances may still provide local entry points, but they should be thin triggers:

- a rail context-menu item can select the clicked surface, then open `Rename active surface` or `Delete active surface`
- a pane delete button can focus the pane, then open/run `Delete active pane`
- a keyboard shortcut can dispatch the same active-pane command
- command palette entries remain directly available for keyboard-first users

Commands should target explicit runtime identifiers once invoked. They must not ask the runtime to infer operational targets from persisted active context. Frontend active selection may be used only to choose the intended command target before calling the runtime API.

App keyboard shortcuts have one owner: the keymap in `apps/web/src/lib/shortcuts`. Each entry maps a chord (`Mod+K`, where `Mod` is Cmd on macOS and Ctrl elsewhere) to a command id, and components bind to it rather than registering ad-hoc global listeners. Each entry declares whether it takes priority over focused surfaces or yields to them: priority entries intercept keys before terminals, editors, or text inputs see them, while yielding entries defer when a focused surface or editable target claims the key. Only the command palette shortcut takes priority today, because it is how a user gets anywhere from anywhere, whereas other app chords either conflict with shells and editors or act destructively on a live pane. One deliberate exception applies to `interrupt-active-chat` (`Escape`, bubble phase): because clicking a GUI chat pane routes focus to its composer, `Escape` in the active pane's own composer interrupts a busy turn unless a component-local Escape handler or IME composition claims the key — even when a draft is typed — while every other editable text field in the app continues to yield. A second narrow exception applies to GUI chat rewind (`rewind-active-chat`, `rewind-step-*`, `rewind-confirm`): when the active pane is idle with no overlay open, double-`Escape` in the pane's own composer or non-editable pane surface opens the docked rewind strip, and while that strip is open (and no slash menu or overlay is open), arrow keys step targets and `Enter` confirms from the composer or a non-interactive pane surface before the composer sees the key, while every other editable field, open slash menu, focused button, link, or menu item continues to yield.

Same-origin embedded documents, such as the Code Server editor frame, feed the same keymap: the pane attaches each loaded document as a shortcut source. A source dispatches priority entries only, and only for trusted (user-generated) key events, so a script inside the embedded document can neither trigger an app command nor reach the yielding shortcuts.

This ADR applies to workbench/product actions, not every UI event. Local component state, form typing, transient hover/focus behavior, and tiny presentational toggles do not need command palette entries unless they represent a reusable workbench action.

## Motivation

Isagi has several equivalent ways to perform the same workbench action: command palette, keyboard shortcuts, rail chrome, pane controls, and future context menus. If each path implements its own confirmation, mutation, copy, cache refresh, and warning behavior, destructive and operational actions will drift.

Centralizing these actions through commands gives each product intent one frontend workflow while preserving multiple input methods. It also keeps keyboard access first-class: adding a mouse affordance should not create an action that keyboard users cannot reach.

## Consequences

- New workbench actions should usually start as command definitions, even when the first visible entry point is a button or context menu.
- UI controls that trigger workbench actions should select/focus their intended target if needed, then dispatch/open the command.
- Confirmation and argument collection should live in the command workflow or command-owned UI, not separately in every caller.
- Runtime mutations remain explicit and target ID based; commands are a frontend orchestration layer, not a runtime source of truth.
- Shared copy for command-owned confirmations, warnings, and errors belongs in the web copy layer.
- Commands may be hidden from the palette when unavailable, but still reused by shortcuts or local affordances when they can establish the same target.
- A new app shortcut is a keymap entry, not a listener. It yields unless there is a reason for it to beat every focused surface; giving an entry priority takes its chord away from shells, the editor and text fields.
- The palette's priority has a cost users can see. In the editor pane, Ctrl+K (Cmd+K on macOS) no longer starts VS Code's chord shortcuts (Ctrl+K Ctrl+S, Ctrl+K Ctrl+C and the rest); users can remap those inside Code Server. In terminal and agent panes, the shell never receives ^K, readline's kill-line.
- Chords match their modifiers exactly, so the palette's `Mod+K` does not take `Mod+Shift+K` (VS Code's delete line) or `Mod+Alt+K`.
- Embedded documents nested inside the editor frame, such as Code Server webviews (markdown preview, extension panels), are not shortcut sources, and some are cross-origin; Mod+K does not reach the app while focus is inside one.

## Notes

Component-local keys such as Escape-to-dismiss handlers and terminal copy/paste belong to their components and are not app shortcuts.
