import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatPiDialogCancel,
  formatPiDialogResponse,
  parsePiDialogRequest,
} from './interactions.js';

test('confirm dialog maps to approval interaction and formats confirmed true/false', () => {
  const parsed = parsePiDialogRequest(
    {
      type: 'extension_ui_request',
      id: 'd-confirm',
      method: 'confirm',
      title: 'Proceed?',
      message: 'Apply changes',
      timeout: 5000,
    },
    1000,
  );
  assert.ok(parsed !== null);
  assert.equal(parsed.interaction.kind, 'approval');
  assert.equal(parsed.interaction.toolName, 'Pi');
  assert.equal(parsed.interaction.command, null);
  assert.equal(parsed.interaction.cwd, null);
  assert.equal(parsed.interaction.detail, 'Apply changes');
  assert.equal(parsed.interaction.options.length, 2);

  assert.deepEqual(
    formatPiDialogResponse(parsed.dialog, { kind: 'approval', optionId: 'confirm' }),
    { type: 'extension_ui_response', id: 'd-confirm', confirmed: true },
  );
  assert.deepEqual(
    formatPiDialogResponse(parsed.dialog, { kind: 'approval', optionId: 'decline' }),
    { type: 'extension_ui_response', id: 'd-confirm', confirmed: false },
  );
  assert.deepEqual(formatPiDialogCancel('d-confirm'), {
    type: 'extension_ui_response',
    id: 'd-confirm',
    cancelled: true,
  });
});

test('select dialog maps to single-question interaction and resolves option label by index', () => {
  const parsed = parsePiDialogRequest(
    {
      type: 'extension_ui_request',
      id: 'd-select',
      method: 'select',
      title: 'Pick one',
      options: ['Alpha', 'Beta'],
    },
    1000,
  );
  assert.ok(parsed !== null);
  assert.equal(parsed.interaction.kind, 'question');
  assert.equal(parsed.interaction.questions.length, 1);
  assert.equal(parsed.interaction.questions[0]?.multiSelect, false);
  assert.equal(parsed.interaction.questions[0]?.allowCustomAnswer, false);

  assert.deepEqual(
    formatPiDialogResponse(parsed.dialog, {
      kind: 'question',
      cancelled: false,
      answers: { value: ['1'] },
    }),
    { type: 'extension_ui_response', id: 'd-select', value: 'Beta' },
  );
  assert.deepEqual(
    formatPiDialogResponse(parsed.dialog, {
      kind: 'question',
      cancelled: true,
      answers: {},
    }),
    { type: 'extension_ui_response', id: 'd-select', cancelled: true },
  );
});

test('input and editor dialogs preserve explicit empty string vs cancel and multiline newlines', () => {
  const inp = parsePiDialogRequest(
    {
      type: 'extension_ui_request',
      id: 'd-input',
      method: 'input',
      title: 'Enter name',
      placeholder: 'optional...',
    },
    1000,
  );
  assert.ok(inp !== null);
  assert.equal(inp.interaction.kind, 'question');
  assert.equal(inp.interaction.questions[0]?.multiline, false);
  assert.equal(inp.interaction.questions[0]?.allowEmpty, true);
  assert.equal(inp.interaction.questions[0]?.placeholder, 'optional...');

  // Explicit empty submit vs cancel
  assert.deepEqual(
    formatPiDialogResponse(inp.dialog, {
      kind: 'question',
      cancelled: false,
      answers: { value: [''] },
    }),
    { type: 'extension_ui_response', id: 'd-input', value: '' },
  );
  assert.deepEqual(
    formatPiDialogResponse(inp.dialog, {
      kind: 'question',
      cancelled: true,
      answers: {},
    }),
    { type: 'extension_ui_response', id: 'd-input', cancelled: true },
  );

  const ed = parsePiDialogRequest(
    {
      type: 'extension_ui_request',
      id: 'd-editor',
      method: 'editor',
      title: 'Edit body',
      prefill: 'line1\nline2',
    },
    1000,
  );
  assert.ok(ed !== null);
  assert.equal(ed.interaction.kind, 'question');
  assert.equal(ed.interaction.questions[0]?.multiline, true);
  assert.equal(ed.interaction.questions[0]?.defaultValue, 'line1\nline2');
  assert.deepEqual(
    formatPiDialogResponse(ed.dialog, {
      kind: 'question',
      cancelled: false,
      answers: { value: ['edited\nbody'] },
    }),
    { type: 'extension_ui_response', id: 'd-editor', value: 'edited\nbody' },
  );
});

test('non-dialog extension_ui_request methods return null', () => {
  assert.equal(
    parsePiDialogRequest({
      type: 'extension_ui_request',
      id: '1',
      method: 'notify',
      message: 'hi',
    }),
    null,
  );
  assert.equal(
    parsePiDialogRequest({
      type: 'extension_ui_request',
      id: '2',
      method: 'setWidget',
      widgetKey: 'subagent-async',
    }),
    null,
  );
});
