import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WorkspaceData } from '../workspace/model.js';
import { promotedArtifactPane } from './promoted-artifact.js';

const pane = (id: number, browserSessionId: number, originArtifactKey: string | null) => ({
  id,
  kind: 'browser_session',
  browserSessionId,
  originArtifactKey,
  lastUrl: null,
});
const surface = (id: number, ...panes: ReturnType<typeof pane>[]) => ({ id, panes });

const workspace = {
  projects: [
    {
      worktrees: [
        { id: 1, surfaces: [surface(10, pane(100, 90, '/w/a.html'))] },
        {
          id: 2,
          surfaces: [
            // The newest session is neither first nor last in surface order.
            surface(20, pane(200, 5, '/w/a.html'), pane(201, 8, null)),
            surface(21, pane(210, 9, '/w/a.html')),
            surface(22, pane(220, 7, '/w/a.html')),
          ],
        },
      ],
    },
  ],
} as unknown as WorkspaceData;

test('an artifact goes to its newest promoted pane in this worktree', () => {
  assert.deepEqual(promotedArtifactPane(workspace, 2, '/w/a.html'), {
    worktreeId: 2,
    surfaceId: 21,
    paneId: 210,
  });
});

test('nothing promoted, or no workspace yet, means the sidebar', () => {
  assert.equal(promotedArtifactPane(workspace, 2, '/w/b.html'), null);
  assert.equal(promotedArtifactPane(undefined, 2, '/w/a.html'), null);
});
