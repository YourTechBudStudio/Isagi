import type { SurfacePane } from '@isagi/shared/contracts';

import { attentionCopy, phoneShellCopy } from '../../../copy/index.js';
import {
  liveSessionStatusLabel,
  NO_EXIT,
} from '../../../lib/workspace/pane-session/presentation.js';
import type { AttentionState } from '../../../lib/workspace/types.js';

/** What a pane holds, in one word. */
export function paneKindLabel({ session }: SurfacePane): string {
  const kind = phoneShellCopy.paneKind;
  switch (session?.kind) {
    case undefined:
      return kind.empty;
    case 'terminal_session':
      return kind.terminal;
    case 'editor_context':
      return kind.editor;
    case 'browser_session':
      return kind.browser;
    case 'agent_session':
      switch (session.agentSession.interaction.mode) {
        case 'gui':
          return kind.chat;
        case 'terminal':
          return kind.terminal;
        default:
          return kind.fluidcast;
      }
  }
}

/**
 * A live session's status other than plain running (starting, or running with a fault). A bare pane
 * has no header to say it in and its body does not, so the pane map does. A stopped session is
 * different: its pane's own prompt already explains it.
 */
export function paneLiveStatus({ session }: SurfacePane): string {
  const metadata =
    session?.kind === 'agent_session'
      ? session.agentSession
      : session?.kind === 'terminal_session'
        ? session.terminalSession
        : null;
  if (metadata === null || (metadata.status !== 'starting' && metadata.status !== 'running')) {
    return '';
  }
  return liveSessionStatusLabel(metadata.status, metadata.statusReason, NO_EXIT);
}

/** The pane map's right-hand word: what needs the user first, then what is unusual, then the kind. */
export function paneMapNote(pane: SurfacePane, attention: AttentionState): string {
  if (attention === 'waiting' || attention === 'error') return attentionCopy[attention];
  return (
    paneLiveStatus(pane) || (attention === 'working' ? attentionCopy.working : paneKindLabel(pane))
  );
}
