/**
 * Zero-dependency Node `fetch` HTTP + LF/CRLF SSE client and defensive v2 response/event decoders
 * for OpenCode v2 (`opencode serve --stdio`, program design §3.3).
 *
 * Every request carries `Authorization` (Basic Auth) and `x-opencode-directory` (canonical cwd),
 * and location-scoped `GET` routes additionally pass `location[directory]=<encodedDirectory>`.
 * Never logs `Authorization` headers or secrets.
 */
import { Cause, Data, Effect, Queue, Stream } from 'effect';

export type UnknownRecord = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export class OpenCodeHttpError extends Data.TaggedError('OpenCodeHttpError')<{
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly tag: string | null;
  readonly message: string;
}> {}

export class OpenCodeTransportError extends Data.TaggedError('OpenCodeTransportError')<{
  readonly method: string;
  readonly path: string;
  readonly message: string;
}> {}

export type OpenCodeClientError = OpenCodeHttpError | OpenCodeTransportError;

export interface OpenCodeModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string | null | undefined;
}

export interface OpenCodeModelInfo {
  readonly id: string;
  readonly providerID: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly limitContext: number;
  readonly limitOutput: number;
  readonly supportsImages: boolean;
  readonly variants: readonly string[];
}

export interface OpenCodeProviderInfo {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
}

export interface OpenCodeAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly mode: string;
  readonly hidden: boolean;
  readonly description: string;
  readonly model: OpenCodeModelRef | null;
}

export interface OpenCodeSkillInfo {
  readonly name: string;
  readonly description: string;
}

export interface OpenCodeSessionInfo {
  readonly id: string;
  readonly parentID: string | null;
  readonly title: string | null;
  readonly agent: string | null;
  readonly model: OpenCodeModelRef | null;
  readonly directory: string | null;
  readonly created: number | null;
  readonly updated: number | null;
  readonly busy: number | null;
  readonly idle: number | null;
  readonly archived: number | null;
}

export interface OpenCodeMessagePage {
  readonly data: readonly UnknownRecord[];
  readonly nextCursor: string | null;
  readonly previousCursor: string | null;
}

export interface OpenCodeContextBucket {
  readonly name: string;
  readonly tokens: number;
}

export interface OpenCodeContextUsageInfo {
  readonly windowMeasured: number;
  readonly windowLimit: number;
  readonly estimatedTotal: number | null;
  readonly compacted: boolean;
  readonly compactionTrigger: number | null;
  readonly promptSource: string | null;
  readonly promptToolsTokens: number;
  readonly promptSystemTokens: number;
  readonly buckets: readonly OpenCodeContextBucket[];
  readonly lastOutput: number | null;
  readonly lastInput: number | null;
  readonly lastCacheRead: number | null;
  readonly sessionInput: number | null;
  readonly sessionCacheRead: number | null;
}

export interface OpenCodeJobInfo {
  readonly id: string;
  readonly kind: string;
  readonly sessionID: string;
  readonly status: string;
  readonly title: string;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly shellID: string | null;
  readonly command: string | null;
  readonly childSessionID: string | null;
}

export interface OpenCodePermissionRequest {
  readonly id: string;
  readonly sessionID: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save: readonly string[];
  readonly message: string | null;
  readonly sourceId: string | null;
  readonly sourceMessageId: string | null;
}

export interface OpenCodeFormCondition {
  readonly key: string;
  readonly op: 'eq' | 'neq';
  readonly value: string | number | boolean;
}

export interface OpenCodeFormOption {
  readonly value: string;
  readonly label: string;
  readonly description: string | null;
}

export interface OpenCodeFormField {
  readonly key: string;
  readonly title: string;
  readonly description: string | null;
  readonly type: string;
  readonly required: boolean;
  readonly hidden: boolean;
  readonly custom: boolean;
  readonly placeholder: string | null;
  readonly defaultValue: string | number | boolean | null;
  readonly url: string | null;
  readonly options: readonly OpenCodeFormOption[];
  readonly when: readonly OpenCodeFormCondition[];
}

export interface OpenCodeFormInfo {
  readonly id: string;
  readonly sessionID: string;
  readonly title: string;
  readonly description: string | null;
  readonly toolUseId: string | null;
  readonly fields: readonly OpenCodeFormField[];
}

export interface OpenCodeDiffFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface OpenCodeStagedRevert {
  readonly messageID: string;
  readonly files: readonly string[];
}

export interface OpenCodeV2Event {
  readonly type: string;
  readonly data: UnknownRecord;
  readonly created: number | null;
}

