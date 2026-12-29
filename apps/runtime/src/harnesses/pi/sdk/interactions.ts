/**
 * Pi `extension_ui_request` dialog mapping (`confirm`, `select`, `input`, `editor`) and
 * `extension_ui_response` formatting (`program-design.md` §3.6, D-4, X-1).
 * Pure plain TypeScript (ADR 0011).
 */
import type { DriverInteractionResponse, PendingInteraction } from '../../drivers/sdk/contract.js';
import { asString } from './json.js';
import type { PiExtensionUiResponse } from './rpc.js';

export const PI_DIALOG_TIMEOUT_BUFFER_MS = 500;

export type PiDialogMethod = 'confirm' | 'select' | 'input' | 'editor';

export interface PiPendingDialog {
  readonly id: string;
  readonly method: PiDialogMethod;
  readonly options?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ParsedPiDialogRequest {
  readonly dialog: PiPendingDialog;
  readonly interaction: PendingInteraction;
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Parses an `extension_ui_request` event into a tracked `PiPendingDialog` and wire
 * `PendingInteraction`, or returns `null` for non-dialog methods (`notify`, `setStatus`,
 * `setWidget`, `setTitle`, `set_editor_text`).
 */
export function parsePiDialogRequest(
  event: Readonly<Record<string, unknown>>,
  nowMs: number = Date.now(),
): ParsedPiDialogRequest | null {
  if (event.type !== 'extension_ui_request') return null;
  const id = asString(event.id);
  const method = asString(event.method);
  if (!id || !method) return null;

  const timeoutMs = asPositiveNumber(event.timeout);

  if (method === 'confirm') {
    const title = asString(event.title)?.trim() || 'Confirm';
    const message = asString(event.message);
    return {
      dialog: { id, method: 'confirm', timeoutMs },
      interaction: {
        kind: 'approval',
        requestId: id,
        toolName: 'Pi',
        title,
        detail: message ?? null,
        command: null,
        cwd: null,
        requestedAt: nowMs,
        options: [
          { id: 'confirm', label: 'Confirm', kind: 'allow_once', shortcutDigit: 1 },
          { id: 'decline', label: 'Decline', kind: 'deny', shortcutDigit: 2 },
        ],
      },
    };
  }

  if (method === 'select') {
    const title = asString(event.title)?.trim() || 'Select an option';
    const rawOptions = Array.isArray(event.options)
      ? event.options.filter((opt): opt is string => typeof opt === 'string')
      : [];
    return {
      dialog: { id, method: 'select', options: rawOptions, timeoutMs },
      interaction: {
        kind: 'question',
        requestId: id,
        title,
        toolUseId: null,
        requestedAt: nowMs,
        questions: [
          {
            id: 'value',
            tabLabel: title,
            question: title,
            multiSelect: false,
            allowCustomAnswer: false,
            isSecret: false,
            options: rawOptions.map((label, index) => ({
              id: String(index),
              label,
              description: null,
              recommended: false,
            })),
          },
        ],
      },
    };
  }

  if (method === 'input' || method === 'editor') {
    const title = asString(event.title)?.trim() || (method === 'editor' ? 'Edit text' : 'Input');
    const placeholder = asString(event.placeholder);
    const prefill = asString(event.prefill);
    return {
      dialog: { id, method, timeoutMs },
      interaction: {
        kind: 'question',
        requestId: id,
        title,
        toolUseId: null,
        requestedAt: nowMs,
        questions: [
          {
            id: 'value',
            tabLabel: title,
            question: title,
            multiSelect: false,
            allowCustomAnswer: false,
            isSecret: false,
            options: [],
            multiline: method === 'editor',
            allowEmpty: true,
            placeholder: placeholder ?? null,
            defaultValue: prefill ?? null,
          },
        ],
      },
    };
  }

  return null;
}

/** Formats an Isagi `DriverInteractionResponse` into Pi's `extension_ui_response` frame. */
export function formatPiDialogResponse(
  dialog: PiPendingDialog,
  response: DriverInteractionResponse,
): PiExtensionUiResponse {
  if (dialog.method === 'confirm') {
    if (response.kind === 'approval') {
      return {
        type: 'extension_ui_response',
        id: dialog.id,
        confirmed: response.optionId === 'confirm',
      };
    }
    return { type: 'extension_ui_response', id: dialog.id, cancelled: true };
  }

  if (response.kind !== 'question' || response.cancelled) {
    return { type: 'extension_ui_response', id: dialog.id, cancelled: true };
  }

  if (dialog.method === 'select') {
    const chosen = response.answers.value?.[0];
    if (chosen === undefined) {
      return { type: 'extension_ui_response', id: dialog.id, cancelled: true };
    }
    const index = Number.parseInt(chosen, 10);
    const label =
      Number.isInteger(index) && index >= 0 && dialog.options && index < dialog.options.length
        ? dialog.options[index]!
        : chosen;
    return { type: 'extension_ui_response', id: dialog.id, value: label };
  }

  // `input` / `editor`: preserve explicit `""` and multiline newlines verbatim.
  const text = response.answers.value?.[0] ?? '';
  return { type: 'extension_ui_response', id: dialog.id, value: text };
}

/** Formats an explicit cancellation `extension_ui_response` (used on skip, abort, and `editor` interrupt). */
export function formatPiDialogCancel(requestId: string): PiExtensionUiResponse {
  return { type: 'extension_ui_response', id: requestId, cancelled: true };
}
