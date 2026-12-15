import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { normalizeSkills } from './shared.js';

describe('normalizeSkills', () => {
  test('trims names, strips leading slashes, drops empties, and deduplicates case-insensitively', () => {
    const normalized = normalizeSkills([
      { name: '  /plan ', description: '  Plan carefully  ' },
      { name: 'Plan', description: 'Duplicate plan' },
      { name: '   ', description: 'Empty' },
      { name: '///', description: 'Slashes only' },
      { name: 'fix-bug', description: 'Fix a bug', argumentHint: '<desc>' },
      { name: '/FIX-BUG', description: 'Duplicate fix-bug' },
    ]);

    assert.deepEqual(normalized, [
      { name: 'plan', description: 'Plan carefully' },
      { name: 'fix-bug', description: 'Fix a bug', argumentHint: '<desc>' },
    ]);
  });

  test('preserves extra fields on generic skill records', () => {
    const normalized = normalizeSkills([
      { name: '/review', description: 'User review', path: '/user/review/SKILL.md' },
      { name: 'Review', description: 'Project review', path: '/project/review/SKILL.md' },
    ]);

    assert.deepEqual(normalized, [
      { name: 'review', description: 'User review', path: '/user/review/SKILL.md' },
    ]);
  });
});
