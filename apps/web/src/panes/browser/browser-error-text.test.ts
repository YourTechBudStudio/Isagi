import assert from 'node:assert/strict';
import { it } from 'node:test';

import { browserErrorText } from './browser-error-text.js';

it('copies every part of the message, and only the parts it has', () => {
  assert.equal(
    browserErrorText({
      title: 'Title.',
      body: 'Body.',
      missingLibraries: ['liba.so', 'libb.so'],
      diagnostic: 'line one\nline two',
    }),
    'Title.\nBody.\n\nMissing shared libraries:\nliba.so\nlibb.so\n\nDiagnostic:\nline one\nline two',
  );
  assert.equal(browserErrorText({ title: 'Title.', body: 'Body.' }), 'Title.\nBody.');
});
