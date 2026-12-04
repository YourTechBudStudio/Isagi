import type { WorkflowOperationUsage } from '@isagi/shared/contracts';

import { stripAnsi } from '../platform/process/index.js';
import type { HeadlessParse } from './contract.js';

export function extractClaudeHeadlessOutput(raw: string) {
  const clean = stripAnsi(raw).trim();
  const parsed = parseJson(clean) ?? parseFirstJsonValue(clean);
  if (Array.isArray(parsed)) {
    for (let index = parsed.length - 1; index >= 0; index -= 1) {
      const result = stringAt(parsed[index], ['result']);
      if (result) return result.trim();
    }
  }
  const result = stringAt(parsed, ['result']);
  return result ? result.trim() : clean;
}

/**
 * Claude's `--output-format json` result object, or null if the output holds none.
 *
 * Shared with the provenance extractor so both read the *same* object out of the *same* bytes. The
 * tolerance is load-bearing rather than defensive: a captured headless run routinely carries
 * unrelated leading text on the same stream — an observed run began with a `Warning: … blocked by
 * enterprise policy` line before the JSON — so a bare `JSON.parse` of the whole capture would find
 * nothing. `parseFirstJsonValue` is what makes the JSON findable inside that noise.
 *
 * On an array capture this takes the last element that is an object, which is **not** the same
 * predicate as `extractClaudeHeadlessOutput`'s — that one takes the last element carrying a
 * `result` string. The two would disagree only on an array whose final element is an object
 * without `result`, which `--output-format json` does not produce: it returns a single object.
 * Stated here rather than glossed as agreement, so nobody later relies on a match that does not
 * hold.
 */
export function parseClaudeHeadlessResult(raw: string): Record<string, unknown> | null {
  const clean = stripAnsi(raw).trim();
  const parsed = parseJson(clean) ?? parseFirstJsonValue(clean);
  if (Array.isArray(parsed)) {
    for (let index = parsed.length - 1; index >= 0; index -= 1) {
      const record = objectAt(parsed[index], []);
      if (record) return record;
    }
    return null;
  }
  return objectAt(parsed, []);
}

export function extractCodexHeadlessOutput(raw: string) {
  const clean = stripAnsi(raw);
  const records = parseJsonLines(clean);
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    const text =
      stringAt(record, ['last_assistant_message']) ??
      stringAt(record, ['lastAssistantMessage']) ??
      stringAt(record, ['item', 'text']) ??
      stringAt(record, ['item', 'content', 0, 'text']) ??
      stringAt(record, ['message', 'content', 0, 'text']) ??
      stringAt(record, ['output_text']) ??
      stringAt(record, ['text']);
    if (text) return text.trim();
  }
  return clean.trim();
}

export function extractPiHeadlessOutput(raw: string) {
  const clean = stripAnsi(raw);
  const records = parseJsonLines(clean);
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    const messages = arrayAt(record, ['messages']) ?? arrayAt(record, ['event', 'messages']);
    const fromMessages = textFromLastAssistantMessage(messages);
    if (fromMessages) return fromMessages.trim();
    const fromMessage = textFromMessage(
      objectAt(record, ['message']) ?? objectAt(record, ['event', 'message']),
    );
    if (fromMessage) return fromMessage.trim();
  }
  return clean.trim();
}

export function piHeadlessSemanticError(raw: string): string | null {
  const records = parseJsonLines(stripAnsi(raw));
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const stopReason =
      stringAt(records[index], ['event', 'message', 'stopReason']) ??
      stringAt(records[index], ['message', 'stopReason']) ??
      stringAt(records[index], ['stopReason']);
    if (stopReason === 'error' || stopReason === 'aborted') return stopReason;
  }
  return null;
}

/**
 * `opencode run --format json` output (program design §4.10): JSON event lines, possibly with CRLF and stderr notices
 * under a PTY. The reply is the text of the message that finished with `stop` (else the last message with text);
 * usage sums every `step_finish` (OpenCode's `output` excludes reasoning and `input` excludes cache reads, so nothing
 * is counted twice); the error is the last `error` event. A permission request is rejected by OpenCode without an
 * error, so such a run succeeds with the model's own account of the refusal.
 */
