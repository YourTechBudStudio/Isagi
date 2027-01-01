import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Exit } from 'effect';
import Fastify, { type FastifyRequest } from 'fastify';

import { serviceFreeRouteRuntime } from '../platform/http/testing.js';
import { DataDirectory } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { RuntimeConfig } from '../runtime-config/index.js';
import {
  isWebUiDocumentRequest,
  prepareWebUi,
  registerWebUi,
  renderWebUiDocument,
  WebRootUnusable,
  WebUiDocumentUnavailable,
} from './index.js';

async function unusable(webRoot: Parameters<typeof prepareWebUi>[0]) {
  const exit = await Effect.runPromiseExit(prepareWebUi(webRoot));
  assert.ok(Exit.isFailure(exit), 'expected the web root to be refused');
  const error = exit.cause.reasons.find((reason) => reason._tag === 'Fail')?.error;
  assert.ok(error instanceof WebRootUnusable);
  return error;
}

test('a web root holding a readable index.html is accepted and reloaded on each readDocument call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-web-root-'));
  try {
    writeFileSync(join(root, 'index.html'), '<!doctype html><html lang="en"><body></body></html>');
    const webUi = await Effect.runPromise(
      prepareWebUi({ value: root, source: 'flag', name: '--web-root' }),
    );
    assert.equal(webUi.root, root);
    assert.equal(
      await Effect.runPromise(webUi.readDocument('light')),
      '<!doctype html><html data-theme="light" lang="en"><body></body></html>',
    );

    writeFileSync(
      join(root, 'index.html'),
      '<!doctype html><html lang="en"><script src="./assets/index-new.js"></script></html>',
    );
    assert.equal(
      await Effect.runPromise(webUi.readDocument('light')),
      '<!doctype html><html data-theme="light" lang="en"><script src="./assets/index-new.js"></script></html>',
    );

    rmSync(join(root, 'index.html'));
    const missingExit = await Effect.runPromiseExit(webUi.readDocument('light'));
    assert.ok(Exit.isFailure(missingExit));
    const missingError = missingExit.cause.reasons.find((reason) => reason._tag === 'Fail')?.error;
    assert.ok(missingError instanceof WebUiDocumentUnavailable);
    assert.equal(missingError.root, root);
    assert.match(missingError.detail, /ENOENT/);

    writeFileSync(join(root, 'index.html'), 'no html tag');
    const brokenExit = await Effect.runPromiseExit(webUi.readDocument('light'));
    assert.ok(Exit.isFailure(brokenExit));
    const brokenError = brokenExit.cause.reasons.find((reason) => reason._tag === 'Fail')?.error;
    assert.ok(brokenError instanceof WebUiDocumentUnavailable);
    assert.match(brokenError.detail, /no <html> tag/);

    writeFileSync(join(root, 'index.html'), '<!doctype html><html><body>back</body></html>');
    assert.equal(
      await Effect.runPromise(webUi.readDocument('dark')),
      '<!doctype html><html data-theme="dark"><body>back</body></html>',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rendering sets data-theme on <html>, replacing one already there, and leaves the rest alone', () => {
  assert.equal(renderWebUiDocument('<html>x</html>', 'dark'), '<html data-theme="dark">x</html>');
  for (const tag of [
    '<html lang="en" data-theme="light">',
    '<html data-theme=\'light\' lang="en">',
    '<html DATA-THEME=light lang="en">',
  ]) {
    assert.match(
      renderWebUiDocument(`<!doctype html>${tag}<body data-theme="x"></body></html>`, 'dark'),
      /^<!doctype html><html data-theme="dark"( lang="en")?( lang="en")?><body data-theme="x"><\/body><\/html>$/,
      tag,
    );
  }
  assert.throws(() => renderWebUiDocument('<!doctype html><body></body>', 'dark'), /no <html> tag/);
});

test('no web root names the flag that fixes it', async () => {
  const error = await unusable(undefined);
  assert.equal(
    error.message,
    'This runtime was started without a web root, and every runtime serves the web UI. Pass isagi serve --web-root <directory of a built web workbench>.',
  );
});

