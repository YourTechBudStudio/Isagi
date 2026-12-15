import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { emptyDraft, readyAttachment, type ChatDraft } from '../../lib/chat/draft-store.js';
import { deliveryFor, sendMode } from './composer-logic.js';
import { GlowingDeck, type GlowingDeckProps } from './GlowingDeck.js';

const noop = () => undefined;

const render = (overrides: Partial<GlowingDeckProps> = {}) =>
  renderToStaticMarkup(
    <GlowingDeck
      harnessName="Claude"
      skills={[]}
      supportsSteer
      supportsInterrupt={false}
      supportsImages
      planSupported
      busy={false}
      waiting={null}
      plan={false}
      draft={emptyDraft}
      onDraft={noop}
      onSend={noop}
      onInterrupt={noop}
      onLocalCommand={noop}
      onAddFiles={noop}
      onRemoveAttachment={noop}
      sweep={0}
      controls={null}
      {...overrides}
    />,
  );

describe('sendMode', () => {
  test('follows the agent and the prompt waiting on the user', () => {
    const base = { waiting: null, busy: false, supportsSteer: true, queueHeld: false } as const;
    assert.equal(sendMode(base), 'send');
    assert.equal(sendMode({ ...base, busy: true }), 'steer');
    assert.equal(sendMode({ ...base, busy: true, queueHeld: true }), 'queue');
    assert.equal(sendMode({ ...base, busy: true, supportsSteer: false }), 'queue');
    assert.equal(sendMode({ ...base, busy: true, waiting: 'approval' }), 'skip');
    // Typing over a plan is feedback for it, not a skip.
    assert.equal(sendMode({ ...base, busy: true, waiting: 'plan' }), 'steer');
  });

  test('skip lands in the turn it interrupts', () => {
    assert.deepEqual(deliveryFor('skip', true), { delivery: 'steer', skipActivePrompt: true });
    assert.deepEqual(deliveryFor('skip', false), { delivery: 'queue', skipActivePrompt: true });
    assert.deepEqual(deliveryFor('send', true), { delivery: 'send', skipActivePrompt: false });
  });
});

describe('GlowingDeck', () => {
  test('placeholders follow the agent', () => {
    assert.match(render(), /Ask Claude, or type \/ to stack skills…/);
    assert.match(render({ plan: true }), /Plan with Claude; nothing runs until you approve…/);
    assert.match(render({ busy: true }), /Nudge mid-flight, or hold ⌘\/Ctrl to queue…/);
    assert.match(render({ waiting: 'approval', busy: true }), /Type to skip the approval/);
  });

  test('the slash menu lists local commands and the harness’s skills, filtered as typed', () => {
    const skills = [{ name: 'review', description: 'Review the diff' }];
    const menu = render({ skills, resumeSupported: true, draft: { ...emptyDraft, text: '/' } });
    assert.match(menu, /\/usage/);
    assert.match(menu, /\/context/);
    assert.match(menu, /\/plan/);
    assert.match(menu, /\/resume/);
    assert.match(menu, /\/review/);
    const unsupported = render({
      skills,
      resumeSupported: false,
      draft: { ...emptyDraft, text: '/' },
    });
    assert.doesNotMatch(unsupported, /\/resume/);
    const filtered = render({
      skills,
      resumeSupported: true,
      draft: { ...emptyDraft, text: '/re' },
    });
    assert.match(filtered, /\/resume/);
    assert.match(filtered, /\/review/);
    assert.doesNotMatch(filtered, /\/usage/);
    assert.doesNotMatch(render({ skills, draft: { ...emptyDraft, text: 'hello' } }), /slash-pop/);
    const withPopover = render({
      skills,
      resumeSupported: true,
      draft: { ...emptyDraft, text: '/' },
      popover: <div className="custom-resume-popover" />,
    });
    assert.match(withPopover, /custom-resume-popover/);
    assert.doesNotMatch(withPopover, /\/usage/);
  });

  test('a failed upload blocks sending until removed', () => {
    const ref = {
      id: 'a',
      filename: 'shot.png',
      mimeType: 'image/png' as const,
      byteSize: 2048,
      previewUrl: '/a',
    };
    const draft: ChatDraft = {
      ...emptyDraft,
      attachments: [{ ...readyAttachment(ref), status: 'failed' }],
    };
    assert.match(render({ draft }), /data-blocked="true"/);
  });

  test('the sweep ring fires only when sweep is positive', () => {
    assert.doesNotMatch(render(), /ring-sweep fire/);
    assert.match(render({ sweep: 2 }), /ring-sweep fire/);
  });

  test('busy with an empty draft shows Stop; typing switches to Steer', () => {
    const busyEmpty = render({ busy: true, supportsInterrupt: true, onInterrupt: noop });
    assert.match(busyEmpty, /data-mode="stop"/);
    assert.match(busyEmpty, /aria-label="Stop agent"/);

    const busyTyped = render({
      busy: true,
      supportsInterrupt: true,
      onInterrupt: noop,
      draft: { ...emptyDraft, text: 'wait' },
    });
    assert.match(busyTyped, /data-mode="steer"/);

    const noInterrupt = render({ busy: true, supportsInterrupt: false, onInterrupt: noop });
    assert.match(noInterrupt, /data-mode="steer"/);
  });
});