export function parseOpenCodeHeadlessOutput(raw: string): HeadlessParse {
  const lines = stripAnsi(raw).replaceAll('\r', '').split('\n');
  const events: Record<string, unknown>[] = [];
  const other: string[] = [];
  for (const line of lines) {
    const event = objectAt(parseJson(line.trim()), []);
    if (event) events.push(event);
    else if (line.trim()) other.push(line.trim());
  }
  const texts = events.filter((event) => event['type'] === 'text');
  const finishes = events.filter((event) => event['type'] === 'step_finish');
  const stopped = finishes.findLast((event) => stringAt(event, ['part', 'reason']) === 'stop');
  const replyMessage =
    stringAt(stopped, ['part', 'messageID']) ?? stringAt(texts.at(-1), ['part', 'messageID']);
  const reply =
    texts.length === 0
      ? other.join('\n').trim()
      : texts
          .filter((event) => stringAt(event, ['part', 'messageID']) === replyMessage)
          .map((event) => stringAt(event, ['part', 'text']) ?? '')
          .join('');
  const lastError = events.findLast((event) => event['type'] === 'error');
  const errorType = stringAt(lastError, ['error', 'type']);
  const errorMessage = stringAt(lastError, ['error', 'message']);
  return {
    reply,
    sessionId:
      events
        .map((event) => stringAt(event, ['sessionID']))
        .find((id) => id !== null && id !== '') ?? null,
    usage: openCodeUsage(finishes),
    error: lastError === undefined ? null : `${errorType ?? 'error'}: ${errorMessage ?? ''}`,
  };
}

function openCodeUsage(
  finishes: readonly Record<string, unknown>[],
): WorkflowOperationUsage | null {
  if (finishes.length === 0) return null;
  const sum = (path: readonly string[]) =>
    finishes.reduce((total, event) => total + (numberAt(event, ['part', ...path]) ?? 0), 0);
  return {
    inputTokens: sum(['tokens', 'input']),
    cacheReadInputTokens: sum(['tokens', 'cache', 'read']),
    cacheCreationInputTokens: sum(['tokens', 'cache', 'write']),
    outputTokens: sum(['tokens', 'output']) + sum(['tokens', 'reasoning']),
    costUsd: sum(['cost']),
  };
}

function textFromLastAssistantMessage(messages: readonly unknown[] | null) {
  if (!messages) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = objectAt(messages[index], []);
    if (stringAt(message, ['role']) !== 'assistant') continue;
    const text = textFromMessage(message);
    if (text) return text;
  }
  return null;
}

function textFromMessage(message: Record<string, unknown> | null) {
  if (!message) return null;
  const content = unknownAt(message, ['content']);
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  return content.flatMap((part) => stringAt(part, ['text']) ?? []).join('');
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function parseFirstJsonValue(value: string): unknown {
  const start = value.search(/[[{]/);
  if (start === -1) return null;
  const opening = value[start];
  const closing = opening === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === opening) depth += 1;
    else if (char === closing) depth -= 1;
    if (depth === 0) return parseJson(value.slice(start, index + 1));
  }
  return null;
}

function parseJsonLines(value: string): unknown[] {
  return value.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return [];
    const parsed = parseJson(trimmed);
    return parsed === null ? [] : [parsed];
  });
}

function stringAt(value: unknown, path: readonly (string | number)[]): string | null {
  const found = unknownAt(value, path);
  return typeof found === 'string' ? found : null;
}

function numberAt(value: unknown, path: readonly (string | number)[]): number | null {
  const found = unknownAt(value, path);
  return typeof found === 'number' && Number.isFinite(found) ? found : null;
}

function objectAt(value: unknown, path: readonly (string | number)[]) {
  const found = unknownAt(value, path);
  return found && typeof found === 'object' && !Array.isArray(found)
    ? (found as Record<string, unknown>)
    : null;
}

function arrayAt(value: unknown, path: readonly (string | number)[]) {
  const found = unknownAt(value, path);
  return Array.isArray(found) ? found : null;
}

function unknownAt(value: unknown, path: readonly (string | number)[]): unknown {
  let current = value;
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return undefined;
      current = current[segment];
    } else {
      if (!current || typeof current !== 'object') return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}
