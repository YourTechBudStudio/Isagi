import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { resolveDocsTarget, type ApprovedHostEnvironment } from './docs-targets.js';

const target = (environment: ApprovedHostEnvironment, xdgConfigSegments?: readonly string[]) =>
  resolveDocsTarget({
    harness: 'claude',
    environment,
    configuredRoot: 'OPENCODE_CONFIG_DIR',
    xdgConfigSegments,
    defaultSegments: ['.config', 'tool'],
    targetSegments: ['skills', 'isagi-docs'],
  });

test('with XDG segments: configured root, then XDG_CONFIG_HOME, then HOME, then missing', () => {
  const all = { OPENCODE_CONFIG_DIR: '/configured', XDG_CONFIG_HOME: '/xdg', HOME: '/home' };
  const segments = ['tool'];
  assert.deepEqual(target(all, segments), {
    _tag: 'Resolved',
    path: join('/configured', 'skills', 'isagi-docs'),
  });
  assert.deepEqual(target({ XDG_CONFIG_HOME: '/xdg', HOME: '/home' }, segments), {
    _tag: 'Resolved',
    path: join('/xdg', 'tool', 'skills', 'isagi-docs'),
  });
  assert.deepEqual(target({ HOME: '/home' }, segments), {
    _tag: 'Resolved',
    path: join('/home', '.config', 'tool', 'skills', 'isagi-docs'),
  });
  assert.deepEqual(target({}, segments), {
    _tag: 'MissingEnvironmentRoot',
    harness: 'claude',
    required: 'HOME',
  });
});

test('without XDG segments, XDG_CONFIG_HOME is not consulted', () => {
  assert.deepEqual(target({ XDG_CONFIG_HOME: '/xdg', HOME: '/home' }), {
    _tag: 'Resolved',
    path: join('/home', '.config', 'tool', 'skills', 'isagi-docs'),
  });
  assert.deepEqual(target({ XDG_CONFIG_HOME: '/xdg' }), {
    _tag: 'MissingEnvironmentRoot',
    harness: 'claude',
    required: 'HOME',
  });
});
