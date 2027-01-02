import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { Effect, Layer } from 'effect';

import {
  apiBasePath,
  guiArtifactMaxBytes,
  guiArtifactProbeMaxCandidates,
  type ArtifactDescriptorWire,
} from '@isagi/shared/contracts';

import { AgentSessionService } from '../../environment/index.js';
import { AgentSessionError } from '../../environment/testing.js';
import type { LiveSdkSession } from '../../harnesses/index.js';
import { makeFakeLiveSdkSession } from '../../harnesses/testing.js';
import { withApiServer } from '../../platform/http/testing.js';
import { DataDirectory } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { registerGuiRoutes } from './api.js';
import { probeGuiArtifacts, readGuiArtifact } from './artifacts.js';

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(handler);
  await new Promise<void>((resolveReady) => {
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

test('probeGuiArtifacts resolves relative, absolute, home, file://, and symlink paths while skipping invalid candidates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-artifacts-local-'));
  const worktreeDir = join(root, 'repo');
  const homeDir = join(root, 'home');
  const externalDir = join(root, 'outside');
  try {
    mkdirSync(join(worktreeDir, 'docs'), { recursive: true });
    mkdirSync(join(worktreeDir, 'dir.md'), { recursive: true });
    mkdirSync(join(homeDir, 'notes'), { recursive: true });
    mkdirSync(externalDir, { recursive: true });

    const planPath = join(worktreeDir, 'docs', 'plan.md');
    const htmlPath = join(worktreeDir, 'docs', 'demo.HTM');
    const homeDocPath = join(homeDir, 'notes', 'summary.md');
    const spacedPath = join(externalDir, 'my report.html');
    const codePath = join(worktreeDir, 'docs', 'index.ts');
    const symlinkPath = join(worktreeDir, 'docs', 'alias.md');

    writeFileSync(planPath, '# Plan\n', 'utf8');
    writeFileSync(htmlPath, '<h1>Demo</h1>', 'utf8');
    writeFileSync(homeDocPath, '# Home\n', 'utf8');
    writeFileSync(spacedPath, '<p>Spaced</p>', 'utf8');
    writeFileSync(codePath, 'export const x = 1;\n', 'utf8');
    symlinkSync(planPath, symlinkPath);

    const fileUrl = pathToFileURL(spacedPath).toString();
    assert(fileUrl.includes('%20'));

    const matches = await Effect.runPromise(
      probeGuiArtifacts({
        cwd: worktreeDir,
        homeDir,
        candidates: [
          'docs/plan.md',
          './docs/plan.md',
          'docs/alias.md',
          'docs/demo.HTM',
          '~/notes/summary.md',
          fileUrl,
          'docs/missing.md',
          'dir.md',
          'docs/index.ts',
          'javascript:alert(1)',
          'data:text/html,<h1>hi</h1>',
          'ftp://example.com/a.html',
          '',
        ],
      }),
    );

    const byCandidate = new Map(matches.map((entry) => [entry.candidate, entry.artifact]));
    assert.equal(matches.length, 6);

    const canonicalPlan = realpathSync(planPath);
    assert.deepEqual(byCandidate.get('docs/plan.md'), {
      key: canonicalPlan,
      source: 'file',
      format: 'markdown',
      name: 'plan.md',
      displayPath: 'docs/plan.md',
      location: canonicalPlan,
    });
    assert.equal(byCandidate.get('./docs/plan.md')?.key, canonicalPlan);
    assert.equal(byCandidate.get('docs/alias.md')?.key, canonicalPlan);

    assert.equal(byCandidate.get('docs/demo.HTM')?.format, 'html');
    assert.equal(byCandidate.get('docs/demo.HTM')?.displayPath, 'docs/demo.HTM');

    assert.equal(byCandidate.get('~/notes/summary.md')?.displayPath, '~/notes/summary.md');
    assert.equal(byCandidate.get('~/notes/summary.md')?.format, 'markdown');

    assert.equal(byCandidate.get(fileUrl)?.name, 'my report.html');
    assert.equal(byCandidate.get(fileUrl)?.format, 'html');
    assert.equal(byCandidate.get(fileUrl)?.key, realpathSync(spacedPath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('probeGuiArtifacts handles URL HEAD, broad GET fallback, non-HTML/404 rejection, and loopback timeout/closed-port fallback', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'isagi-artifacts-url-'));
  try {
    const closedServer = createNetServer();
    await new Promise<void>((resolveReady) => closedServer.listen(0, '127.0.0.1', resolveReady));
    const closedAddress = closedServer.address();
    assert(closedAddress && typeof closedAddress === 'object');
    const closedPort = closedAddress.port;
    await new Promise<void>((resolveClose) => closedServer.close(() => resolveClose()));

    await withHttpServer(
      (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/page.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(req.method === 'HEAD' ? undefined : '<h1>Hello</h1>');
          return;
        }
        if (url.pathname === '/readme.md') {
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
          res.end(req.method === 'HEAD' ? undefined : '# Readme');
          return;
        }
        if (url.pathname === '/get-only') {
          if (req.method === 'HEAD') {
            res.writeHead(405, { allow: 'GET' });
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<p>Fallback</p>');
          return;
        }
        if (url.pathname === '/not-implemented') {
          if (req.method === 'HEAD') {
            res.writeHead(501);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/markdown' });
          res.end('# 501 Fallback');
          return;
        }
        if (url.pathname === '/head-404') {
          if (req.method === 'HEAD') {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<p>HEAD 404 Fallback</p>');
          return;
        }
        if (url.pathname === '/head-no-ct') {
          if (req.method === 'HEAD') {
            res.writeHead(200);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<p>HEAD Missing Content-Type Fallback</p>');
          return;
        }
        if (url.pathname === '/data.json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        if (url.pathname === '/image.png') {
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end();
          return;
        }
        if (url.pathname === '/missing') {
          res.writeHead(404, { 'content-type': 'text/html' });
          res.end('<h1>Not Found</h1>');
          return;
        }
        if (url.pathname === '/slow') {
          // Intentionally never respond so the probe timeout is exercised without racing a timer.
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl) => {
        const closedUrl = `http://localhost:${closedPort}/preview`;
        const matches = await Effect.runPromise(
          probeGuiArtifacts({
            cwd,
            probeTimeoutMs: 500,
            candidates: [
              `${baseUrl}/page.html?tab=1#section`,
              `${baseUrl}/readme.md`,
              `${baseUrl}/get-only`,
              `${baseUrl}/not-implemented`,
              `${baseUrl}/head-404`,
              `${baseUrl}/head-no-ct`,
              `${baseUrl}/data.json`,
              `${baseUrl}/image.png`,
              `${baseUrl}/missing`,
              `${baseUrl}/slow`,
              closedUrl,
            ],
          }),
        );

        const byCandidate = new Map(matches.map((entry) => [entry.candidate, entry]));
        assert.equal(matches.length, 8);

        const page = byCandidate.get(`${baseUrl}/page.html?tab=1#section`)?.artifact;
        assert(page);
        assert.equal(byCandidate.get(`${baseUrl}/page.html?tab=1#section`)?.unconfirmed, undefined);
        assert.equal(page.source, 'url');
        assert.equal(page.format, 'html');
        assert.equal(page.key, `${baseUrl}/page.html?tab=1`);
        assert.equal(page.location, `${baseUrl}/page.html?tab=1`);
        assert.equal(page.name, 'page.html');

        const readme = byCandidate.get(`${baseUrl}/readme.md`)?.artifact;
        assert.equal(readme?.format, 'markdown');
        assert.equal(readme?.name, 'readme.md');

        const getOnly = byCandidate.get(`${baseUrl}/get-only`)?.artifact;
        assert.equal(getOnly?.format, 'html');
        assert.equal(getOnly?.name, 'get-only');

        const notImplemented = byCandidate.get(`${baseUrl}/not-implemented`)?.artifact;
        assert.equal(notImplemented?.format, 'markdown');
        assert.equal(notImplemented?.name, 'not-implemented');

        assert.equal(byCandidate.get(`${baseUrl}/head-404`)?.artifact.format, 'html');
        assert.equal(byCandidate.get(`${baseUrl}/head-no-ct`)?.artifact.format, 'html');

        // Live loopback non-artifact and 404 responses are still rejected.
        assert.equal(byCandidate.get(`${baseUrl}/data.json`), undefined);
        assert.equal(byCandidate.get(`${baseUrl}/image.png`), undefined);
        assert.equal(byCandidate.get(`${baseUrl}/missing`), undefined);

        // Timed-out and unreachable loopback URLs fall back to unconfirmed html browser artifacts.
        const slowMatch = byCandidate.get(`${baseUrl}/slow`);
        assert.equal(slowMatch?.artifact.format, 'html');
        assert.equal(slowMatch?.unconfirmed, true);
        const closedMatch = byCandidate.get(closedUrl);
        assert.equal(closedMatch?.artifact.format, 'html');
        assert.equal(closedMatch?.artifact.source, 'url');
        assert.equal(closedMatch?.unconfirmed, true);
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('readGuiArtifact reads local files and URLs, enforcing size caps and structured errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-artifacts-read-'));
  try {
    const mdPath = join(dir, 'doc.md');
    const bigPath = join(dir, 'big.html');
    const tsPath = join(dir, 'secret.ts');
    writeFileSync(mdPath, '# Hello\nWorld\n', 'utf8');
    writeFileSync(bigPath, 'a'.repeat(1_024), 'utf8');
    writeFileSync(tsPath, 'export const secret = 1;\n', 'utf8');

    const localOk = await Effect.runPromise(
      readGuiArtifact({ key: mdPath, source: 'file', maxBytes: 512 }),
    );
    assert.deepEqual(localOk, {
      content: '# Hello\nWorld\n',
      format: 'markdown',
      byteSize: Buffer.byteLength('# Hello\nWorld\n', 'utf8'),
    });

    const tooLarge = await Effect.runPromise(
      Effect.flip(readGuiArtifact({ key: bigPath, source: 'file', maxBytes: 512 })),
    );
    assert.equal(tooLarge.detail.code, 'artifact_too_large');
    assert.equal(tooLarge.detail.maxBytes, 512);

    const unsupported = await Effect.runPromise(
      Effect.flip(readGuiArtifact({ key: tsPath, source: 'file' })),
    );
    assert.equal(unsupported.detail.code, 'artifact_unreadable');
    assert.equal(unsupported.detail.reason, 'unsupported_format');

    const relativeRejected = await Effect.runPromise(
      Effect.flip(readGuiArtifact({ key: 'docs/plan.md', source: 'file' })),
    );
    assert.equal(relativeRejected.detail.code, 'artifact_unreadable');
    assert.equal(relativeRejected.detail.reason, 'unsupported_format');

    unlinkSync(mdPath);
    const missing = await Effect.runPromise(
      Effect.flip(readGuiArtifact({ key: mdPath, source: 'file' })),
    );
    assert.equal(missing.detail.code, 'artifact_not_found');

    await withHttpServer(
      (req, res) => {
        if (req.url === '/ok.html') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<h1>URL</h1>');
          return;
        }
        if (req.url === '/chunked-large') {
          res.writeHead(200, { 'content-type': 'text/markdown' });
          res.write('x'.repeat(300));
          res.write('y'.repeat(300));
          res.end();
          return;
        }
        if (req.url === '/gone') {
          res.writeHead(404, { 'content-type': 'text/html' });
          res.end('not found');
          return;
        }
        if (req.url === '/json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"a":1}');
          return;
        }
        if (req.url === '/slow-read') {
          // Intentionally never respond so fetchTimeoutMs always fires without racing a timer.
          return;
        }
        res.writeHead(500);
        res.end();
      },
      async (baseUrl) => {
        const urlOk = await Effect.runPromise(
          readGuiArtifact({ key: `${baseUrl}/ok.html`, source: 'url', maxBytes: 512 }),
        );
        assert.deepEqual(urlOk, {
          content: '<h1>URL</h1>',
          format: 'html',
          byteSize: 12,
        });

        const urlLarge = await Effect.runPromise(
          Effect.flip(
            readGuiArtifact({ key: `${baseUrl}/chunked-large`, source: 'url', maxBytes: 512 }),
          ),
        );
        assert.equal(urlLarge.detail.code, 'artifact_too_large');
        assert.equal(urlLarge.detail.maxBytes, 512);

        const urlMissing = await Effect.runPromise(
          Effect.flip(readGuiArtifact({ key: `${baseUrl}/gone`, source: 'url' })),
        );
        assert.equal(urlMissing.detail.code, 'artifact_not_found');

        const urlUnsupported = await Effect.runPromise(
          Effect.flip(readGuiArtifact({ key: `${baseUrl}/json`, source: 'url' })),
        );
        assert.equal(urlUnsupported.detail.code, 'artifact_unreadable');
        assert.equal(urlUnsupported.detail.reason, 'unsupported_format');

        const urlTimeout = await Effect.runPromise(
          Effect.flip(
            readGuiArtifact({
              key: `${baseUrl}/slow-read`,
              source: 'url',
              fetchTimeoutMs: 100,
            }),
          ),
        );
        assert.equal(urlTimeout.detail.code, 'artifact_unreadable');
        assert.equal(urlTimeout.detail.reason, 'timeout');
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GUI artifact HTTP routes serve probe, read, and open with contract errors and live-session ownership', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-artifacts-routes-'));
  const dataRoot = join(root, 'data');
  const worktreeDir = join(root, 'repo');
  mkdirSync(join(worktreeDir, 'docs'), { recursive: true });
  const docPath = join(worktreeDir, 'docs', 'guide.md');
  writeFileSync(docPath, '# Guide\n', 'utf8');

  let liveSession: LiveSdkSession | null = null;

  const layer = Layer.mergeAll(
    Layer.mock(AgentSessionService)({
      get: (id) =>
        id === 1
          ? Effect.succeed({
              id: 1,
              worktreeId: 1,
              harness: 'claude',
              cwd: worktreeDir,
              interfaceMode: 'gui',
              marker: { status: 'valid', diagnostic: null },
              resumeHint: { _tag: 'fresh' },
              nativeSessionIdForDiagnostics: null,
              activePtyProcessId: null,
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
              lastSeenAt: null,
              activePtyProcess: null,
            })
          : Effect.fail(new AgentSessionError('session_not_found', `Session ${id} not found.`)),
      requireGuiSession: (id) =>
        liveSession
          ? Effect.succeed(liveSession)
          : Effect.fail(
              new AgentSessionError('gui_session_not_live', `Session ${id} is not live.`),
            ),
    }),
    Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot)),
  );

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const openedArtifactsPath = join(dataRoot, 'opened-artifacts.json');
          const fake = yield* makeFakeLiveSdkSession({
            executionId: 'exec-1',
            harness: 'claude',
            sessionId: 'native-a',
            openedArtifactsPath,
          });

          yield* Effect.promise(() =>
            withApiServer(
              layer,
              (fastify, runtime) => registerGuiRoutes(fastify, runtime),
              async (app) => {
                // Probe and read succeed even when no live GUI session is running.
                const probeRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/probe`,
                  payload: { candidates: ['docs/guide.md', 'docs/nope.md'] },
                });
                assert.equal(probeRes.statusCode, 200);
                const probed = probeRes.json().data as {
                  readonly artifacts: readonly {
                    readonly candidate: string;
                    readonly artifact: ArtifactDescriptorWire;
                  }[];
                };
                assert.equal(probed.artifacts.length, 1);
                const artifact = probed.artifacts[0]!.artifact;
                assert.equal(artifact.displayPath, 'docs/guide.md');

                // Exceeding 64-candidate batch limit returns 400 validation error.
                const overCapRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/probe`,
                  payload: {
                    candidates: Array.from(
                      { length: guiArtifactProbeMaxCandidates + 1 },
                      (_, i) => `f-${i}.md`,
                    ),
                  },
                });
                assert.equal(overCapRes.statusCode, 400);

                const readRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/read`,
                  payload: { key: artifact.key, source: 'file' },
                });
                assert.equal(readRes.statusCode, 200);
                assert.deepEqual(readRes.json().data, {
                  content: '# Guide\n',
                  format: 'markdown',
                  byteSize: 8,
                });

                // Open endpoint requires a live GUI session.
                const notLiveRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/open`,
                  payload: { artifact },
                });
                assert.equal(notLiveRes.statusCode, 409);
                assert.equal(notLiveRes.json().error.code, 'gui_session_not_live');

                // Start live session and test open delegates to live session without exposing nativeSessionId.
                liveSession = fake.session;
                const openRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/open`,
                  payload: { artifact },
                });
                assert.equal(openRes.statusCode, 200);
                assert.equal('nativeSessionId' in openRes.json().data, false);
                assert.equal(openRes.json().data.artifacts.length, 1);
                assert.equal(openRes.json().data.artifacts[0].key, artifact.key);

                // Live session snapshot now carries the opened artifact.
                const snap = await Effect.runPromise(fake.session.snapshot);
                assert.equal(snap.openedArtifacts?.length, 1);
                assert.equal(snap.openedArtifacts?.[0]?.key, artifact.key);

                // Missing file after deletion returns 404 artifact_not_found.
                unlinkSync(docPath);
                const missingRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/read`,
                  payload: { key: artifact.key, source: 'file' },
                });
                assert.equal(missingRes.statusCode, 404);
                assert.equal(missingRes.json().error.code, 'artifact_not_found');

                // Oversized file returns 413 artifact_too_large with maxBytes.
                const hugePath = join(worktreeDir, 'docs', 'huge.md');
                writeFileSync(hugePath, Buffer.alloc(guiArtifactMaxBytes + 1, 0x61));
                const tooLargeRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/read`,
                  payload: { key: hugePath, source: 'file' },
                });
                assert.equal(tooLargeRes.statusCode, 413);
                assert.equal(tooLargeRes.json().error.code, 'artifact_too_large');
                assert.equal(tooLargeRes.json().error.data.maxBytes, guiArtifactMaxBytes);

                // Unsupported format returns 422 artifact_unreadable with reason.
                const unsupportedRes = await app.inject({
                  method: 'POST',
                  url: `${apiBasePath}/agent-sessions/1/gui/artifacts/read`,
                  payload: { key: join(worktreeDir, 'docs', 'index.ts'), source: 'file' },
                });
                assert.equal(unsupportedRes.statusCode, 422);
                assert.equal(unsupportedRes.json().error.code, 'artifact_unreadable');
                assert.deepEqual(unsupportedRes.json().error.data, {
                  reason: 'unsupported_format',
                });
              },
            ),
          );
        }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
