import { useAtomValue } from '@effect/atom-react';
import { useCallback, useRef, useState } from 'react';

import type {
  AgentSessionInteractionMode,
  AgentSessionMetadata,
  SurfaceDetail,
  SurfacePane,
} from '@isagi/shared/contracts';

import { PaneActionCluster } from '../components/PaneActionCluster.js';
import { chatScreenCopy } from '../copy/index.js';
import { chatDraftAtom } from '../lib/chat/draft-store.js';
import { fluidcastFailedScreen } from '../lib/chat/lifecycle.js';
import { chatOutboxAtom } from '../lib/chat/outbox.js';
import { useChatVerbosity } from '../lib/client-settings/queries.js';
import {
  interactionOrigin,
  isHandoffFailure,
  setPaneInteraction,
  useInteractionSwitchPending,
} from '../lib/fluidcast/commits.js';
import { failureDetail } from '../lib/fluidcast/failure-detail.js';
import { harnessLabel } from '../lib/harness-labels.js';
import { useAppRun } from '../lib/state/registry.js';
import { usePaneFocusTarget } from '../lib/workspace/activation.js';
import { formatRuntimeError } from '../lib/workspace/runtime-data.js';
import { paneToolIconId } from '../lib/workspace/surface-presentation.js';
import {
  FluidcastFailurePane,
  type FluidcastFailedAgentSession,
} from '../routes/workspace/FluidcastFailurePane.js';
import { FluidcastPane, type FluidcastAgentSession } from '../routes/workspace/FluidcastPane.js';
import { PaneFrame } from '../routes/workspace/PaneFrame.js';
import { usePaneChromeActions } from '../routes/workspace/usePaneChromeActions.js';
import { usePaneMenu } from '../routes/workspace/usePaneMenu.js';
import { GuiPaneScreen } from './gui/GuiPaneScreen.js';

type FailedSession = AgentSessionMetadata & {
  readonly interaction: Extract<
    AgentSessionMetadata['interaction'],
    { readonly mode: 'fluidcast_failed' }
  >;
};

/**
 * An agent pane under Fluidcast: the voice player while the session runs, or, when the switch to it
 * failed, the failure for the interface it came from. Back from a terminal, the terminal's failure
 * panel; back from the Chat UI, the Chat UI's voice pane screen, whose kept card shows the pane's
 * draft and unsent messages, since the SDK session behind it is still hosted and nothing was lost.
 */
export function FluidcastController({
  pane,
  surface,
  agentSession,
  focused,
  onFocus,
}: {
  readonly pane: SurfacePane;
  readonly surface: SurfaceDetail;
  readonly agentSession: FluidcastAgentSession | FailedSession;
  readonly focused: boolean;
  readonly onFocus: () => void;
}) {
  const { interaction } = agentSession;
  if (interaction.mode === 'fluidcast') {
    return (
      <FluidcastPane
        pane={pane}
        surface={surface}
        agentSession={agentSession as FluidcastAgentSession}
        focused={focused}
        onFocus={onFocus}
      />
    );
  }
  if (
    fluidcastFailedScreen((agentSession as FailedSession).interaction.returnInterface) ===
    'terminal'
  ) {
    return (
      <FluidcastFailurePane
        pane={pane}
        surface={surface}
        agentSession={agentSession as FluidcastFailedAgentSession}
        focused={focused}
        onFocus={onFocus}
      />
    );
  }
  return (
    <GuiVoiceFailurePane
      pane={pane}
      surface={surface}
      agentSession={agentSession as FailedSession}
      focused={focused}
      onFocus={onFocus}
    />
  );
}

function GuiVoiceFailurePane({
  pane,
  surface,
  agentSession,
  focused,
  onFocus,
}: {
  readonly pane: SurfacePane;
  readonly surface: SurfaceDetail;
  readonly agentSession: FailedSession;
  readonly focused: boolean;
  readonly onFocus: () => void;
}) {
  const shellRef = useRef<HTMLElement>(null);
  const run = useAppRun();
  const chrome = usePaneChromeActions({
    worktreeId: surface.worktreeId,
    surfaceId: surface.id,
    paneId: pane.id,
  });
  const withPaneMenu = usePaneMenu(chrome, true);
  const switchPending = useInteractionSwitchPending(pane.id);
  const verbosity = useChatVerbosity();
  const draft = useAtomValue(chatDraftAtom(agentSession.id));
  const outbox = useAtomValue(chatOutboxAtom(agentSession.id));
  const [pendingAction, setPendingAction] = useState<AgentSessionInteractionMode | null>(null);
  const [refusal, setRefusal] = useState<{
    readonly generation: number;
    readonly message: string;
  } | null>(null);
  const focusShell = useCallback(() => shellRef.current?.focus({ preventScroll: true }), []);
  usePaneFocusTarget({ surfaceId: surface.id, paneId: pane.id, priority: 0, focus: focusShell });

  const { generation, failure } = agentSession.interaction;
  const switchTo = (mode: AgentSessionInteractionMode) => {
    setPendingAction(mode);
    setRefusal(null);
    run(
      setPaneInteraction({
        surfaceId: surface.id,
        paneId: pane.id,
        agentSessionId: agentSession.id,
        mode,
        from: interactionOrigin(agentSession),
      }),
    )
      .catch((error: unknown) => {
        // A new handoff failure re-renders this screen with its own diagnostic.
        if (!isHandoffFailure(error))
          setRefusal({ generation, message: formatRuntimeError(error) });
      })
      .finally(() => setPendingAction(null));
  };

  return (
    <PaneFrame
      sectionRef={shellRef}
      title={pane.title}
      tool={paneToolIconId(pane.session)}
      attention="error"
      statusLabel={chatScreenCopy.voice.status}
      focused={focused}
      errored
      locked={chrome.locked}
      onFocus={onFocus}
      withPaneMenu={withPaneMenu}
      rootClassName="gui-pane"
      rootData={{ 'data-verbosity': verbosity, 'data-state': 'idle' }}
      cluster={
        <PaneActionCluster
          onSplitRight={chrome.onSplitRight}
          onSplitDown={chrome.onSplitDown}
          onDelete={() => chrome.onDelete('pane')}
          disabled={chrome.locked}
          deletePending={chrome.clusterDeletePending}
        />
      }
    >
      {withPaneMenu(
        <div className="pane-split">
          <div className="chat-body">
            <GuiPaneScreen
              screen="voice"
              harnessName={harnessLabel(agentSession.harness)}
              draft={draft}
              outbox={outbox}
              diagnostic={{ code: failure.code, detail: failureDetail(failure) }}
              error={refusal?.generation === generation ? refusal.message : null}
              pending={
                switchPending
                  ? pendingAction === 'fluidcast'
                    ? 'voice'
                    : pendingAction === 'gui'
                      ? 'chat'
                      : null
                  : null
              }
              disabled={chrome.locked || switchPending}
              onRetryVoice={() => switchTo('fluidcast')}
              onBackToChat={() => switchTo('gui')}
            />
          </div>
        </div>,
      )}
    </PaneFrame>
  );
}
