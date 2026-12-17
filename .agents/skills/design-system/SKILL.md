---
name: design-system
description: Isagi's visual, motion, craft, and voice design system. Use when designing, implementing, or reviewing Isagi frontend UI, product copy, documentation, READMEs, or marketing surfaces.
---

# Isagi Design System

Isagi should feel like a tool a particular developer built for themselves and cared enough to finish properly: calm around the work, unmistakable in voice, and rich in small tactile details that reward noticing.

Sources of truth in the app (look up exact values here instead of inventing or duplicating them): `apps/web/src/styles.css` for color, type, shadow, and motion tokens; `apps/web/src/lib/motion.ts` for motion curves and tactile settles; `apps/web/AGENTS.md` for web styling and copy-layer rules.

## Craft & character

Character in Isagi comes from quiet precision at the macro level paired with tactile, lovingly finished details up close.

- **Finish small objects like physical things.** Recurring miniatures—tool tiles, icon stacks, corner badges, status pills—should feel tangible: real tool identity marks, optical glyph sizing, layered depth stepping when cards stack, and clean geometric cutouts where badges overlap icons. *Anchors: `apps/web/src/components/ToolIcons.tsx` and `apps/web/src/components/IconStack.tsx`.*
- **Every craft detail earns its keep.** A micro-animation, badge cutout, or depth cue should clarify identity, state, or spatial continuity (such as an MRU stack showing which tools live in a surface and which one just took focus), never add unmotivated ornament.
- **Restraint with pulse.** Do fewer elements per surface, then execute those few to an obsessive standard—optical alignment, theme parity, and reduced-motion fallbacks. Coherence beats novelty; reuse an established house pattern before inventing a new one.

## Agent orchestrator ergonomics

- **The primary work surface is the hero.** Terminals, editors, and active panes command focus; sidebars, rails, and toolbars sit at lower contrast to frame the work.
- **Continuation is first-class.** Where the user left off and what comes next belong in the spine of the app (home surface, top of the command palette), never buried behind menus.
- **Agent activity reads calmly.** Working states breathe slowly; waiting-for-input states hold a steady soft glow. Reserve spinners for sub-second operations; anything longer communicates through ambient motion or concrete status.
- **Keyboard-first navigation.** Primary navigation, search, and workbench actions are reachable without a mouse.

## Palette

Catppuccin Macchiato (dark) and Catppuccin Latte (light), defined in `apps/web/src/styles.css`.

- **Deep canvas, sparse pastel accents.** Neutrals carry the surface; pick one or two accents per view and let them lead. Use semantic attention tokens (`working`, `waiting`, `idle`, `error`) for agent and process state rather than raw accent colors.
- **Reserve red for genuine destruction or error.** Use amber or subtle text for minor warnings, unsaved indicators, and form validation nudges.
- **Light is Latte by role.** Never hand-pick light colors or branch on theme in components; tokens map Macchiato and Latte by role in `styles.css`.
- **Third-party brand marks keep their own colors.** Tool identity marks (such as Claude, Codex, Pi, Antigravity) are the deliberate exception to the token rule so they stay instantly recognizable; monochrome marks inherit tile ink.

## Typography

- **House families:** `Sora` for display and hero headings, `Source Sans 3` for UI and body copy, `Fira Code` for code, shortcuts, and typographic whispers.
- **Decisive hierarchy.** Step sizes and weights clearly. Use small tracked uppercase overlines (`12px`, `+2%` tracking, subtle text) for quiet section labels.

## Motion

Fast start, soft landing—responsive at contact, gentle on arrival. Tokens and shared transitions live in `apps/web/src/lib/motion.ts` and `apps/web/src/styles.css`.

