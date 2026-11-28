import assert from 'node:assert/strict';
import test from 'node:test';

import {
  configuredServerPort,
  exitCodeForResult,
  isLoopbackUrl,
  signalExitCode,
} from './policy.mjs';

test('configured server port reads only server.port from a dev config', () => {
  const config = [
    'fluidcast:',
    '  speech:',
    '    port: 9999',
    'server:',
    '  host: 127.0.0.1',
    '  port: 11299 # behind tailscale serve',
    '  allowedHosts:',
    '    - example.ts.net',
  ].join('\n');
  assert.equal(configuredServerPort(config), 11299);
  assert.equal(configuredServerPort('server:\r\n  port: "8080"\r\n'), 8080);
  for (const text of [
    '',
    'appearance:\n  theme: dark\n',
    'fluidcast:\n  port: 9999\n',
    'server:\n  host: 127.0.0.1\n',
    'server:\n  port: 0\n',
    'server:\n  port: 70000\n',
    'server:\n  port: env.PORT\n',
    '# server:\n#   port: 11299\n',
    'server:\n#  port: 11299\n',
  ]) {
    assert.equal(configuredServerPort(text), undefined, JSON.stringify(text));
  }
});

test('loopback validation accepts semantic IPv4 and IPv6 loopback URLs', () => {
  for (const value of ['http://127.0.0.1:4173/', 'http://127.12.4.8:9', 'http://[::1]:4173/']) {
    assert.equal(isLoopbackUrl(value), true, value);
  }
  for (const value of [
    'http://0.0.0.0:4173/',
    'http://192.168.1.2:4173/',
    'http://user@127.0.0.1:4173/',
    'not a URL',
  ]) {
    assert.equal(isLoopbackUrl(value), false, value);
  }
});

test('exit selection preserves codes and maps only known signals', () => {
  assert.equal(exitCodeForResult({ code: 0, signal: null }), 0);
  assert.equal(exitCodeForResult({ code: 23, signal: null }), 23);
  assert.equal(exitCodeForResult({ code: null, signal: 'SIGTERM' }), signalExitCode('SIGTERM'));
  assert.equal(exitCodeForResult({ code: null, signal: 'NOT_A_SIGNAL' }), 1);
  assert.equal(exitCodeForResult({ code: null, signal: null }), 1);
});