test('a missing directory, index.html or <html> tag names the path, its source, the detail and the fix', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-web-root-'));
  try {
    const missing = join(root, 'absent');
    const fromFlag = await unusable({ value: missing, source: 'flag', name: '--web-root' });
    assert.match(
      fromFlag.message,
      new RegExp(
        `^The web root ${missing} \\(from --web-root\\) has no usable index\\.html \\(ENOENT[^)]*\\)\\. Point --web-root at a built web workbench, such as apps/web/dist after building the web app\\.$`,
      ),
    );

    const bundled = await unusable({ value: root, source: 'default', name: 'default' });
    assert.match(
      bundled.message,
      /the web root .+ \(the copy bundled with isagi\) has no usable index\.html \(ENOENT/i,
    );

    writeFileSync(join(root, 'index.html'), 'no tag');
    const untagged = await unusable({ value: root, source: 'flag', name: '--web-root' });
    assert.match(untagged.message, /index\.html has no <html> tag/);

    rmSync(join(root, 'index.html'));
    mkdirSync(join(root, 'index.html'));
    const directory = await unusable({ value: root, source: 'flag', name: '--web-root' });
    assert.match(directory.message, /index\.html is not a file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('document requests are page GETs and HEADs outside /api, /editor/ and file-extension paths', () => {
  const request = (method: string, url: string) => ({ method, url }) as FastifyRequest;
  for (const url of [
    '/',
    '/deep/path',
    '/some.dir/page',
    '/apiary',
    '/editor',
    '/devtoolsx',
    '/assets',
    '/index.html',
    '/index.html?x=/api/',
  ]) {
    assert.ok(isWebUiDocumentRequest(request('GET', url)), url);
  }
  assert.ok(isWebUiDocumentRequest(request('HEAD', '/deep')));
  for (const url of [
    '/api',
    '/api?x=1',
    '/api/v1/nope',
    '/editor/1',
    '/editor/1/x',
    '/devtools',
    '/devtools/devtools_app.html',
    '/devtools/page/ABC',
    '/assets/index-old.js',
    '/assets/index-old.css?v=1',
    '/favicon.ico',
    '/manifest.webmanifest',
    '/icon-512.png',
    '/robots.txt',
  ]) {
    assert.ok(!isWebUiDocumentRequest(request('GET', url)), url);
  }
  assert.ok(!isWebUiDocumentRequest(request('POST', '/x')));
});

test('the static routes are public to the access guard, and a route registered after them is not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-web-ui-public-'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><html></html>');
  const fastify = Fastify({ logger: false });
  const seen = new Map<string, unknown>();
  fastify.addHook('onRequest', (request, _reply, done) => {
    seen.set(request.url, request.routeOptions.config.isagiPublic);
    done();
  });
  try {
    await registerWebUi(
      fastify,
      {
        root,
        readDocument: () => Effect.succeed('<!doctype html><html></html>'),
      },
      serviceFreeRouteRuntime,
      () => 'light',
    );
    fastify.get('/api/v1/after', () => ({}));
    await fastify.inject({ method: 'GET', url: '/index.html' });
    await fastify.inject({ method: 'GET', url: '/' });
    await fastify.inject({ method: 'GET', url: '/deep/page' });
    await fastify.inject({ method: 'GET', url: '/api/v1/after' });
    assert.equal(seen.get('/index.html'), true);
    assert.equal(seen.get('/'), true);
    assert.equal(seen.get('/deep/page'), true);
    assert.equal(seen.get('/api/v1/after'), undefined);
  } finally {
    await fastify.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('per-request data-theme updates dynamically after RuntimeConfig.updateClientSettings', async () => {
  const webRoot = mkdtempSync(join(tmpdir(), 'isagi-web-ui-theme-'));
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-web-ui-config-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html lang="en"><body></body></html>');
  const fastify = Fastify({ logger: false });
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const configService = yield* RuntimeConfig;
          const webUi = yield* prepareWebUi({
            value: webRoot,
            source: 'flag',
            name: '--web-root',
          });
          yield* Effect.promise(() =>
            registerWebUi(fastify, webUi, serviceFreeRouteRuntime, () =>
              Effect.runPromise(configService.get.pipe(Effect.map((c) => c.appearance.theme))),
            ),
          );

          const before = yield* Effect.promise(() => fastify.inject({ method: 'GET', url: '/' }));
          assert.match(before.body, /<html data-theme="light" lang="en">/);

          yield* configService.updateClientSettings({ appearance: { theme: 'dark' } });

          const after = yield* Effect.promise(() => fastify.inject({ method: 'GET', url: '/' }));
          assert.match(after.body, /<html data-theme="dark" lang="en">/);
        }).pipe(
          Effect.provide(RuntimeConfig.layer),
          Effect.provideService(DataDirectory, { paths: makeTestDataDirectory(dataRoot).paths }),
        ),
      ),
    );
  } finally {
    await fastify.close();
    rmSync(webRoot, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('manifest and PWA icons are served publicly while signed out with expected content types and CSP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-web-ui-pwa-'));
  writeFileSync(join(root, 'index.html'), '<!doctype html><html></html>');
  writeFileSync(
    join(root, 'manifest.webmanifest'),
    JSON.stringify({ name: 'Isagi', display: 'standalone', start_url: '/', scope: '/' }),
  );
  // Minimal PNG signature bytes so fastify-static serves image/png by extension.
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFileSync(join(root, 'favicon-192x192.png'), pngBytes);
  writeFileSync(join(root, 'icon-512.png'), pngBytes);
  writeFileSync(join(root, 'icon-maskable-512.png'), pngBytes);

  const fastify = Fastify({ logger: false });
  const publicFlags = new Map<string, unknown>();
  fastify.addHook('onRequest', (request, _reply, done) => {
    publicFlags.set(request.url, request.routeOptions.config.isagiPublic);
    done();
  });

  try {
    await registerWebUi(
      fastify,
      {
        root,
        readDocument: () => Effect.succeed('<!doctype html><html></html>'),
      },
      serviceFreeRouteRuntime,
      () => 'dark',
    );

    const manifestRes = await fastify.inject({ method: 'GET', url: '/manifest.webmanifest' });
    assert.equal(manifestRes.statusCode, 200);
    assert.equal(publicFlags.get('/manifest.webmanifest'), true);
    assert.match(String(manifestRes.headers['content-type']), /^application\/manifest\+json/i);
    assert.match(String(manifestRes.headers['content-security-policy']), /default-src 'self'/);

    for (const iconPath of ['/favicon-192x192.png', '/icon-512.png', '/icon-maskable-512.png']) {
      const iconRes = await fastify.inject({ method: 'GET', url: iconPath });
      assert.equal(iconRes.statusCode, 200, iconPath);
      assert.equal(publicFlags.get(iconPath), true, iconPath);
      assert.match(String(iconRes.headers['content-type']), /^image\/png/i, iconPath);
      assert.match(String(iconRes.headers['content-security-policy']), /default-src 'self'/);
    }
  } finally {
    await fastify.close();
    rmSync(root, { recursive: true, force: true });
  }
});
