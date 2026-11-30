import assert from 'node:assert/strict';
import test from 'node:test';

import { nativeValue } from '../native-ref.js';
import { resumeCases } from './resume-cases.js';
import { decideResumePlan } from './resume.js';

for (const resumeCase of resumeCases) {
  test(`decideResumePlan ${resumeCase.name}`, () => {
    const plan = decideResumePlan({ marker: resumeCase.marker, identity: resumeCase.identity });
    assert.equal(plan._tag, resumeCase.plan);
    if (plan._tag === 'Unknown') assert.equal(plan.code, resumeCase.code);
    if (plan._tag === 'Resume') assert.equal(nativeValue(plan.native), resumeCase.native);
  });
}

test('the rows apply in order: a missing marker wins over a current identity', () => {
  const current = resumeCases.find((resumeCase) => resumeCase.plan === 'Resume');
  assert.ok(current);
  assert.deepEqual(
    decideResumePlan({ marker: { status: 'missing', path: 'x' }, identity: current.identity }),
    { _tag: 'Unknown', code: 'harness_metadata_missing' },
  );
});