export interface OpenCodePromptFileAttachment {
  readonly uri: string;
  readonly mimeType: string;
  readonly name?: string | undefined;
}

export interface OpenCodeClient {
  readonly getModels: () => Effect.Effect<readonly OpenCodeModelInfo[], OpenCodeClientError>;
  readonly getDefaultModel: () => Effect.Effect<OpenCodeModelInfo | null, OpenCodeClientError>;
  readonly getProviders: () => Effect.Effect<readonly OpenCodeProviderInfo[], OpenCodeClientError>;
  readonly getAgents: () => Effect.Effect<readonly OpenCodeAgentInfo[], OpenCodeClientError>;
  readonly getSkills: () => Effect.Effect<readonly OpenCodeSkillInfo[], OpenCodeClientError>;
  readonly createSession: (input: {
    readonly agent?: string | undefined;
    readonly model?: OpenCodeModelRef | undefined;
    readonly directory: string;
  }) => Effect.Effect<OpenCodeSessionInfo, OpenCodeClientError>;
  readonly getSession: (
    sessionId: string,
  ) => Effect.Effect<OpenCodeSessionInfo, OpenCodeClientError>;
  readonly listChildSessions: (
    parentId: string,
    limit?: number,
  ) => Effect.Effect<readonly OpenCodeSessionInfo[], OpenCodeClientError>;
  readonly listMessages: (
    sessionId: string,
    options: { readonly cursor?: string | undefined; readonly limit: number },
  ) => Effect.Effect<OpenCodeMessagePage, OpenCodeClientError>;
  readonly prompt: (
    sessionId: string,
    input: {
      readonly text: string;
      readonly delivery: 'steer';
      readonly files?: readonly OpenCodePromptFileAttachment[] | undefined;
      readonly skills?: readonly string[] | undefined;
    },
  ) => Effect.Effect<{ readonly id: string }, OpenCodeClientError>;
  readonly interrupt: (sessionId: string) => Effect.Effect<void, OpenCodeClientError>;
  readonly compact: (sessionId: string) => Effect.Effect<void, OpenCodeClientError>;
  readonly setAgent: (
    sessionId: string,
    agentId: string,
  ) => Effect.Effect<void, OpenCodeClientError>;
  readonly setModel: (
    sessionId: string,
    model: OpenCodeModelRef,
  ) => Effect.Effect<void, OpenCodeClientError>;
  readonly listPermissions: (
    sessionId: string,
  ) => Effect.Effect<readonly OpenCodePermissionRequest[], OpenCodeClientError>;
  readonly replyPermission: (
    sessionId: string,
    requestId: string,
    decision: 'once' | 'always' | 'reject',
  ) => Effect.Effect<void, OpenCodeClientError>;
  readonly listForms: (
    sessionId: string,
  ) => Effect.Effect<readonly OpenCodeFormInfo[], OpenCodeClientError>;
  readonly replyForm: (
    sessionId: string,
    formId: string,
    answer: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void, OpenCodeClientError>;
  readonly cancelForm: (
    sessionId: string,
    formId: string,
  ) => Effect.Effect<void, OpenCodeClientError>;
  readonly getContextUsage: (
    sessionId: string,
  ) => Effect.Effect<OpenCodeContextUsageInfo | null, OpenCodeClientError>;
  readonly listJobs: (
    sessionId: string,
    options?: { readonly descendants?: boolean | undefined },
  ) => Effect.Effect<readonly OpenCodeJobInfo[], OpenCodeClientError>;
  readonly cancelJob: (jobId: string) => Effect.Effect<void, OpenCodeClientError>;
  readonly getDiff: (
    sessionId: string,
    fromMessageId: string,
    toMessageId?: string,
  ) => Effect.Effect<readonly OpenCodeDiffFile[], OpenCodeClientError>;
  readonly stageRevert: (
    sessionId: string,
    input: { readonly messageID: string; readonly files: boolean },
  ) => Effect.Effect<OpenCodeStagedRevert, OpenCodeClientError>;
  readonly commitRevert: (sessionId: string) => Effect.Effect<void, OpenCodeClientError>;
  readonly clearRevert: (sessionId: string) => Effect.Effect<void, OpenCodeClientError>;
  readonly streamEvents: (options?: {
    readonly onOpen?: (() => void) | undefined;
  }) => Stream.Stream<OpenCodeV2Event, OpenCodeClientError>;
}

/** Unwraps OpenCode v2 `{ location?, data }` response envelopes defensively. */
export function unwrapOpenCodeData(raw: unknown): unknown {
  if (isRecord(raw) && 'data' in raw) return raw['data'];
  return raw;
}

export function decodeModelRef(raw: unknown): OpenCodeModelRef | null {
  if (!isRecord(raw)) return null;
  const providerID = asNonEmptyString(raw['providerID']);
  const id = asNonEmptyString(raw['id']) ?? asNonEmptyString(raw['modelID']);
  if (providerID === null || id === null) return null;
  const variant = asNonEmptyString(raw['variant']);
  return variant !== null ? { providerID, id, variant } : { providerID, id };
}

export function decodeModelInfo(raw: unknown): OpenCodeModelInfo | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']) ?? asNonEmptyString(raw['modelID']);
  const providerID = asNonEmptyString(raw['providerID']);
  if (id === null || providerID === null) return null;
  const name = asNonEmptyString(raw['name']) ?? id;
  const enabled = asBoolean(raw['enabled']) ?? true;
  const limit = isRecord(raw['limit']) ? raw['limit'] : null;
  const limitContext = asNumber(limit?.['context']) ?? 0;
  const limitOutput = asNumber(limit?.['output']) ?? 0;
  const capabilities = isRecord(raw['capabilities']) ? raw['capabilities'] : null;
  const inputCaps = Array.isArray(capabilities?.['input']) ? capabilities['input'] : [];
  const supportsImages = inputCaps.some((entry) => entry === 'image');
  const rawVariants = Array.isArray(raw['variants']) ? raw['variants'] : [];
  const variants: string[] = [];
  for (const variant of rawVariants) {
    if (typeof variant === 'string' && variant.length > 0) {
      if (!variants.includes(variant)) variants.push(variant);
    } else if (isRecord(variant)) {
      const vid = asNonEmptyString(variant['id']);
      if (vid !== null && !variants.includes(vid)) variants.push(vid);
    }
  }
  return {
    id,
    providerID,
    name,
    enabled,
    limitContext,
    limitOutput,
    supportsImages,
    variants,
  };
}

