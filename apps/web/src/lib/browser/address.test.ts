import assert from 'node:assert/strict';
import test from 'node:test';

import { addressParts, editableAddress, isPathAddress } from './address.js';

test('an address at rest hides only http:// and emphasizes the host', () => {
  assert.deepEqual(addressParts('http://localhost:5173/cart?id=1#top'), {
    before: '',
    emphasis: 'localhost:5173',
    after: '/cart?id=1#top',
  });
  assert.deepEqual(addressParts('https://example.com/'), {
    before: 'https://',
    emphasis: 'example.com',
    after: '/',
  });
  assert.equal(addressParts('about:blank').emphasis, 'about:blank');
  assert.equal(addressParts('not a url').emphasis, 'not a url');
});

test('a file reads as its plain path, and everything else stays the full URL', () => {
  const file = 'file:///Users/me/my%20site/index.html?mode=a#part';
  assert.equal(editableAddress(file), '/Users/me/my site/index.html');
  assert.deepEqual(addressParts(file), {
    before: '',
    emphasis: '/Users/me/my site/index.html',
    after: '',
  });
  assert.equal(editableAddress('http://example.com/'), 'http://example.com/');
  // A stray percent sign cannot be decoded; the URL is still something to show.
  assert.equal(editableAddress('file:///tmp/100%'), 'file:///tmp/100%');
});

test('only text that names a file on the runtime’s machine is a path', () => {
  assert.ok(isPathAddress('/tmp/a'));
  assert.ok(isPathAddress('~/site'));
  assert.ok(!isPathAddress('localhost:3000/a'));
  assert.ok(!isPathAddress('~'));
});
