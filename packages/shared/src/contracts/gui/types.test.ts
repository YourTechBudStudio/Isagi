import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import {
  approvedPlanSchema,
  composerOptionGroupSchema,
  composerOptionIdSchema,
  composerOptionKeySchema,
  composerOptionToneSchema,
  optionUnavailableErrorSchema,
  questionItemSchema,
  sessionSettingsSchema,
  updateGuiSettingsInputSchema,
} from '../index.js';

test('composer option key and id schemas enforce bounds and pattern', () => {
  assert.equal(Schema.decodeUnknownSync(composerOptionKeySchema)('approvalMode'), 'approvalMode');
  assert.equal(Schema.decodeUnknownSync(composerOptionKeySchema)('agent2'), 'agent2');
  assert.throws(() => Schema.decodeUnknownSync(composerOptionKeySchema)(''));
  assert.throws(() => Schema.decodeUnknownSync(composerOptionKeySchema)('ApprovalMode'));
  assert.throws(() => Schema.decodeUnknownSync(composerOptionKeySchema)('approval_mode'));
  assert.throws(() => Schema.decodeUnknownSync(composerOptionKeySchema)('a'.repeat(65)));

  assert.equal(Schema.decodeUnknownSync(composerOptionIdSchema)('build'), 'build');
  assert.equal(Schema.decodeUnknownSync(composerOptionIdSchema)('auto-edit'), 'auto-edit');
  assert.equal(Schema.decodeUnknownSync(composerOptionIdSchema)('a'.repeat(128)), 'a'.repeat(128));
  assert.throws(() => Schema.decodeUnknownSync(composerOptionIdSchema)(''));
  assert.throws(() => Schema.decodeUnknownSync(composerOptionIdSchema)('a'.repeat(129)));
});

test('composerOptionGroupSchema, sessionSettingsSchema, and optionUnavailableErrorSchema decode open options and neutral tone', () => {
  assert.equal(Schema.decodeUnknownSync(composerOptionToneSchema)('neutral'), 'neutral');

  const group = Schema.decodeUnknownSync(composerOptionGroupSchema)({
    key: 'agent',
    widget: 'picker',
    label: 'Agent',
    applies: 'now',
    rememberLastUsed: false,
    options: [
      {
        id: 'build',
        label: 'Build',
        description: 'Default coding agent',
        tone: 'neutral',
        applies: 'now',
        isHarnessDefault: true,
        available: true,
        disabledReason: null,
      },
    ],
  });
  assert.equal(group.key, 'agent');
  assert.equal(group.options[0]?.tone, 'neutral');

  const settings = Schema.decodeUnknownSync(sessionSettingsSchema)({
    model: 'anthropic/claude-sonnet-4',
    effort: null,
    options: { agent: 'build' },
    effectiveOptions: { agent: 'build' },
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  });
  assert.deepEqual(settings.options, { agent: 'build' });

  const patch = Schema.decodeUnknownSync(updateGuiSettingsInputSchema)({
    options: { approvalMode: 'auto-edit' },
  });
  assert.deepEqual(patch.options, { approvalMode: 'auto-edit' });

  const plan = Schema.decodeUnknownSync(approvedPlanSchema)({
    title: 'Plan',
    markdown: '# Steps',
    version: 1,
    nativeSessionId: 'sess-1',
    buildMode: 'custom-mode',
    approvedAt: 1_700_000_000_000,
  });
  assert.equal(plan.buildMode, 'custom-mode');

  const err = Schema.decodeUnknownSync(optionUnavailableErrorSchema)({
    code: 'option_unavailable',
    status: 409,
    message: 'Option unavailable',
    requestId: 'req-1',
    data: { key: 'agent' },
  });
  assert.equal(err.data.key, 'agent');
});

test('questionItemSchema decodes legacy payloads, new optional fields, and ignores unknown extra keys', () => {
  const legacy = Schema.decodeUnknownSync(questionItemSchema)({
    id: 'q1',
    tabLabel: 'Target',
    question: 'Which target?',
    multiSelect: false,
    allowCustomAnswer: false,
    isSecret: false,
    options: [],
  });
  assert.equal(legacy.id, 'q1');
  assert.equal(legacy.multiline, undefined);
  assert.equal(legacy.allowEmpty, undefined);
  assert.equal(legacy.visibleWhen, undefined);

  const extended = Schema.decodeUnknownSync(questionItemSchema)({
    id: 'q2',
    tabLabel: 'Notes',
    question: 'Enter details',
    multiSelect: false,
    allowCustomAnswer: false,
    isSecret: false,
    options: [],
    multiline: true,
    allowEmpty: true,
    placeholder: 'Type here…',
    defaultValue: 'Initial',
    visibleWhen: [{ questionId: 'q1', op: 'eq', value: 'yes' }],
    futureUnknownKey: 'should-be-ignored',
  });
  assert.equal(extended.multiline, true);
  assert.equal(extended.allowEmpty, true);
  assert.equal(extended.placeholder, 'Type here…');
  assert.equal(extended.defaultValue, 'Initial');
  assert.deepEqual(extended.visibleWhen, [{ questionId: 'q1', op: 'eq', value: 'yes' }]);
  assert.equal('futureUnknownKey' in extended, false);
});
