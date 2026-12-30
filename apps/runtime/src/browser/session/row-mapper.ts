import type { BrowserSessionFacts } from '@isagi/shared/contracts';

import type { browserSessions } from '../tables.js';
import {
  DEFAULT_BROWSER_VIEWPORT,
  durableTargetId,
  type BrowserLiveState,
  type BrowserSessionRow,
} from '../types.js';

export type RawBrowserSessionRow = typeof browserSessions.$inferSelect;

export function browserSessionRow(row: RawBrowserSessionRow): BrowserSessionRow {
  return {
    id: row.id,
    worktreeId: row.worktreeId,
    lastUrl: row.lastUrl,
    title: row.title,
    profileId: row.profileId,
    originArtifactKey: row.originArtifactKey,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function deriveBrowserSessionFacts(
  row: BrowserSessionRow,
  live: BrowserLiveState | null,
): BrowserSessionFacts {
  return {
    id: row.id,
    worktreeId: row.worktreeId,
    targetId: durableTargetId(row.id),
    lastUrl: live?.url ?? row.lastUrl,
    title: live?.title ?? row.title,
    profileId: row.profileId,
    originArtifactKey: row.originArtifactKey,
    status: live?.status ?? 'idle',
    canGoBack: live?.canGoBack ?? false,
    canGoForward: live?.canGoForward ?? false,
    isLoading: live?.isLoading ?? false,
    devToolsTargetId: live?.devToolsTargetId ?? null,
    debuggerPaused: live?.debuggerPaused ?? false,
    viewport: live?.viewport ?? DEFAULT_BROWSER_VIEWPORT,
    navigationError: live?.navigationError ?? null,
    failureReason: live?.failureReason ?? null,
    failureDiagnostic: live?.failureDiagnostic ?? null,
    missingLibraries: live ? [...live.missingLibraries] : [],
  };
}
