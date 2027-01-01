import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useMemo } from 'react';

import type { SurfacePane } from '@isagi/shared/contracts';

import { ActionSheet } from '../../../components/phone/index.js';
import { harnessLaunch } from '../../../lib/control-plane/launchability.js';
import { controlPlaneAtom } from '../../../lib/control-plane/queries.js';
import { paneHasSharedActions } from '../../../lib/workspace/pane-session/presentation.js';
import { derivePaneView, DISCONNECTED_PANE } from '../../../lib/workspace/pane-session/view.js';
import { useAgentPaneMenuItems } from '../../../panes/chrome/agentPaneActions.js';
import { usePaneChromeActions } from '../../../panes/chrome/usePaneChromeActions.js';
import { paneActionGroups } from '../../../panes/chrome/usePaneMenu.js';

/** The active pane's actions, which a bare pane leaves to its host. */
export function PaneActionsSheet({
  open,
  onClose,
  worktreeId,
  surfaceId,
  pane,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly worktreeId: number;
  readonly surfaceId: number;
  readonly pane: SurfacePane;
}) {
  const chrome = usePaneChromeActions({ worktreeId, surfaceId, paneId: pane.id });
  const agent = pane.session?.kind === 'agent_session' ? pane.session.agentSession : null;
  const leading = useAgentPaneMenuItems(pane.id, agent?.interaction ?? null, chrome);
  const switching = leading.some((item) => item.pending);
  const blocked = useAgentBlocked(pane);
  const items = useMemo(() => {
    const groups = paneActionGroups({
      chrome: { ...chrome, locked: chrome.locked || switching },
      // A switch takes a moment and its pane says little meanwhile, so the sheet stays to show it.
      leading: leading.map((item) => ({ ...item, keepsMenuOpen: true })),
    });
    // A blocked pane can only be closed, as its own prompt says.
    return blocked ? groups.menu.filter((item) => item.danger) : groups.all;
  }, [blocked, chrome, leading, switching]);

  return (
    <ActionSheet
      open={open}
      onClose={onClose}
      title={pane.title}
      items={items}
      error={chrome.deleteError}
      onResultDismissed={chrome.onDeleteResultDismissed}
    />
  );
}

/** Whether harness policy keeps this pane's stopped agent from starting, leaving only Close. */
function useAgentBlocked(pane: SurfacePane): boolean {
  const controlPlane = Option.getOrUndefined(AsyncResult.value(useAtomValue(controlPlaneAtom)));
  if (pane.session?.kind !== 'agent_session' || controlPlane === undefined) return false;
  const { agentSession } = pane.session;
  // The Chat UI and Fluidcast keep their actions while stopped, as on desktop.
  if (agentSession.interaction.mode !== 'terminal') return false;
  const view = derivePaneView(
    { kind: 'agent_session', ...agentSession },
    DISCONNECTED_PANE,
    harnessLaunch(controlPlane, agentSession.harness),
  );
  return !paneHasSharedActions(view.kind);
}
