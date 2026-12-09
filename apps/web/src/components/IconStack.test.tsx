import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { StackItem } from '../lib/workspace/surface-presentation.js';
import { AttentionDot } from './AttentionDot.js';
import { cardMotion, stackPose } from './icon-stack-geometry.js';
import { IconStack } from './IconStack.js';
import { ToolIconTile } from './ToolIcons.js';

const cards = (markup: string) => [...markup.matchAll(/data-tool="([a-z_]+)" data-depth="(\d)"/g)];

const items = (...tools: StackItem['tool'][]): StackItem[] =>
  tools.map((tool, index) => ({ id: index + 1, tool }));

describe('ToolIconTile', () => {
  it('names its tool and draws on the tile tokens rather than a theme', () => {
    const markup = renderToStaticMarkup(<ToolIconTile tool="code_server" />);
    assert.match(markup, /aria-label="code-server"/);
    assert.match(markup, /var\(--tile-bg\)/);
    assert.match(markup, /text-\(--tile-ink\)/);
  });

  it('keeps back cards opaque and dims only the glyph', () => {
    const back = renderToStaticMarkup(<ToolIconTile tool="claude" depth={2} decorative />);
    assert.match(back, /var\(--tile-bg-back2\)/);
    assert.match(back, /opacity:0\.5/);
    // The card itself never fades: translucency is what made back cards bleed.
    assert.doesNotMatch(back, /data-depth="2"[^>]*opacity/);
    assert.match(back, /aria-hidden="true"/);
  });

  it('draws Codex in its coloured gradient, not the monochrome mark', () => {
    const markup = renderToStaticMarkup(<ToolIconTile tool="codex" />);
    assert.match(markup, /stop-color="#B1A7FF"/);
    assert.match(markup, /stop-color="#3941FF"/);
    assert.match(markup, /fill="url\(#codex-/);
  });

  it('gives every Codex and Antigravity instance its own SVG ids', () => {
    const markup = renderToStaticMarkup(
      <>
        <ToolIconTile tool="codex" />
        <ToolIconTile tool="codex" />
        <ToolIconTile tool="antigravity" />
        <ToolIconTile tool="antigravity" />
      </>,
    );
    const ids = [...markup.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(ids.length >= 4);
    assert.equal(new Set(ids).size, ids.length, `duplicate SVG ids: ${ids.join(', ')}`);
    // Each reference points at an id defined in the same markup.
    for (const [, ref] of markup.matchAll(/url\(#([^)]+)\)/g)) {
      assert.ok(ids.includes(ref), `dangling reference ${ref}`);
    }
  });

  it('draws the terminal as a monochrome prompt from tile ink, with no hex of its own', () => {
    const markup = renderToStaticMarkup(<ToolIconTile tool="terminal" />);
    assert.match(markup, /text-\(--tile-ink\)/);
    assert.match(markup, /stroke="currentColor"/);
    assert.doesNotMatch(markup, /#[0-9a-fA-F]{6}/);
  });
});

describe('IconStack', () => {
  it('shows the dashed empty tile when a surface has no panes', () => {
    const markup = renderToStaticMarkup(<IconStack items={[]} />);
    assert.match(markup, /data-tool="empty"/);
    assert.match(markup, /border-dashed/);
    assert.match(markup, /aria-label="No sessions"/);
  });

  it('centres a single tile', () => {
    const markup = renderToStaticMarkup(<IconStack items={items('claude')} />);
    assert.deepEqual(
      cards(markup).map((match) => match[1]),
      ['claude'],
    );
    assert.match(markup, /translate\(0px, 0px\) scale\(1\) rotate\(0deg\)/);
  });

  it('fans two and three tiles by depth, front first', () => {
    const two = cards(renderToStaticMarkup(<IconStack items={items('codex', 'terminal')} />));
    assert.deepEqual(
      two.map((match) => [match[1], match[2]]),
      [
        ['codex', '0'],
        ['terminal', '1'],
      ],
    );

    const three = renderToStaticMarkup(
      <IconStack items={items('pi', 'opencode', 'antigravity')} />,
    );
    assert.deepEqual(
      cards(three).map((match) => match[2]),
      ['0', '1', '2'],
    );
    assert.match(three, /translate\(5px, -3\.5px\) scale\(0\.8\) rotate\(13deg\)/);
  });

  it('caps at three tiles with no count badge', () => {
    const markup = renderToStaticMarkup(
      <IconStack items={items('claude', 'codex', 'pi', 'opencode', 'terminal')} />,
    );
    assert.equal(cards(markup).length, 3);
    assert.match(markup, /data-icon-stack="3"/);
    assert.doesNotMatch(markup, /\+\d/);
  });

  it('keeps duplicate tools as separate cards', () => {
    const markup = renderToStaticMarkup(<IconStack items={items('claude', 'claude')} />);
    assert.deepEqual(
      cards(markup).map((match) => match[1]),
      ['claude', 'claude'],
    );
  });

  it('wears a corner badge, with a cutout, only when something is happening', () => {
    const idle = renderToStaticMarkup(
      <IconStack items={items('claude')} attention="idle" showAttentionBadge />,
    );
    assert.doesNotMatch(idle, /data-attention-badge/);
    assert.doesNotMatch(idle, /mask-image/);

    const working = renderToStaticMarkup(
      <IconStack items={items('claude')} attention="working" showAttentionBadge />,
    );
    assert.match(working, /data-attention-badge="working"/);
    assert.match(working, /aria-label="Working"/);
    assert.match(working, /mask-image:radial-gradient/);
  });

  it('leaves the badge off when the row owns attention elsewhere', () => {
    const markup = renderToStaticMarkup(<IconStack items={items('claude')} attention="error" />);
    assert.doesNotMatch(markup, /data-attention-badge/);
  });
});

describe('AttentionDot', () => {
  it('stays visible inline when idle, but the badge hides', () => {
    assert.match(renderToStaticMarkup(<AttentionDot state="idle" />), /aria-label="Idle"/);
    assert.equal(renderToStaticMarkup(<AttentionDot state="idle" variant="badge" />), '');
  });
});

describe('Crisp Spring Settle', () => {
  it('lifts the promoted card past its pose and settles it back', () => {
    const motion = cardMotion(2, [1, 2, 3], [2, 1, 3]);
    assert.equal(motion?.role, 'promoted');
    assert.equal(motion?.durationMs, 820);
    const transforms = motion!.keyframes.map((frame) => String(frame.transform));
    assert.match(transforms[1]!, /scale\(1\.07\)/);
    assert.match(transforms[2]!, /scale\(0\.985\)/);
    assert.match(transforms.at(-1)!, /scale\(1\)/);
  });

  it('dips the displaced card into the back', () => {
    const motion = cardMotion(1, [1, 2, 3], [2, 1, 3]);
    assert.equal(motion?.role, 'demoted');
    assert.ok(motion!.durationMs < 820);
  });

  it('leaves a card that kept its place alone', () => {
    assert.equal(cardMotion(3, [1, 2, 3], [2, 1, 3]), null);
  });

  it('re-seats a lone card that becomes the front of a fan', () => {
    const motion = cardMotion(1, [1], [1, 2]);
    assert.equal(motion?.role, 'reseated');
    assert.equal(cardMotion(2, [1], [1, 2])?.role, 'entering');
    assert.deepEqual(stackPose(0, 1), { x: 0, y: 0, scale: 1, rotate: 0, z: 3 });
  });
});
