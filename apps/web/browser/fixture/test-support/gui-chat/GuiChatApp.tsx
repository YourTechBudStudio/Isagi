import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useEffect, useState } from 'react';

import { AppStateProvider } from '../../../../src/lib/state/AppStateProvider.js';
import { ToastProvider } from '../../../../src/lib/toast/index.js';
import { surfaceDetailAtom } from '../../../../src/lib/workspace/queries.js';
import {
  emptyWorkspaceSelection,
  selectWorktree,
  setActiveSurface,
  setSelection,
} from '../../../../src/lib/workspace/store.js';
import { TerminalPresentationProvider } from '../../../../src/lib/workspace/terminal-presentation/TerminalPresentationProvider.js';
import { CommandPalette } from '../../../../src/routes/workspace/CommandPalette.js';
import { QuotaPills } from '../../../../src/routes/workspace/QuotaPills.js';
import { Surface } from '../../../../src/routes/workspace/Surface.js';
import { createFixtureRegistry } from '../registry.js';
import { ShortcutProbe } from '../ShortcutProbe.js';
import { SURFACE_ID, WORKTREE_ID, type GuiChatControls } from './fake-runtime.js';

const fixtureRegistry = createFixtureRegistry();

/**
 * A test-support harness for Chat UI panes: the production `Surface` (so `GuiController`, the
 * shelf, plan reader, overview, sidebar and workflow views) over a fake runtime that plays one
 * hosted SDK session, plus the global bar's quota pills. `?width=` sets the surface's width in
 * pixels, so a spec can put the pane either side of the 540px narrow line. `?palette=1` mounts the
 * production command palette, so a spec can check that pane keys yield to it.
 */
export function GuiChatApp({ runtime }: { readonly runtime: GuiChatControls }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setSelection(fixtureRegistry, emptyWorkspaceSelection);
    selectWorktree(fixtureRegistry, 1, WORKTREE_ID);
    setActiveSurface(fixtureRegistry, WORKTREE_ID, SURFACE_ID);
    setReady(true);
  }, []);
  useEffect(() => {
    window.guiChat = runtime;
    return () => {
      delete window.guiChat;
    };
  }, [runtime]);
  if (!ready) return null;
  return (
    <AppStateProvider registry={fixtureRegistry}>
      <TerminalPresentationProvider
        settings={{
          scrollbackLines: 5_000,
          cache: { idleTtlMinutes: 180, maxHiddenSessions: 8, maxEstimatedBufferMiB: 64 },
        }}
      >
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </TerminalPresentationProvider>
    </AppStateProvider>
  );
}

function Harness() {
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const width = params.get('width');
  return (
    <div className="flex h-screen flex-col bg-canvas">
      <ShortcutProbe ids={['toggle-palette', 'delete-active-pane']} />
      {params.get('palette') === '1' ? <CommandPalette /> : null}
      <div
        className="min-h-0 flex-1 p-4"
        style={width === null ? undefined : { width: `${width}px` }}
      >
        <ActiveSurface />
      </div>
      <div
        className="flex h-7.5 flex-none items-center justify-end border-t border-line/20 px-3"
        data-status-bar
      >
        <QuotaPills />
      </div>
    </div>
  );
}

function ActiveSurface() {
  const detail = Option.getOrUndefined(
    AsyncResult.value(useAtomValue(surfaceDetailAtom(SURFACE_ID))),
  );
  if (!detail) return null;
  return (
    <Surface
      surface={{
        id: SURFACE_ID,
        title: detail.title,
        activePaneId: detail.activePaneId,
        panes: detail.panes.map((pane) => ({
          id: pane.id,
          kind: 'agent_session',
          harness: 'claude',
        })),
        attention: 'idle',
      }}
    />
  );
}

declare global {
  interface Window {
    guiChat?: GuiChatControls;
  }
}
