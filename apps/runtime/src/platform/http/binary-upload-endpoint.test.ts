import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';
import Fastify from 'fastify';

import { guiBinaryUploadEndpoints } from '@isagi/shared/contracts';

import { registerBinaryUploadEndpoint } from './binary-upload-endpoint.js';
import type { RouteRuntime } from './route-runtime.js';

const testRuntime: RouteRuntime<never> = {
  runPromise: (effect, options) => Effect.runPromise(effect, options),
  runFork: (effect) => void Effect.runFork(effect),
};

const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const validWebp = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const validGif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);

function buildApp() {
  const fastify = Fastify({ logger: false });
  registerBinaryUploadEndpoint(
    fastify,
    testRuntime,
    guiBinaryUploadEndpoints.uploadAttachment,
    (request) =>
      Effect.succeed({
        id: 'att-1',
        filename: request.query.filename ?? 'upload.bin',
        mimeType: request.mediaType as 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif',
        byteSize: request.body.length,
        previewUrl: `/api/v1/agent-sessions/${request.params.agentSessionId}/gui/attachments/att-1`,
      }),
  );
  return fastify;
}

test('rejects text/plain and application/json with 400 invalid_attachment', async () => {
  const app = buildApp();
  try {
    for (const contentType of ['text/plain', 'application/json']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/agent-sessions/7/gui/attachments',
        headers: { 'content-type': contentType },
        payload: contentType === 'application/json' ? '{"a":1}' : 'hello',
      });
      assert.equal(res.statusCode, 400, contentType);
      const json = res.json();
      assert.equal(json.error.code, 'invalid_attachment');
    }
  } finally {
    await app.close();
  }
});

test('rejects 0-byte uploads and invalid magic bytes with 400 invalid_attachment', async () => {
  const app = buildApp();
  try {
    const emptyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-sessions/7/gui/attachments',
      headers: { 'content-type': 'image/png' },
      payload: Buffer.alloc(0),
    });
    assert.equal(emptyRes.statusCode, 400);
    assert.equal(emptyRes.json().error.code, 'invalid_attachment');

    const spoofedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-sessions/7/gui/attachments',
      headers: { 'content-type': 'image/png' },
      payload: Buffer.from('not a png at all'),
    });
    assert.equal(spoofedRes.statusCode, 400);
    assert.equal(spoofedRes.json().error.code, 'invalid_attachment');
  } finally {
    await app.close();
  }
});

test('maps payloads exceeding maxBytes to 413 attachment_too_large', async () => {
  const app = buildApp();
  try {
    const oversized = Buffer.alloc(guiBinaryUploadEndpoints.uploadAttachment.maxBytes + 1);
    validPng.copy(oversized);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/agent-sessions/7/gui/attachments',
      headers: { 'content-type': 'image/png' },
      payload: oversized,
    });
    assert.equal(res.statusCode, 413);
    const json = res.json();
    assert.equal(json.error.code, 'attachment_too_large');
    assert.equal(json.error.data.maxBytes, guiBinaryUploadEndpoints.uploadAttachment.maxBytes);
  } finally {
    await app.close();
  }
});

test('accepts valid PNG, JPEG, WebP, and GIF uploads', async () => {
  const app = buildApp();
  try {
    const cases = [
      { type: 'image/png', bytes: validPng, name: 'a.png' },
      { type: 'image/jpeg', bytes: validJpeg, name: 'b.jpg' },
      { type: 'image/webp', bytes: validWebp, name: 'c.webp' },
      { type: 'image/gif', bytes: validGif, name: 'd.gif' },
    ] as const;
    for (const c of cases) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/agent-sessions/7/gui/attachments?filename=${c.name}`,
        headers: { 'content-type': c.type },
        payload: c.bytes,
      });
      assert.equal(res.statusCode, 200, c.type);
      const json = res.json();
      assert.equal(json.data.mimeType, c.type);
      assert.equal(json.data.filename, c.name);
      assert.equal(json.data.byteSize, c.bytes.length);
    }
  } finally {
    await app.close();
  }
});
