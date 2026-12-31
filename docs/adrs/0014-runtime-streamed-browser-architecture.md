# 0014-runtime-streamed-browser-architecture

status: accepted
date: 2026-12-30

## Decision

The runtime owns one lazily started headless Chromium process backed by a single persistent profile (`browsers/profiles/default/`), hosting one independent headless window per live browser page (durable browser panes, ephemeral sidebar previews and user-triggered popups).

Every client — including the local Electron desktop app and remote web clients — renders browser pages by streaming viewport frames from the runtime and sending input and page-bridge replies back. Isagi does not embed a native Electron browser view (`WebContentsView` or `<webview>`) for local use.

Page code never executes inside Electron and never receives Electron privileges or runtime credentials. Local files open directly as `file://` under ordinary browser rules, with no synthetic artifact origin and no page-to-runtime-API firewall added by Isagi.

Docked DevTools for full browser panes is served through a same-origin `/devtools/*` reverse proxy on the runtime that enforces origin admission, strips runtime credentials, replaces framing headers so only Isagi's origin can frame it, and allows WebSocket upgrades only to active full-pane targets (never browser-level or ephemeral targets).

The hosted browser is Google's pinned `chrome-headless-shell`, a reduced Chromium. The runtime adds one file it lacks, the DevTools element-highlight script, to the installed copy each time it provisions the tool. The script is vendored from full Chrome for Testing at the exact pinned version, with its license, in `apps/runtime/src/browser/inspector-overlay/`.

## Motivation

Keeping the browser inside the runtime gives desktop and remote clients the same live page, the same persistent login and storage state, and one implementation, while leaving a single runtime-owned Chromium for multiplayer control and agent CDP access.

Using a native Electron view locally alongside streaming remotely would split storage, double the browser implementation and diverge in behavior between local and remote sessions.

The headless shell starts faster and uses much less memory and disk than full Chrome, which would also need separate handling for popups, downloads, orphan cleanup and saved cookies. Its missing highlight script made DevTools inspect mode silently show nothing: Chromium accepts the highlight commands but paints nothing. Supplying that one script restores native highlighting without changing browsers or redrawing highlights in Isagi.

Opening local files as plain `file://` preserves ordinary browser behavior (sibling assets, reload and standard same-origin rules) without a custom origin-isolation layer that breaks multi-file pages.

## Consequences

- Local desktop browsing trades native-view immediacy, audio and native date/color pickers for desktop/remote parity and one runtime-owned browser state. This can be revisited if local streaming latency or missing native capabilities become unacceptable.
- Because Isagi adds no page-to-runtime-API barrier and the runtime admits `Origin: null` when `server.auth` is disabled, a local HTML file opened in the browser can reach the runtime API while authentication is off. Tightening unauthenticated runtime API access is separate from the browser boundary.
- Only the runtime's own Chromium process touches `browsers/profiles/default/`; graceful shutdown is required so persistent cookies and storage flush cleanly across restarts.
- Future browser capabilities (such as CLI discovery, multiplayer control and agent CDP access) build against the runtime's browser boundary rather than embedding client-side browser engines.
- The installed shell differs from its pinned download by that one resource. The download is still verified against its checksum before the script is added.
- Every Chromium version bump must refresh the script, because its resource id changes between releases. Run `pnpm -C apps/runtime refresh:inspector-overlay <resources.pak>` with that file from full Chrome for Testing at the new version, then `pnpm -C apps/runtime test:chromium`. A unit test fails when the script and browser versions differ; only the Chromium suite proves highlights are painted.
- Other features the headless shell omits, such as the PDF viewer, remain unavailable. Moving to full Chrome can be revisited if those gaps matter.
