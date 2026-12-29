import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { emptyDraft, readyAttachment, type ChatDraft } from '../../lib/chat/draft-store.js';
import { computeSkillTextOffset, deliveryFor, sendMode } from './composer-logic.js';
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
      resumeSupported={false}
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

describe('computeSkillTextOffset', () => {
  test('indents the first line past a chip on row 1, wraps with multi-row chips, and drops to the next row when tight', () => {
    // Single chip on row 1 with room to its right.
    assert.deepEqual(
      computeSkillTextOffset({
        fieldWidth: 400,
        lastChipLeft: 0,
        lastChipTop: 1,
        lastChipWidth: 74,
      }),
      { textIndent: 80, paddingTop: 0 },
    );

    // Multiple chips wrapped onto row 2 (offsetTop = 25px -> rowTop = 24px).
    assert.deepEqual(
      computeSkillTextOffset({
        fieldWidth: 400,
        lastChipLeft: 0,
        lastChipTop: 25,
        lastChipWidth: 60,
      }),
      { textIndent: 66, paddingTop: 24 },
    );

    // Remaining space < MIN_INLINE_TEXT_WIDTH (48px) pushes text onto the next full-width row.
    assert.deepEqual(
      computeSkillTextOffset({
        fieldWidth: 200,
        lastChipLeft: 100,
        lastChipTop: 1,
        lastChipWidth: 60,
      }),
      { textIndent: 0, paddingTop: 24 },
    );
  });
});

describe('GlowingDeck', () => {
  test('placeholders follow the agent', () => {
    assert.match(render(), /Ask Claude, or type \/ to stack skills…/);
    assert.match(render({ plan: true }), /Plan with Claude; nothing runs until you approve…/);
    assert.match(render({ busy: true }), /Nudge mid-flight, or hold ⌘\/Ctrl to queue…/);
    assert.match(render({ waiting: 'approval', busy: true }), /Type to skip the approval/);
  });

  test('the slash menu groups commands and skills, fuzzy-filters, highlights, and caps', () => {
    const skills = [
      { name: 'review', description: 'Review the diff' },
      { name: 'create-implementation-plan', description: 'Draft a plan' },
    ];
    const menu = render({ skills, resumeSupported: true, draft: { ...emptyDraft, text: '/' } });
    assert.match(menu, /class="slash-section commands"[^>]*>Commands</);
    assert.match(menu, /class="slash-section skills"[^>]*>Skills</);
    assert.match(menu, /model/);
    assert.match(menu, /usage/);
    assert.match(menu, /context/);
    assert.match(menu, /plan/);
    assert.match(menu, /resume/);
    assert.match(menu, /delete/);
    assert.match(menu, /review/);
    assert.match(menu, /aria-selected="true"/);

    const unsupported = render({
      skills,
      resumeSupported: false,
      draft: { ...emptyDraft, text: '/' },
    });
    assert.doesNotMatch(unsupported, />resume</);

    const filtered = render({
      skills,
      resumeSupported: true,
      draft: { ...emptyDraft, text: '/re' },
    });
    assert.match(filtered, /<mark class="slash-match">re<\/mark>sume/);
    assert.match(filtered, /<mark class="slash-match">re<\/mark>view/);

    const filteredWithoutResume = render({
      skills,
      resumeSupported: false,
      draft: { ...emptyDraft, text: '/re' },
    });
    assert.match(filteredWithoutResume, /<mark class="slash-match">re<\/mark>view/);
    assert.doesNotMatch(filteredWithoutResume, /slash-section commands/);

    const fuzzy = render({ skills, draft: { ...emptyDraft, text: '/cip' } });
    assert.match(
      fuzzy,
      /<mark class="slash-match">c<\/mark>reate-<mark class="slash-match">i<\/mark>mplementation-<mark class="slash-match">p<\/mark>lan/,
    );
    assert.doesNotMatch(render({ skills, draft: { ...emptyDraft, text: 'hello' } }), /slash-pop/);
    const withPopover = render({
      skills,
      resumeSupported: true,
      draft: { ...emptyDraft, text: '/' },
      popover: <div className="custom-resume-popover" />,
    });
    assert.match(withPopover, /custom-resume-popover/);
    assert.match(withPopover, /aria-expanded="false"/);
    assert.doesNotMatch(withPopover, /aria-activedescendant=/);
    assert.doesNotMatch(withPopover, /\/usage/);
  });

  test('selected skills render inline inside the input field without a remove button', () => {
    const html = render({
      skills: [{ name: 'review', description: 'Review the diff' }],
      draft: { ...emptyDraft, text: 'check this', skills: ['/review'] },
    });
    assert.doesNotMatch(html, /class="chip-row"/);
    assert.match(
      html,
      /class="prompt-field"[\s\S]*class="skill-chip">\/review<\/span>[\s\S]*<textarea/,
    );
    assert.doesNotMatch(html, /Remove \/review/);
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
