import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Effect, Tracer } from 'effect';

import { ToolDownloadFailed, ToolInstallIo, ToolInstallIoError } from '../install-io.js';

function withTemporaryDirectory<A>(use: (directory: string) => Promise<A>) {
  const directory = mkdtempSync(path.join(tmpdir(), 'isagi-tool-install-io-'));
  return use(directory).finally(() => rmSync(directory, { recursive: true, force: true }));
}

test('a download the server refuses carries its status and the URL it asked for', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not here');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/tool.tar.gz`;
  try {
    await withTemporaryDirectory(async (directory) => {
      const failure = await Effect.runPromise(
        Effect.scoped(
          Effect.flip(
            ToolInstallIo.use((io) =>
              io.downloadTo({ url, destination: path.join(directory, 'artifact') }),
            ).pipe(Effect.provide(ToolInstallIo.layer)),
          ),
        ),
      );
      assert.ok(failure instanceof ToolInstallIoError);
      assert.equal(failure.operation, 'download');
      assert.equal(failure.status, 404);
      assert.ok(failure.cause instanceof ToolDownloadFailed);
      assert.equal(failure.cause.url, url);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('extracting an archive tar cannot read fails with tar’s own bounded output', async () => {
  await withTemporaryDirectory(async (directory) => {
    const archive = path.join(directory, 'artifact');
    // Starts with gzip magic bytes (1f 8b) so format detection invokes real `tar -xzf`.
    writeFileSync(archive, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]));
    const failure = await Effect.runPromise(
      Effect.scoped(
        Effect.flip(
          ToolInstallIo.use((io) =>
            io.extractArchive({ archive, into: directory, stripComponents: 1 }),
          ).pipe(Effect.provide(ToolInstallIo.layer)),
        ),
      ),
    );
    assert.equal(failure.operation, 'extract');
    assert.equal(failure.status, null);
    // The wording is tar's and differs between bsdtar and GNU tar; that it is present and bounded is the contract.
    assert.ok(failure.output !== null && failure.output.length > 0);
    assert.ok(Buffer.byteLength(failure.output) <= 2_048);
  });
});

test('every member runs under a span named for it', async () => {
  const spans: string[] = [];
  const recordingTracer = Tracer.make({
    span(options) {
      spans.push(options.name);
      return Tracer.nativeTracer.span(options);
    },
  });
  await withTemporaryDirectory(async (directory) => {
    const executable = path.join(directory, 'sample-tool');
    writeFileSync(executable, '#!/bin/sh\n');
    chmodSync(executable, 0o755);
    await Effect.runPromise(
      Effect.scoped(
        ToolInstallIo.use((io) => io.assertExecutable(executable)).pipe(
          Effect.provide(ToolInstallIo.layer),
          Effect.withTracer(recordingTracer),
        ),
      ),
    );
  });
  assert.deepEqual(
    spans.filter((name) => name.startsWith('ToolInstallIo.')),
    ['ToolInstallIo.assertExecutable'],
  );
});
