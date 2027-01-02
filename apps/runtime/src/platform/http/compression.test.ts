import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';

import Fastify from 'fastify';

import { installCompression } from './compression.js';

test('large JSON is compressed for a client that accepts it; small answers, event streams and opted-out routes are not', async () => {
  const fastify = Fastify({ logger: false });
  await installCompression(fastify);
  const large = { items: Array.from({ length: 200 }, (_, id) => ({ id, name: 'worktree' })) };
  fastify.get('/large', () => large);
  fastify.get('/small', () => ({ ok: true }));
  fastify.get('/events', (_request, reply) =>
    reply.type('text/event-stream; charset=utf-8').send(Readable.from(['data: 1\n\n'])),
  );
  fastify.get('/content', { compress: false }, (_request, reply) =>
    reply.type('text/plain').send('x'.repeat(5_000)),
  );

  try {
    const get = (url: string, encoding: string | undefined = 'gzip, deflate') =>
      fastify.inject({ method: 'GET', url, headers: { 'accept-encoding': encoding } });

    const compressed = await get('/large');
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.match(String(compressed.headers.vary), /accept-encoding/i);
    assert.deepEqual(JSON.parse(gunzipSync(compressed.rawPayload).toString()), large);

    assert.equal(
      (await get('/large', 'gzip, deflate, br, zstd')).headers['content-encoding'],
      'br',
    );
    assert.deepEqual((await get('/large', 'identity')).json(), large);
    for (const url of ['/small', '/events', '/content']) {
      assert.equal((await get(url)).headers['content-encoding'], undefined, url);
    }
  } finally {
    await fastify.close();
  }
});
