import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { BROWSER_STREAM_CLOSE_CODES } from '@isagi/shared/contracts';

import { browserCopy, runtimeErrorCopy } from '../../copy/index.js';
import {
  createBrowserStreamClient,
  type BrowserStreamAgentCursorMessage,
} from '../../lib/browser/stream-client.js';
import { AppStateProvider } from '../../lib/state/AppStateProvider.js';
import { makeTestRegistry } from '../../lib/state/testing.js';
import { AgentCursorOverlay } from './AgentCursorOverlay.js';
import { BrowserView } from './BrowserView.js';
import { classifyBrowserTextareaKey, resolveBrowserKeyDispatch } from './input-keys.js';

describe('classifyBrowserTextareaKey', () => {
  const baseKey = {
    key: 'a',
    code: 'KeyA',
    keyCode: 65,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
  };

  it('exempts paste chords so native DOM paste runs on the hidden textarea', () => {
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'v', code: 'KeyV', keyCode: 86, metaKey: true },
        { isMac: true, isDesktop: false },
      ),
      'exempt',
    );
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'v', code: 'KeyV', keyCode: 86, ctrlKey: true },
        { isMac: false, isDesktop: false },
      ),
      'exempt',
    );
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'Insert', code: 'Insert', keyCode: 45, shiftKey: true },
        { isMac: false, isDesktop: false },
      ),
      'exempt',
    );
  });

  it('exempts Electron DevTools chords only when running in desktop host', () => {
    const macChord = {
      ...baseKey,
      key: 'i',
      code: 'KeyI',
      keyCode: 73,
      metaKey: true,
      altKey: true,
    };
    assert.equal(classifyBrowserTextareaKey(macChord, { isMac: true, isDesktop: true }), 'exempt');
    assert.equal(
      classifyBrowserTextareaKey(macChord, { isMac: true, isDesktop: false }),
      'forward',
    );

    const linuxChord = {
      ...baseKey,
      key: 'I',
      code: 'KeyI',
      keyCode: 73,
      ctrlKey: true,
      shiftKey: true,
    };
    assert.equal(
      classifyBrowserTextareaKey(linuxChord, { isMac: false, isDesktop: true }),
      'exempt',
    );
    assert.equal(
      classifyBrowserTextareaKey(linuxChord, { isMac: false, isDesktop: false }),
      'forward',
    );
  });

  it('exempts macOS Quit, Hide, Hide Others, and Minimize chords on macOS', () => {
    for (const chord of [
      { key: 'q', code: 'KeyQ', keyCode: 81, metaKey: true },
      { key: 'h', code: 'KeyH', keyCode: 72, metaKey: true },
      { key: 'h', code: 'KeyH', keyCode: 72, metaKey: true, altKey: true },
      { key: 'm', code: 'KeyM', keyCode: 77, metaKey: true },
    ]) {
      assert.equal(
        classifyBrowserTextareaKey({ ...baseKey, ...chord }, { isMac: true, isDesktop: true }),
        'exempt',
      );
    }
  });

  it('swallows Mod+W, blurs on Shift+Escape, ignores IME, and forwards copy/cut with preventDefault', () => {
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'w', code: 'KeyW', keyCode: 87, metaKey: true },
        { isMac: true, isDesktop: true },
      ),
      'swallow_close_window',
    );
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'Escape', code: 'Escape', keyCode: 27, shiftKey: true },
        { isMac: true, isDesktop: false },
      ),
      'blur_escape',
    );
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, isComposing: true },
        { isMac: true, isDesktop: false },
      ),
      'ignore_ime',
    );
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'Process', keyCode: 229 },
        { isMac: true, isDesktop: false },
      ),
      'ignore_ime',
    );
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'c', code: 'KeyC', keyCode: 67, metaKey: true },
        { isMac: true, isDesktop: false },
      ),
      'forward_copy_cut',
    );
    assert.equal(
      classifyBrowserTextareaKey(
        { ...baseKey, key: 'x', code: 'KeyX', keyCode: 88, ctrlKey: true },
        { isMac: false, isDesktop: false },
      ),
      'forward_copy_cut',
    );
  });
});

