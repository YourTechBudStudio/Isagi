# 0014-runtime-streamed-browser-architecture

status: accepted
date: 2026-12-30
amended: 2026-12-31 (multiplayer control and pane-scoped CDP proxy); 2027-01-01 (sixty frames a second and GPU rendering)

## Decision

The runtime owns one lazily started headless Chromium process backed by a single persistent profile (`browsers/profiles/default/`), hosting one independent headless window per live browser page (durable browser panes, ephemeral sidebar previews and user-triggered popups).

Every client — including the local Electron desktop app and remote web clients — renders browser pages by streaming viewport frames from the runtime and sending input and page-bridge replies back. Isagi does not embed a native Electron browser view (`WebContentsView` or `<webview>`) for local use.

Page code never executes inside Electron and never receives Electron privileges or runtime credentials. Local files open directly as `file://` under ordinary browser rules, with no synthetic artifact origin and no page-to-runtime-API firewall added by Isagi.

Docked DevTools for full browser panes is served through a same-origin `/devtools/*` reverse proxy on the runtime that enforces origin admission, strips runtime credentials, replaces framing headers so only Isagi's origin can frame it, and allows WebSocket upgrades only to active full-pane targets (never browser-level or ephemeral targets).

The hosted browser is Google's pinned `chrome-headless-shell`, a reduced Chromium. The runtime adds one file it lacks, the DevTools element-highlight script, to the installed copy each time it provisions the tool. The script is vendored from full Chrome for Testing at the exact pinned version, with its license, in `apps/runtime/src/browser/inspector-overlay/`.

Durable browser panes use an in-memory, cooperative single-holder control model (`human`, `agent`, or `unclaimed`) owned by the runtime; ephemeral previews do not participate. Human control times out when idle and releases when the user leaves the pane's surface. Agent control is a shared, renewable lease without per-agent holder identities, and a human taking control immediately disconnects any active agent CDP socket.

External CDP drivers connect to a durable pane through `/api/browsers/:id/cdp` using an in-memory, pane-scoped capability token (`?token=...`) and an `Origin` guard enforced regardless of `server.auth`. The proxy isolates each connection to that pane's page, its owning tab, and their descendants, rewrites browser-level auto-attach so out-of-scope targets are never paused or resumed across panes, no-ops global download-behavior overrides, and blocks a short list of destructive or cross-pane commands rather than maintaining an allowlist.

The stream aims for sixty frames a second on a local network and for the earliest possible answer to input. Chromium's screencast always stays within a pixel budget (`session/motion-detail.ts`), because capturing, encoding, sending and decoding full-size frames is what misses the rate and delays the answer. Stills bring the page to its full 2x size as soon as it stops changing. A lone change that no input explains, such as a blinking caret, is shown only by its still, so a page at rest never blurs. Pointer moves and scrolls are sent to Chromium without waiting for each answer, and those that pile up are merged. Each viewer's connection decides how far that budget drops, and viewers sharing a page follow the most capable one. The hosted browser renders with the host's GPU on Linux and macOS, and on Linux falls back to software by itself when Chromium accepts no GPU; `ISAGI_BROWSER_GPU=off` in the runtime's environment forces software. Frames are deflated on their way to a viewer whose connection has already made the stream give up detail, and sent as they are to everyone else.

## Motivation

Keeping the browser inside the runtime gives desktop and remote clients the same live page, the same persistent login and storage state, and one implementation, while leaving a single runtime-owned Chromium for multiplayer control and agent CDP access.

Using a native Electron view locally alongside streaming remotely would split storage, double the browser implementation and diverge in behavior between local and remote sessions.

The headless shell starts faster and uses much less memory and disk than full Chrome, which would also need separate handling for popups, downloads, orphan cleanup and saved cookies. Its missing highlight script made DevTools inspect mode silently show nothing: Chromium accepts the highlight commands but paints nothing. Supplying that one script restores native highlighting without changing browsers or redrawing highlights in Isagi.

