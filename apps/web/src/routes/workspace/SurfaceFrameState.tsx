import { IconStack } from '../../components/IconStack.js';
import { surfaceStack, useStackRecency } from '../../lib/workspace/stack-mru.js';
import type { Surface } from '../../lib/workspace/types.js';

export function SurfaceFrameState({
  surface,
  title,
  body,
  tone = 'idle',
}: {
  /**
   * The surface whose tools the frame shows, still, while it stands in for the surface. Recency is
   * read here rather than by `Surface`, so the canvas subscribes to it only while a frame is up.
   */
  readonly surface: Surface;
  readonly title: string;
  readonly body: string;
  readonly tone?: 'idle' | 'error';
}) {
  const stack = surfaceStack(surface, useStackRecency());
  return (
    <div
      className={`grid h-full place-items-center rounded-md border bg-elevated/50 phone:rounded-none phone:border-0 backdrop-blur-sm ${
        tone === 'error' ? 'border-error/30' : 'border-line/20'
      }`}
    >
      <div className="flex max-w-md flex-col items-center gap-3 px-6 text-center">
        <IconStack items={stack} animated={false} />
        <div>
          <p className="font-mono text-[12px] text-fg-muted">{title}</p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-fg-subtle">{body}</p>
        </div>
      </div>
    </div>
  );
}