export function decodeProviderInfo(raw: unknown): OpenCodeProviderInfo | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']);
  if (id === null) return null;
  const name = asNonEmptyString(raw['name']) ?? id;
  const enabled = asBoolean(raw['enabled']) ?? true;
  return { id, name, enabled };
}

export function decodeAgentInfo(raw: unknown): OpenCodeAgentInfo | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']);
  if (id === null) return null;
  const name = asNonEmptyString(raw['name']) ?? id;
  const mode = asNonEmptyString(raw['mode']) ?? 'primary';
  const hidden = asBoolean(raw['hidden']) ?? false;
  const description = asString(raw['description']) ?? '';
  const model = decodeModelRef(raw['model']);
  return { id, name, mode, hidden, description, model };
}

export function decodeSkillInfo(raw: unknown): OpenCodeSkillInfo | null {
  if (!isRecord(raw)) return null;
  const name = asNonEmptyString(raw['name']) ?? asNonEmptyString(raw['id']);
  if (name === null) return null;
  const description = asString(raw['description']) ?? '';
  return { name, description };
}

export function decodeSessionInfo(raw: unknown): OpenCodeSessionInfo | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']) ?? asNonEmptyString(raw['sessionID']);
  if (id === null) return null;
  const parentID = asNonEmptyString(raw['parentID']);
  const title = asNonEmptyString(raw['title']);
  const agent = asNonEmptyString(raw['agent']);
  const model = decodeModelRef(raw['model']);
  const location = isRecord(raw['location']) ? raw['location'] : null;
  const directory = asNonEmptyString(location?.['directory']) ?? asNonEmptyString(raw['directory']);
  const time = isRecord(raw['time']) ? raw['time'] : null;
  return {
    id,
    parentID,
    title,
    agent,
    model,
    directory,
    created: asNumber(time?.['created']),
    updated: asNumber(time?.['updated']),
    busy: asNumber(time?.['busy']),
    idle: asNumber(time?.['idle']),
    archived: asNumber(time?.['archived']),
  };
}

function sumTokenItems(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let total = 0;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const tokens = asNumber(item['tokens']);
    if (tokens !== null && tokens > 0) total += tokens;
  }
  return total;
}