describe('BrowserView markup states', () => {
  it('renders the calm blank state copy and mono aside when url is null', (t) => {
    const registry = makeTestRegistry();
    t.after(() => registry.dispose());
    const html = renderToStaticMarkup(
      <AppStateProvider registry={registry}>
        <BrowserView targetId="durable:1" initialUrl={null} />
      </AppStateProvider>,
    );
    assert.ok(html.includes(browserCopy.blank.body));
    assert.ok(html.includes(browserCopy.blank.aside));
    assert.ok(html.includes('data-browser-input="true"'));
  });

  it('renders inline host-setup recovery with missing libraries and framed diagnostic', (t) => {
    const registry = makeTestRegistry();
    t.after(() => registry.dispose());
    const html = renderToStaticMarkup(
      <AppStateProvider registry={registry}>
        <BrowserView
          targetId="durable:1"
          failure={{
            code: 'browser_host_setup_required',
            reason: 'missing_libraries',
            missingLibraries: ['libnss3.so', 'libgbm.so.1'],
            diagnostic: 'error while loading shared libraries: libnss3.so',
          }}
        />
      </AppStateProvider>,
    );
    assert.ok(html.includes(browserCopy.failure.missingLibraries.title));
    assert.ok(html.includes('libnss3.so'));
    assert.ok(html.includes('libgbm.so.1'));
    assert.ok(html.includes('error while loading shared libraries: libnss3.so'));
    assert.ok(html.includes(browserCopy.actions.retry));
  });

  it('renders inline crash recovery with Restart action', (t) => {
    const registry = makeTestRegistry();
    t.after(() => registry.dispose());
    const html = renderToStaticMarkup(
      <AppStateProvider registry={registry}>
        <BrowserView
          targetId="durable:1"
          statusOverride="crashed"
          failure={{
            code: 'chromium_crashed',
            reason: 'chromium_crashed',
            missingLibraries: [],
            diagnostic: 'Chromium exited unexpectedly.',
          }}
        />
      </AppStateProvider>,
    );
    assert.ok(html.includes(browserCopy.failure.chromiumCrashed.title));
    assert.ok(html.includes(browserCopy.actions.restart));
  });

  it('renders inline navigation failure with diagnostic errorText and Retry action', (t) => {
    const registry = makeTestRegistry();
    t.after(() => registry.dispose());
    const html = renderToStaticMarkup(
      <AppStateProvider registry={registry}>
        <BrowserView
          targetId="durable:1"
          initialUrl="http://localhost:3000/"
          navigationError={{
            url: 'http://localhost:3000/',
            errorText: 'net::ERR_CONNECTION_REFUSED',
          }}
          onRetryNavigation={() => {}}
        />
      </AppStateProvider>,
    );
    assert.ok(html.includes('Couldn&#x27;t connect to that address.'));
    assert.ok(html.includes('net::ERR_CONNECTION_REFUSED'));
    assert.ok(html.includes(browserCopy.actions.retry));
  });
});

describe('resolveBrowserKeyDispatch (AltGr and macOS Option)', () => {
  it('preserves characters typed with AltGr on non-macOS and strips Alt/Ctrl modifiers', () => {
    const res = resolveBrowserKeyDispatch(
      {
        key: '@',
        altKey: true,
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        getModifierState: (m) => m === 'AltGraph',
      },
      { isMac: false },
    );
    assert.deepEqual(res, { text: '@', modifiers: 0 });
  });

  it('preserves characters typed with Option on macOS and strips Alt modifier', () => {
    const res = resolveBrowserKeyDispatch(
      {
        key: '€',
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: true,
      },
      { isMac: true },
    );
    assert.deepEqual(res, { text: '€', modifiers: 8 });
  });

  it('does not attach printable text for Cmd/Ctrl shortcuts', () => {
    const res = resolveBrowserKeyDispatch(
      {
        key: 'a',
        altKey: false,
        ctrlKey: false,
        metaKey: true,
        shiftKey: false,
      },
      { isMac: true },
    );
    assert.deepEqual(res, { text: undefined, modifiers: 4 });
  });
});