- **Shell and surfaces use expo-out with zero overshoot.** Use `cubic-bezier(0.16, 1, 0.3, 1)` for panels, modals, drawers, palettes, highlights, and layout transitions. Scale duration with deliberateness: micro-interactions (`80–120ms`), tooltips and dropdowns (`150–200ms`), panels and palettes (`280–350ms`), room-scale transitions (`500–800ms`).
- **Morph continuously instead of reflowing.** Expanding a palette or revealing controls should animate as one continuous surface on the expo-out curve rather than remounting.
- **Craft micro-springs are for small tactile objects only.** Small physical-feeling miniatures (icon tiles, stacked cards, active surface icon tilt) may use a single bounded settle (~5–7% lift, ~1.5–4% settle, no wobble or repeated bounce) so direct manipulation feels alive. Always snap cleanly to resting poses under `prefers-reduced-motion`. *Anchors: `CRAFT_SETTLE` and `EASE_CRAFT` in `apps/web/src/lib/motion.ts`.*
- **Choreograph sparingly.** One orchestrated entrance on a hero or view beats scattered twitching across the page.

## Layout & atmosphere

- **Pick a side: generous space or controlled density.** Avoid the timid, evenly padded middle. Airy lists and tight, information-dense views are both valid when intentional.
- **Depth over flat fills on hero and overlay surfaces.** Use soft, low-opacity layered radial pastel halos (~14% opacity) for atmosphere, optional faint grain for warmth, and diffuse layered shadows (`--shadow-soft`, `--shadow-lift`) instead of crisp drop shadows.
- **Use asymmetry and negative space deliberately.** On marketing and hero surfaces, off-axis placement, subtle overlap, and breathing room create rhythm without filling every box.

## Voice & copy

Deadpan, self-aware, conversational—the way a sharp developer writes to another developer at 11pm. Sentence-level app prose lives in `apps/web/src/copy/`.

- **State what is true; never perform delight.** Buttons and labels say plainly what they do (`Resume last session`, not "Continue your journey"). Status copy is dry and informative (`Streaming response...`, `Waiting on your input.`).
- **The mono whisper / code-as-decoration.** A low-opacity monospace aside or comment in a corner, footer, or tip bar acts as Isagi's signature (`tip: cmd+k from anywhere`, `// p.s. cmd+k works from anywhere`).
- **The self-aware aside.** Name the thing plainly, then acknowledge what it really is (`Billing & Usage — Plans, payments, the boring stuff.`).
- **The conversational empty state.** Write a real sentence with small warmth rather than a stock label (`Nothing here yet. Start a session and Isagi will remember where you left off.`).
- **Where humour lives:** 404 pages, empty states, onboarding moments, footers, palette tip bars, rare slow loading states, user-fixable error messages, marketing asides, `view source` comments, and easter eggs.
- **Where humour stays out:** primary CTAs, constantly seen working chrome (sidebars, headers, action bars), agent status lines (except the rotating thinking verbs in the Chat UI live status bar, which may be playful and non-informative since thinking content already appears in the transcript; every other status line stays plain), destructive confirmations, form validation errors, and anything a power user sees repeatedly or screenshots for a team lead.

## Anti-patterns (hard bans)

Any of these on an in-scope surface is a drift from Isagi—replace with the house pattern above:

- Inter, Roboto, Arial, or unmodified system font stacks as primary type.
- Stock template gradients (purple-on-white, cyan-to-pink) or solid flat backgrounds on hero surfaces.
- Symmetric centered card grids as the default layout.
- Spring-bouncy modals, theatrical scale animations, or any surface/panel that overshoots (bounded craft micro-springs apply only to small tactile objects).
- Loading spinners on operations longer than ~2 seconds.
- Sparkle emoji (`✨`) on AI surfaces, "AI is thinking" copy, emoji-decorated CTAs, or shouty all-caps buttons.
- Congratulatory empty states ("Welcome to Isagi!") or cutesy loading text while the user waits (except the rotating thinking verbs in the Chat UI live status bar).
- Humour in primary CTAs, destructive confirmations, validation errors, status lines (except the rotating thinking verbs in the Chat UI live status bar, where thinking content already appears in the transcript; every other status line stays plain), or everyday chrome.
- Marketing buzzwords ("empower", "unlock", "supercharge", "seamless", "delightful") anywhere.
- Six-accent rainbow palettes or rainbow tag chips.
- Crisp default drop shadows (such as `0 2px 4px rgba(0, 0, 0, 0.1)`).