export function decodeContextUsageInfo(raw: unknown): OpenCodeContextUsageInfo | null {
  if (!isRecord(raw)) return null;
  const win = isRecord(raw['window']) ? raw['window'] : null;
  if (win === null) return null;
  const windowMeasured = asNumber(win['measured']);
  const windowLimit = asNumber(win['limit']);
  if (windowMeasured === null || windowLimit === null) return null;
  const prompt = isRecord(raw['prompt']) ? raw['prompt'] : null;
  const rawBuckets = Array.isArray(raw['buckets']) ? raw['buckets'] : [];
  const buckets: OpenCodeContextBucket[] = [];
  for (const item of rawBuckets) {
    if (!isRecord(item)) continue;
    const name = asNonEmptyString(item['name']) ?? asNonEmptyString(item['id']);
    const tokens = asNumber(item['tokens']);
    if (name !== null && tokens !== null && tokens > 0) {
      buckets.push({ name, tokens });
    }
  }
  const cache = isRecord(raw['cache']) ? raw['cache'] : null;
  const cacheLast = isRecord(cache?.['last']) ? cache['last'] : null;
  const cacheSession = isRecord(cache?.['session']) ? cache['session'] : null;
  return {
    windowMeasured,
    windowLimit,
    estimatedTotal: asNumber(win['estimatedTotal']),
    compacted: win['compacted'] === true,
    compactionTrigger: asNumber(win['compactionTrigger']),
    promptSource: asNonEmptyString(prompt?.['source']),
    promptToolsTokens: sumTokenItems(prompt?.['tools']),
    promptSystemTokens: sumTokenItems(prompt?.['system']),
    buckets,
    lastOutput: asNumber(win['lastOutput']),
    lastInput: asNumber(cacheLast?.['input']),
    lastCacheRead: asNumber(cacheLast?.['cacheRead']),
    sessionInput: asNumber(cacheSession?.['input']),
    sessionCacheRead: asNumber(cacheSession?.['cacheRead']),
  };
}

export function decodeJobInfo(raw: unknown): OpenCodeJobInfo | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']);
  const sessionID = asNonEmptyString(raw['sessionID']);
  if (id === null || sessionID === null) return null;
  const kind = asNonEmptyString(raw['kind']) ?? 'subagent';
  const status = asNonEmptyString(raw['status']) ?? 'running';
  const title = asNonEmptyString(raw['title']) ?? id;
  const time = isRecord(raw['time']) ? raw['time'] : null;
  return {
    id,
    kind,
    sessionID,
    status,
    title,
    startedAt: asNumber(time?.['started']),
    completedAt: asNumber(time?.['completed']),
    shellID: asNonEmptyString(raw['shellID']),
    command: asNonEmptyString(raw['command']),
    childSessionID: asNonEmptyString(raw['childSessionID']),
  };
}

export function decodePermissionRequest(raw: unknown): OpenCodePermissionRequest | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']);
  const sessionID = asNonEmptyString(raw['sessionID']);
  if (id === null || sessionID === null) return null;
  const action = asNonEmptyString(raw['action']) ?? 'tool';
  const resources = Array.isArray(raw['resources'])
    ? raw['resources'].filter((r): r is string => typeof r === 'string')
    : [];
  const save = Array.isArray(raw['save'])
    ? raw['save'].filter((r): r is string => typeof r === 'string')
    : [];
  const source = isRecord(raw['source']) ? raw['source'] : null;
  return {
    id,
    sessionID,
    action,
    resources,
    save,
    message: asNonEmptyString(raw['message']),
    sourceId: asNonEmptyString(source?.['id']),
    sourceMessageId: asNonEmptyString(source?.['messageID']),
  };
}