Opening local files as plain `file://` preserves ordinary browser behavior (sibling assets, reload and standard same-origin rules) without a custom origin-isolation layer that breaks multi-file pages.

Keeping control in memory avoids stale persisted locks across crashes or restarts, and a renewable agent lease survives reconnects between short scripts while still freeing a pane held by a hung agent. Cooperative locking prevents accidental collisions without adding holder-identity ceremony for local agents that already run with the user's access.

A pane-scoped capability token lets external CDP drivers authenticate over query parameters without leaking full runtime credentials or relying on `server.auth`. A short blocklist and non-waiting target isolation keep standard drivers working across upgrades without disrupting sibling panes or popup gating.

Chromium's software compositor runs on one thread and draws about four million pixels sixty times a second, so a full-size pane at 2x reached only 22 to 37, and 25 to 34 on an M4 Mac mini. No flag changed that; the GPU did, on both. Frames stay JPEG over the existing WebSocket: WebCodecs needs a secure context, which a runtime reached over plain HTTP on a local network does not have, and the rate was reached without video. Deflating a JPEG saves 10 to 33 percent on most real pages for one to five milliseconds of work, which buys frames or sharpness below about 50 Mbps and nothing on a local network.

Chromium takes about 8 ms per million pixels to hand over a frame after drawing it: 125 ms for a 2560x1300 pane at 2x, against 54 ms within the budget. None of its flags shortened that, so the first picture after a click has to be a smaller one.

## Consequences

- Local desktop browsing trades native-view immediacy, audio and native date/color pickers for desktop/remote parity and one runtime-owned browser state. This can be revisited if local streaming latency or missing native capabilities become unacceptable.
- Because Isagi adds no page-to-runtime-API barrier and the runtime admits `Origin: null` when `server.auth` is disabled, a local HTML file opened in the browser can reach the runtime API while authentication is off. Tightening unauthenticated runtime API access is separate from the browser boundary.
- Only the runtime's own Chromium process touches `browsers/profiles/default/`; graceful shutdown is required so persistent cookies and storage flush cleanly across restarts.
- Future browser capabilities (such as CLI discovery, multiplayer control and agent CDP access) build against the runtime's browser boundary rather than embedding client-side browser engines.
- The installed shell differs from its pinned download by that one resource. The download is still verified against its checksum before the script is added.
- Every Chromium version bump must refresh the script, because its resource id changes between releases. Run `pnpm -C apps/runtime refresh:inspector-overlay <resources.pak>` with that file from full Chrome for Testing at the new version, then `pnpm -C apps/runtime test:chromium`. A unit test fails when the script and browser versions differ; only the Chromium suite proves highlights are painted.
- Other features the headless shell omits, such as the PDF viewer, remain unavailable. Moving to full Chrome can be revisited if those gaps matter.
- Cooperative control and a short CDP command blocklist prevent accidental cross-pane interference rather than containing a hostile local process: an unlisted browser-wide command can still affect the shared Chromium instance, and clearing cookies or storage affects sibling panes sharing `browsers/profiles/default/`.
- Agents cannot override Chromium's global download directory via CDP, and control state does not survive runtime restarts (restored panes start unclaimed).
- Pages from the web reach the host's GPU driver, as they do in any desktop browser, and all panes share one GPU process. The runtime logs which renderer Chromium chose ("Chromium is rendering").
- A page with a small endless animation, such as a spinner, streams within the motion budget for as long as it runs, so a large pane is slightly softer than at rest.
- Hosts without a usable GPU stay below sixty frames a second on panes larger than about 1280x800. Launching Chromium at 1x instead of 2x would fix that at the cost of text sharpness.
- `pnpm -C apps/runtime exec node --import tsx scripts/bench-browser-stream.mts` measures the whole path over a simulated link; run it before and after changing the stream.
