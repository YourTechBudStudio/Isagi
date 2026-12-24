import { chatMessageActionsCopy } from '../../copy/chat.js';

/** Numbers the Chat UI shows in its controls and cards. */

/** `812`, `6k`, `1.2k`, `12k`, `1.2M`. */
export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 1_000_000) {
    return `${(tokens / 1_000).toFixed(tokens < 10_000 ? 1 : 0).replace('.0', '')}k`;
  }
  return `${(tokens / 1_000_000).toFixed(1).replace('.0', '')}M`;
}

/** A share of the context window as shown: `42%`, `<1%` for a sliver, never above `100%`. */
export function formatWindowShare(tokens: number, windowTokens: number): string {
  const percent = Math.min(100, Math.round((tokens / windowTokens) * 100));
  return percent === 0 && tokens > 0 ? '<1%' : `${percent}%`;
}

/** `$0.42`, `$12.80`; below a cent, `<$0.01`. */
export function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

/** `18:02`, local time. */
export function formatClock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
});

/** Locale-formatted relative message timestamp using copy-layer templates. */
export function formatMessageTime(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const current = new Date(now);
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(current) - startOfDay(date)) / 86_400_000);
  const timeStr = timeFormatter.format(date);
  if (dayDiff === 0) return chatMessageActionsCopy.time.todayAt(timeStr);
  if (dayDiff === 1) return chatMessageActionsCopy.time.yesterdayAt(timeStr);
  return chatMessageActionsCopy.time.dateAt(dateFormatter.format(date), timeStr);
}