function decodeFormCondition(raw: unknown): OpenCodeFormCondition | null {
  if (!isRecord(raw)) return null;
  const key = asNonEmptyString(raw['key']);
  const op = raw['op'] === 'eq' || raw['op'] === 'neq' ? raw['op'] : null;
  const value = raw['value'];
  if (
    key === null ||
    op === null ||
    (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
  ) {
    return null;
  }
  return { key, op, value };
}

function decodeFormOption(raw: unknown): OpenCodeFormOption | null {
  if (!isRecord(raw)) return null;
  const value = asString(raw['value']);
  if (value === null) return null;
  const label = asNonEmptyString(raw['label']) ?? value;
  const description = asNonEmptyString(raw['description']);
  return { value, label, description };
}

function decodeFormField(raw: unknown): OpenCodeFormField | null {
  if (!isRecord(raw)) return null;
  const key = asNonEmptyString(raw['key']);
  if (key === null) return null;
  const title = asNonEmptyString(raw['title']) ?? key;
  const description = asNonEmptyString(raw['description']);
  const type = asNonEmptyString(raw['type']) ?? 'string';
  const required = asBoolean(raw['required']) ?? false;
  const hidden = asBoolean(raw['hidden']) ?? false;
  const custom = asBoolean(raw['custom']) ?? false;
  const placeholder = asNonEmptyString(raw['placeholder']);
  const rawDefault = raw['default'];
  const defaultValue =
    typeof rawDefault === 'string' ||
    typeof rawDefault === 'number' ||
    typeof rawDefault === 'boolean'
      ? rawDefault
      : null;
  const url = asNonEmptyString(raw['url']);
  const options = Array.isArray(raw['options'])
    ? raw['options'].map(decodeFormOption).filter((o): o is OpenCodeFormOption => o !== null)
    : [];
  const when = Array.isArray(raw['when'])
    ? raw['when'].map(decodeFormCondition).filter((c): c is OpenCodeFormCondition => c !== null)
    : [];
  return {
    key,
    title,
    description,
    type,
    required,
    hidden,
    custom,
    placeholder,
    defaultValue,
    url,
    options,
    when,
  };
}

export function decodeFormInfo(raw: unknown): OpenCodeFormInfo | null {
  if (!isRecord(raw)) return null;
  const id = asNonEmptyString(raw['id']);
  const sessionID = asNonEmptyString(raw['sessionID']);
  if (id === null || sessionID === null) return null;
  const title = asNonEmptyString(raw['title']) ?? 'Questions';
  const description = asNonEmptyString(raw['description']);
  const metadata = isRecord(raw['metadata']) ? raw['metadata'] : null;
  const tool = isRecord(metadata?.['tool']) ? metadata['tool'] : null;
  const toolUseId = asNonEmptyString(tool?.['id']);
  const fields = Array.isArray(raw['fields'])
    ? raw['fields'].map(decodeFormField).filter((f): f is OpenCodeFormField => f !== null)
    : [];
  return {
    id,
    sessionID,
    title,
    description,
    toolUseId,
    fields,
  };
}

export function decodeV2Event(raw: unknown): OpenCodeV2Event | null {
  if (!isRecord(raw)) return null;
  const type = asNonEmptyString(raw['type']);
  if (type === null) return null;
  const data = isRecord(raw['data']) ? raw['data'] : {};
  const created = asNumber(raw['created']);
  return { type, data, created };
}

/**
 * Pure LF/CRLF SSE frame parser. Yields decoded `OpenCodeV2Event` frames from arbitrary UTF-8
 * chunks, ignoring `: heartbeat` comments and blank lines, joining multi-line `data:` fields.
 */
export function createSseEventParser(): {
  readonly push: (chunk: string) => readonly OpenCodeV2Event[];
  readonly flush: () => readonly OpenCodeV2Event[];
} {
  let pending = '';
  let dataLines: string[] = [];

  const dispatchEvent = (events: OpenCodeV2Event[]) => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (payload.length === 0) return;
    try {
      const parsed = JSON.parse(payload) as unknown;
      const decoded = decodeV2Event(parsed);
      if (decoded !== null) events.push(decoded);
    } catch {
      // Ignore malformed SSE JSON frames defensively.
    }
  };

  const processLine = (rawLine: string, events: OpenCodeV2Event[]) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      dispatchEvent(events);
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const rest = line.slice(5);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
  };

  return {
    push(chunk: string): readonly OpenCodeV2Event[] {
      const events: OpenCodeV2Event[] = [];
      pending += chunk;
      let nl = pending.indexOf('\n');
      while (nl >= 0) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        processLine(line, events);
        nl = pending.indexOf('\n');
      }
      return events;
    },
    flush(): readonly OpenCodeV2Event[] {
      const events: OpenCodeV2Event[] = [];
      if (pending.length > 0) {
        processLine(pending, events);
        pending = '';
      }
      dispatchEvent(events);
      return events;
    },
  };
}

