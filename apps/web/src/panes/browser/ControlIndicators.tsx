import { browserCopy } from '../../copy/index.js';

const copy = browserCopy.control;

/** Says in the toolbar that an agent holds the page. Shortens in a narrow pane. */
export function AgentStatus({ starting }: { readonly starting: boolean }) {
  const label = starting ? copy.agentStarting : copy.agent;
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      data-browser-control-status="agent"
      className="flex h-6 flex-none items-center gap-1.5 rounded-full border border-working/25 bg-working/10 px-2 text-[11.5px] whitespace-nowrap text-fg @[560px]:gap-2 @[560px]:px-2.5"
    >
      <span
        aria-hidden
        className="size-1.75 animate-breathe rounded-full bg-working motion-reduce:animate-none"
      />
      <span className="hidden @[560px]:inline">{label}</span>
      <span className="@[560px]:hidden">{copy.agentShort}</span>
    </span>
  );
}

const GLOW = {
  working:
    'shadow-[inset_0_0_36px_color-mix(in_srgb,var(--color-working)_32%,transparent)] animate-[breathe_3.5s_var(--ease-expo)_infinite] motion-reduce:animate-none',
  // Waiting on the user holds steady: only an agent at work breathes.
  waiting: 'shadow-[inset_0_0_30px_color-mix(in_srgb,var(--color-waiting)_26%,transparent)]',
} as const;

/** Light falling in from the pane's edge, over the page. */
export function EdgeGlow({ tone }: { readonly tone: keyof typeof GLOW }) {
  return (
    <div
      aria-hidden
      data-browser-edge-glow={tone}
      className={`pointer-events-none absolute inset-0 z-40 ${GLOW[tone]}`}
    />
  );
}
