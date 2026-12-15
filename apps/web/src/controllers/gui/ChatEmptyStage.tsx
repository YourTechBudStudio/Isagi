import { ToolIconTile } from '../../components/ToolIcons.js';
import { chatEmptyPrompt } from '../../copy/index.js';
import type { ToolIconId } from '../../lib/workspace/surface-presentation.js';

export interface ChatEmptyStageProps {
  readonly harnessName: string;
  readonly tool: ToolIconId | null;
  /** Stable per-session seed so one fresh pane keeps its greeting across redraws. */
  readonly seed: number;
  /** Stays mounted briefly while `false` so the hero and halo fade out as the deck docks. */
  readonly visible: boolean;
}

/**
 * The empty Chat UI stage: a soft layered pastel halo and a centered Isagi-voice greeting that sits
 * above the centered composer, then lifts and fades away on the GPU once the first message lands.
 */
export function ChatEmptyStage({ harnessName, tool, seed, visible }: ChatEmptyStageProps) {
  const prompt = chatEmptyPrompt(seed);
  return (
    <div
      className="chat-empty-stage"
      data-state={visible ? 'open' : 'exiting'}
      aria-hidden={!visible}
    >
      <div className="chat-empty-halo" aria-hidden />
      <div className="chat-empty-hero">
        <div className="chat-empty-eyebrow">
          {tool !== null ? <ToolIconTile tool={tool} decorative /> : null}
          <span>{harnessName}</span>
        </div>
        <h2 className="chat-empty-title">{prompt.title}</h2>
        <p className="chat-empty-aside">{prompt.aside(harnessName)}</p>
      </div>
    </div>
  );
}