function parseErrorPayload(
  status: number,
  method: string,
  path: string,
  bodyText: string,
): OpenCodeHttpError {
  let tag: string | null = null;
  let message = bodyText.trim();
  if (message.length > 0) {
    try {
      const parsed = JSON.parse(message) as unknown;
      if (isRecord(parsed)) {
        tag = asNonEmptyString(parsed['_tag']) ?? asNonEmptyString(parsed['code']);
        const msg =
          asNonEmptyString(parsed['message']) ??
          (isRecord(parsed['error']) ? asNonEmptyString(parsed['error']['message']) : null);
        if (msg !== null) message = msg;
      }
    } catch {
      // Keep plain-text error body.
    }
  }
  if (message.length === 0) {
    message = `HTTP ${status} ${method} ${path}`;
  }
  return new OpenCodeHttpError({ status, method, path, tag, message });
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Percent-encodes `x-opencode-directory` via `encodeURIComponent`, matching OpenCode v2's
 * server-side `decodeURIComponent` and preventing Node `fetch` ByteString errors on non-ASCII
 * or `%`-containing paths.
 */
export function encodeHeaderDirectory(directory: string): string {
  return encodeURIComponent(directory);
}

export function createOpenCodeClient(options: {
  readonly baseUrl: string;
  readonly authHeader: string;
  readonly directory: string;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly requestTimeoutMs?: number | undefined;
}): OpenCodeClient {
  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const encodedDir = encodeURIComponent(options.directory);
  const headerDir = encodeHeaderDirectory(options.directory);
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const buildUrl = (path: string, locationScopedGet: boolean): string => {
    if (!locationScopedGet) return `${baseUrl}${path}`;
    const sep = path.includes('?') ? '&' : '?';
    return `${baseUrl}${path}${sep}location[directory]=${encodedDir}`;
  };

  const request = (
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    opts?: {
      readonly body?: unknown;
      readonly locationScoped?: boolean | undefined;
      readonly expectNoContent?: boolean | undefined;
    },
  ): Effect.Effect<unknown, OpenCodeClientError> =>
    Effect.tryPromise({
      try: async (signal) => {
        const url = buildUrl(path, method === 'GET' && opts?.locationScoped !== false);
        const headers: Record<string, string> = {
          Authorization: options.authHeader,
          'x-opencode-directory': headerDir,
        };
        let bodyStr: string | undefined;
        if (opts?.body !== undefined) {
          headers['content-type'] = 'application/json';
          bodyStr = JSON.stringify(opts.body);
        }
        const combinedSignal =
          requestTimeoutMs > 0
            ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)])
            : signal;
        const response = await fetchFn(url, {
          method,
          headers,
          ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          signal: combinedSignal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw parseErrorPayload(response.status, method, path, text);
        }
        if (opts?.expectNoContent || response.status === 204) {
          return undefined;
        }
        const text = await response.text();
        if (text.trim().length === 0) return undefined;
        return JSON.parse(text) as unknown;
      },
      catch: (error): OpenCodeClientError => {
        if (error instanceof OpenCodeHttpError) return error;
        return new OpenCodeTransportError({
          method,
          path,
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });

  return {
    getModels: () =>
      request('GET', '/api/model').pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data.map(decodeModelInfo).filter((m): m is OpenCodeModelInfo => m !== null)
            : [];
        }),
      ),

    getDefaultModel: () =>
      request('GET', '/api/model/default').pipe(
        Effect.map((raw) => decodeModelInfo(unwrapOpenCodeData(raw))),
      ),

    getProviders: () =>
      request('GET', '/api/provider').pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data.map(decodeProviderInfo).filter((p): p is OpenCodeProviderInfo => p !== null)
            : [];
        }),
      ),

    getAgents: () =>
      request('GET', '/api/agent').pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data.map(decodeAgentInfo).filter((a): a is OpenCodeAgentInfo => a !== null)
            : [];
        }),
      ),

    getSkills: () =>
      request('GET', '/api/skill').pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data.map(decodeSkillInfo).filter((s): s is OpenCodeSkillInfo => s !== null)
            : [];
        }),
      ),

    createSession: (input) =>
      request('POST', '/api/session', {
        body: {
          ...(input.agent !== undefined ? { agent: input.agent } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          location: { directory: input.directory },
        },
      }).pipe(
        Effect.flatMap((raw) => {
          const info = decodeSessionInfo(unwrapOpenCodeData(raw));
          if (info === null) {
            return Effect.fail(
              new OpenCodeTransportError({
                method: 'POST',
                path: '/api/session',
                message: 'Invalid session payload returned by POST /api/session.',
              }),
            );
          }
          return Effect.succeed(info);
        }),
      ),

    getSession: (sessionId) =>
      request('GET', `/api/session/${encodeURIComponent(sessionId)}`).pipe(
        Effect.flatMap((raw) => {
          const info = decodeSessionInfo(unwrapOpenCodeData(raw));
          if (info === null) {
            return Effect.fail(
              new OpenCodeTransportError({
                method: 'GET',
                path: `/api/session/${sessionId}`,
                message: 'Invalid session payload returned by GET /api/session/{id}.',
              }),
            );
          }
          return Effect.succeed(info);
        }),
      ),

    listChildSessions: (parentId, limit = 100) =>
      request(
        'GET',
        `/api/session?parentID=${encodeURIComponent(parentId)}&limit=${Math.min(limit, 100)}`,
      ).pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data.map(decodeSessionInfo).filter((s): s is OpenCodeSessionInfo => s !== null)
            : [];
        }),
      ),

    listMessages: (sessionId, opts) => {
      const clampedLimit = Math.max(1, Math.min(200, opts.limit));
      // OpenCode v2 rejects combining `cursor` with `order` (HTTP 400 InvalidCursorError).
      const query =
        opts.cursor !== undefined
          ? `cursor=${encodeURIComponent(opts.cursor)}&limit=${clampedLimit}`
          : `order=desc&limit=${clampedLimit}`;
      return request('GET', `/api/session/${encodeURIComponent(sessionId)}/message?${query}`).pipe(
        Effect.map((raw) => {
          const root = isRecord(raw) ? raw : null;
          const dataRaw = root && 'data' in root ? root['data'] : raw;
          const cursor = root && isRecord(root['cursor']) ? root['cursor'] : null;
          const data = Array.isArray(dataRaw) ? dataRaw.filter(isRecord) : [];
          return {
            data,
            nextCursor: asNonEmptyString(cursor?.['next']),
            previousCursor: asNonEmptyString(cursor?.['previous']),
          };
        }),
      );
    },

    prompt: (sessionId, input) =>
      request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, {
        body: {
          text: input.text,
          delivery: input.delivery,
          ...(input.files && input.files.length > 0 ? { files: input.files } : {}),
          ...(input.skills && input.skills.length > 0 ? { skills: input.skills } : {}),
        },
      }).pipe(
        Effect.flatMap((raw) => {
          const data = unwrapOpenCodeData(raw);
          const id = isRecord(data) ? asNonEmptyString(data['id']) : null;
          if (id === null) {
            return Effect.fail(
              new OpenCodeTransportError({
                method: 'POST',
                path: `/api/session/${sessionId}/prompt`,
                message: 'Missing inbox id in POST /api/session/{id}/prompt response.',
              }),
            );
          }
          return Effect.succeed({ id });
        }),
      ),

    interrupt: (sessionId) =>
      request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
        expectNoContent: true,
      }).pipe(Effect.asVoid),

    compact: (sessionId) =>
      request('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, {
        body: {},
        expectNoContent: true,
      }).pipe(Effect.asVoid),

    setAgent: (sessionId, agentId) =>
      request('POST', `/api/session/${encodeURIComponent(sessionId)}/agent`, {
        body: { agent: agentId },
        expectNoContent: true,
      }).pipe(Effect.asVoid),

    setModel: (sessionId, model) =>
      request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, {
        body: { model },
        expectNoContent: true,
      }).pipe(Effect.asVoid),

    listPermissions: (sessionId) =>
      request('GET', `/api/session/${encodeURIComponent(sessionId)}/permission`).pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data
                .map(decodePermissionRequest)
                .filter((p): p is OpenCodePermissionRequest => p !== null)
            : [];
        }),
      ),

    replyPermission: (sessionId, requestId, decision) =>
      request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
        { body: { decision }, expectNoContent: true },
      ).pipe(Effect.asVoid),

    listForms: (sessionId) =>
      request('GET', `/api/session/${encodeURIComponent(sessionId)}/form`).pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data.map(decodeFormInfo).filter((f): f is OpenCodeFormInfo => f !== null)
            : [];
        }),
      ),

    replyForm: (sessionId, formId, answer) =>
      request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`,
        { body: { answer }, expectNoContent: true },
      ).pipe(Effect.asVoid),

    cancelForm: (sessionId, formId) =>
      request(
        'DELETE',
        `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`,
        { expectNoContent: true },
      ).pipe(Effect.asVoid),

    getContextUsage: (sessionId) =>
      request(
        'GET',
        `/api/experimental/session/${encodeURIComponent(sessionId)}/context/usage`,
      ).pipe(Effect.map((raw) => decodeContextUsageInfo(unwrapOpenCodeData(raw)))),

    listJobs: (sessionId, opts) => {
      const descendants = opts?.descendants ? '&descendants=true' : '';
      return request(
        'GET',
        `/api/experimental/job?sessionID=${encodeURIComponent(sessionId)}${descendants}`,
      ).pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          return Array.isArray(data)
            ? data.map(decodeJobInfo).filter((j): j is OpenCodeJobInfo => j !== null)
            : [];
        }),
      );
    },

    cancelJob: (jobId) =>
      request('POST', `/api/experimental/job/${encodeURIComponent(jobId)}/cancel`, {
        expectNoContent: true,
      }).pipe(Effect.asVoid),

    getDiff: (sessionId, fromMessageId, toMessageId) => {
      const params = new URLSearchParams({ from: fromMessageId });
      if (toMessageId !== undefined) params.set('to', toMessageId);
      return request(
        'GET',
        `/api/session/${encodeURIComponent(sessionId)}/diff?${params.toString()}`,
      ).pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          const list = Array.isArray(data)
            ? data
            : isRecord(data) && Array.isArray(data['files'])
              ? data['files']
              : [];
          const files: OpenCodeDiffFile[] = [];
          for (const item of list) {
            if (!isRecord(item)) continue;
            const filePath =
              asNonEmptyString(item['path']) ??
              asNonEmptyString(item['file']) ??
              asNonEmptyString(item['filename']);
            if (filePath === null) continue;
            files.push({
              path: filePath,
              additions: asNumber(item['additions']) ?? 0,
              deletions: asNumber(item['deletions']) ?? 0,
            });
          }
          return files;
        }),
      );
    },

    stageRevert: (sessionId, input) =>
      request('POST', `/api/session/${encodeURIComponent(sessionId)}/revert/stage`, {
        body: { messageID: input.messageID, files: input.files },
      }).pipe(
        Effect.map((raw) => {
          const data = unwrapOpenCodeData(raw);
          const record = isRecord(data) ? data : {};
          const rawFiles = Array.isArray(record['files']) ? record['files'] : [];
          const files: string[] = [];
          for (const entry of rawFiles) {
            if (typeof entry === 'string') files.push(entry);
            else if (isRecord(entry)) {
              const p = asNonEmptyString(entry['path']) ?? asNonEmptyString(entry['file']);
              if (p !== null) files.push(p);
            }
          }
          return {
            messageID: asNonEmptyString(record['messageID']) ?? input.messageID,
            files,
          };
        }),
      ),

    commitRevert: (sessionId) =>
      request('POST', `/api/session/${encodeURIComponent(sessionId)}/revert/commit`, {
        expectNoContent: true,
      }).pipe(Effect.asVoid),

    clearRevert: (sessionId) =>
      request('DELETE', `/api/session/${encodeURIComponent(sessionId)}/revert`, {
        expectNoContent: true,
      }).pipe(Effect.asVoid),

    streamEvents: (streamOpts) =>
      Stream.callback<OpenCodeV2Event, OpenCodeClientError>((queue) =>
        Effect.gen(function* () {
          const controller = new AbortController();
          const url = buildUrl('/api/event', true);
          const parser = createSseEventParser();

          // Register abort as a real Scope finalizer (in Effect 4.0.2, `Stream.callback`
          // discards its return value instead of running it on teardown).
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              controller.abort();
            }),
          );

          yield* Effect.sync(() => {
            void (async () => {
              try {
                const response = await fetchFn(url, {
                  method: 'GET',
                  headers: {
                    Authorization: options.authHeader,
                    'x-opencode-directory': headerDir,
                    Accept: 'text/event-stream',
                  },
                  signal: controller.signal,
                });
                if (!response.ok) {
                  const text = await response.text().catch(() => '');
                  Queue.failCauseUnsafe(
                    queue,
                    Cause.fail(parseErrorPayload(response.status, 'GET', '/api/event', text)),
                  );
                  return;
                }
                streamOpts?.onOpen?.();
                if (response.body === null) {
                  Queue.endUnsafe(queue);
                  return;
                }
                const reader = response.body.getReader();
                const decoder = new TextDecoder('utf-8');
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  const chunk = decoder.decode(value, { stream: true });
                  for (const ev of parser.push(chunk)) {
                    Queue.offerUnsafe(queue, ev);
                  }
                }
                const tail = decoder.decode();
                if (tail.length > 0) {
                  for (const ev of parser.push(tail)) {
                    Queue.offerUnsafe(queue, ev);
                  }
                }
                for (const ev of parser.flush()) {
                  Queue.offerUnsafe(queue, ev);
                }
                Queue.endUnsafe(queue);
              } catch (error) {
                if (controller.signal.aborted) {
                  Queue.endUnsafe(queue);
                  return;
                }
                Queue.failCauseUnsafe(
                  queue,
                  Cause.fail(
                    new OpenCodeTransportError({
                      method: 'GET',
                      path: '/api/event',
                      message: error instanceof Error ? error.message : String(error),
                    }),
                  ),
                );
              }
            })();
          });
        }),
      ),
  };
}