describe('createBrowserStreamClient dispose', () => {
  it('says it is leaving before it closes, and only when asked to', async () => {
    for (const leave of [true, false]) {
      const log: string[] = [];
      const listeners = new Map<string, (event: unknown) => void>();
      const socket = {
        readyState: 1,
        binaryType: 'arraybuffer',
        send: (data: string) => log.push(data),
        close: () => log.push('close'),
        addEventListener: (type: string, listener: (event: unknown) => void) =>
          listeners.set(type, listener),
      };
      const original = globalThis.WebSocket;
      globalThis.WebSocket = { OPEN: 1, CLOSED: 3 } as unknown as typeof WebSocket;
      try {
        const client = createBrowserStreamClient({
          resolveUrl: () => Promise.resolve('ws://fake'),
          webSocketFactory: () => socket as unknown as WebSocket,
          onFrame: () => {},
          onState: () => {},
          onClipboard: () => {},
          onError: () => {},
          onTargetGone: () => {},
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        listeners.get('open')?.({});
        client.dispose({ leave });
      } finally {
        globalThis.WebSocket = original;
      }
      assert.deepEqual(log, leave ? ['{"type":"leave"}', 'close'] : ['close']);
    }
  });
});

describe('browser API error copy', () => {
  it('maps browser_rejected reasons to specific web-owned sentences', () => {
    for (const [reason, expectedSubstring] of [
      ['file_not_found', "couldn't find that file"],
      ['scheme_not_allowed', 'Only http, https, and file'],
      ['invalid_url', 'valid URL or file path'],
      ['target_not_found', 'no longer open'],
    ] as const) {
      const text = runtimeErrorCopy.fromApiError({
        code: 'browser_rejected',
        status: 400,
        message: 'raw runtime message',
        requestId: 'req-1',
        data: { reason },
      });
      assert.ok(
        text.includes(expectedSubstring),
        `expected reason ${reason} copy to include "${expectedSubstring}", got "${text}"`,
      );
    }
  });
});

describe('createBrowserStreamClient', () => {
  it('acks 0-byte latency probes without painting, paints frames, handles pause/resume, and stops on 4404/4410', async () => {
    type Listener = (event: unknown) => void;
    class FakeWebSocket {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 1;
      binaryType = 'arraybuffer';
      readonly sent: string[] = [];
      readonly listeners = new Map<string, Set<Listener>>();
      constructor(readonly url: string) {}
      addEventListener(type: string, listener: Listener) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(listener);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = 3;
      }
      emit(type: string, event: unknown) {
        for (const fn of this.listeners.get(type) ?? []) fn(event);
      }
    }

    const originalWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;

    try {
      const sockets: FakeWebSocket[] = [];
      let frames = 0;
      const clipboard: string[] = [];
      let gone = 0;

      const client = createBrowserStreamClient({
        resolveUrl: async () => 'ws://127.0.0.1:9999/api/v1/browser/targets/durable:1/stream',
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        onFrame: () => {
          frames += 1;
        },
        onState: () => {},
        onClipboard: (text) => clipboard.push(text),
        onError: () => {},
        onTargetGone: () => {
          gone += 1;
        },
      });

      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sockets.length, 1);
      const ws = sockets[0]!;
      ws.emit('open', {});

      // 0-byte latency probe -> acked, no frame painted
      ws.emit('message', { data: new ArrayBuffer(0) });
      assert.equal(frames, 0);
      assert.deepEqual(ws.sent, [JSON.stringify({ type: 'ack' })]);

      // Non-empty JPEG frame -> painted and acked
      ws.emit('message', { data: new Uint8Array([0xff, 0xd8, 1]).buffer });
      assert.equal(frames, 1);
      assert.equal(ws.sent.length, 2);

      // Clipboard push
      ws.emit('message', { data: JSON.stringify({ type: 'clipboard', text: 'copied!' }) });
      assert.deepEqual(clipboard, ['copied!']);

      // Pause & resume
      client.setPaused(true);
      client.setPaused(false);
      assert.ok(ws.sent.includes(JSON.stringify({ type: 'pause' })));
      assert.ok(ws.sent.includes(JSON.stringify({ type: 'resume' })));

      // The page returned and this socket is known to be dead: closed and replaced without a wait,
      // and a socket opened since is left alone.
      client.loseConnection(Date.now() + 1);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sockets.length, 2);
      client.loseConnection(0);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sockets.length, 2);
      // A close still waits out its retry, unless the page returns.
      sockets[1]!.emit('close', { code: 1006 });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sockets.length, 2);
      client.skipRetryWait();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sockets.length, 3);

      // 4404 target_closed -> fires onTargetGone and does not reconnect
      sockets[2]!.emit('close', { code: BROWSER_STREAM_CLOSE_CODES.TARGET_CLOSED });
      assert.equal(gone, 1);

      client.dispose();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWs;
    }
  });
});

describe('AgentCursorOverlay', () => {
  const cursor = {
    type: 'agentCursor',
    visible: true,
    x: 640,
    y: 600,
    action: 'move',
    button: null,
    clickSeq: 3,
  } as const;
  const viewport = { width: 1280, height: 2400 };
  const box = { width: 128, height: 240 };
  const render = (over: Partial<BrowserStreamAgentCursorMessage> | null) =>
    renderToStaticMarkup(
      <AgentCursorOverlay cursor={over && { ...cursor, ...over }} viewport={viewport} box={box} />,
    );

  it('maps the page’s coordinates onto the drawn box', () => {
    assert.match(render({}), /translateX\(64px\) translateY\(60px\)/);
  });

  it('draws one ring for a left or middle press, two for a right one, none for an old press', () => {
    const rings = (html: string) => html.match(/data-browser-agent-click/g)?.length ?? 0;
    assert.equal(rings(render({ action: 'down', button: 'left' })), 1);
    assert.equal(rings(render({ action: 'down', button: 'middle' })), 1);
    assert.equal(rings(render({ action: 'down', button: 'right' })), 2);
    assert.equal(rings(render({})), 0);
  });

  it('draws nothing while hidden or while no agent drives', () => {
    assert.equal(render({ visible: false }), '');
    assert.equal(render(null), '');
  });
});
