/**
 * Shared deterministic tool classifier and spawn interceptor for all SDK drivers.
 *
 * Stage 1: Spawn interception (workflows, subagents, background shells, named markdown artifacts).
 * Stage 2: Best-effort tool categorization (`explore` -> `skill` -> `write` -> `cmd`).
 * Stage 3: Typed `ToolResultDetail` extraction (`diff` | `command` | `output`).
 */
import { basename, dirname } from 'node:path';

import type {
  DynamicWorkflowState,
  SpawnRecord,
  ToolCategory,
  ToolResultDetail,
} from './contract.js';

export interface SubagentSpawnMeta {
  readonly title?: string | null | undefined;
  readonly subtitle?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly prompt?: string | null | undefined;
  readonly canReply?: boolean | undefined;
  readonly canStop?: boolean | undefined;
}

export interface ClassifyToolCallInput {
  readonly toolUseId: string;
  readonly name: string;
  readonly rawInput?: Record<string, unknown> | null | undefined;
  readonly inputText?: string | undefined;
  readonly kindHint?: string | null | undefined;
  readonly categoryHint?: ToolCategory | null | undefined;
  readonly subagentMeta?: SubagentSpawnMeta | undefined;
  readonly parentToolUseId: string | null;
  readonly startedAt: number;
}

export interface ClassifiedToolCall {
  readonly category: ToolCategory;
  readonly summary: string;
  readonly spawn: SpawnRecord | null;
  /** True when the tool call is fully intercepted as a spawn (no normal tool row needed). */
  readonly interceptedOnly: boolean;
}

const SKILL_MD_RE = /skill\.md/i;
const WRITE_TOKENS = new Set(['edit', 'write', 'patch', 'replace', 'notebook']);
const MUTATING_CMD_TOKENS = new Set([
  'update',
  'set',
  'delete',
  'remove',
  'create',
  'send',
  'post',
  'submit',
  'put',
  'kill',
  'stop',
  'run',
  'exec',
  'execute',
  'apply',
  'publish',
  'deploy',
]);
const EXPLORE_TOKENS = new Set([
  'read',
  'glob',
  'grep',
  'search',
  'find',
  'list',
  'ls',
  'fetch',
  'web',
  'view',
  'inspect',
  'question',
]);
const SKILL_NAME_FIELDS = ['skill', 'Skill', 'name'] as const;
const PATH_TARGET_FIELDS = ['file_path', 'Path', 'path', 'TargetFile'] as const;
const COMMAND_TARGET_FIELDS = ['command', 'CommandLine', 'cmd'] as const;
const EXPLORE_TARGET_FIELDS = [
  ...PATH_TARGET_FIELDS,
  'pattern',
  'query',
  'url',
  'DirectoryPath',
] as const;
const SKILL_TARGET_FIELDS = [...PATH_TARGET_FIELDS, ...COMMAND_TARGET_FIELDS] as const;
const PARTIAL_SUMMARY_FIELDS = Array.from(
  new Set<string>([...SKILL_NAME_FIELDS, ...EXPLORE_TARGET_FIELDS, ...COMMAND_TARGET_FIELDS]),
);
const PARTIAL_INPUT_KEY_RE = new RegExp(
  `"(${PARTIAL_SUMMARY_FIELDS.join('|')})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`,
  'g',
);
const SPAWN_TOOL_NAMES = new Set(['Workflow', 'run_workflow', 'Agent', 'Task']);

export function isSpawnToolName(name: string): boolean {
  return SPAWN_TOOL_NAMES.has(name);
}

const unescapePartialJsonString = (raw: string): string =>
  raw.replace(
    /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g,
    (_match, hex: string | undefined, ch: string | undefined) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      switch (ch) {
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        case 'b':
          return '\b';
        case 'f':
          return '\f';
        default:
          return ch ?? '';
      }
    },
  );

/**
 * Best-effort parser for an in-flight tool call's partial JSON string. Uses `JSON.parse` when
 * valid and otherwise scrapes the classifier's known target fields from the streamed prefix.
 */
export function parsePartialToolInput(partialJson: string): Record<string, unknown> {
  if (partialJson.length === 0) return {};
  try {
    const parsed = JSON.parse(partialJson) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Still streaming: extract any known target string fields that have begun streaming.
  }
  const fields: Record<string, unknown> = {};
  PARTIAL_INPUT_KEY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PARTIAL_INPUT_KEY_RE.exec(partialJson)) !== null) {
    const key = match[1];
    const rawValue = match[2];
    if (key !== undefined && rawValue !== undefined && !(key in fields)) {
      const value = unescapePartialJsonString(rawValue);
      if (value.trim().length > 0) fields[key] = value;
    }
  }
  return fields;
}

/** Classifies and summarizes a tool call while its JSON arguments are still streaming in. */
export function classifyStreamingToolCall(
  name: string,
  partialJson: string,
): { readonly category: ToolCategory; readonly summary: string } {
  const input = parsePartialToolInput(partialJson);
  const category = classifyToolCategory(name, { input });
  const summary = summarizeToolCall(name, category, input);
  return { category, summary };
}

export interface ClassifyToolCategoryOptions {
  readonly kindHint?: string | null | undefined;
  readonly categoryHint?: ToolCategory | null | undefined;
  readonly input?: Record<string, unknown> | null | undefined;
}

function tokenizeToolName(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());
}

const ARTIFACT_PATH_PATTERNS = [
  /(?:^|\/)scratch\/.+\.md$/i,
  /(?:^|\/)docs\/.+\.md$/i,
  /\.plan\.md$/i,
  /(?:^|\/)README\.md$/i,
  /(?:^|\/)brain\/[^/]+\/[^/]+\.md$/i,
];

function parseInputObject(
  rawInput: Record<string, unknown> | null | undefined,
  inputText: string | undefined,
): Record<string, unknown> {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return rawInput;
  }
  if (!inputText) return {};
  try {
    const parsed = JSON.parse(inputText) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stringField(obj: Record<string, unknown>, ...keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return null;
}

function isNamedMarkdownArtifact(filePath: string): boolean {
  if (!filePath.toLowerCase().endsWith('.md')) return false;
  return ARTIFACT_PATH_PATTERNS.some((pattern) => pattern.test(filePath));
}

function mentionsSkillDoc(input: Record<string, unknown>): boolean {
  for (const key of SKILL_TARGET_FIELDS) {
    const val = input[key];
    if (typeof val === 'string' && SKILL_MD_RE.test(val)) return true;
  }
  return false;
}

function summarizeSkillTarget(name: string, input: Record<string, unknown>): string {
  const direct = stringField(input, ...SKILL_NAME_FIELDS);
  if (direct) return direct;
  const path = stringField(input, ...PATH_TARGET_FIELDS);
  if (path) {
    const parent = basename(dirname(path));
    return parent && parent !== '.' && parent !== '/'
      ? `${parent}/${basename(path)}`
      : basename(path);
  }
  const cmd = stringField(input, ...COMMAND_TARGET_FIELDS);
  if (cmd) {
    const match = cmd.match(/([^\s"'`]*skill\.md)/i);
    if (match?.[1]) {
      const parent = basename(dirname(match[1]));
      return parent && parent !== '.' && parent !== '/'
        ? `${parent}/${basename(match[1])}`
        : basename(match[1]);
    }
  }
  return name;
}

export function classifyToolCategory(
  name: string,
  options: ClassifyToolCategoryOptions = {},
): ToolCategory {
  const tokens = tokenizeToolName(name);
  const isWriteName = !tokens.includes('todo') && tokens.some((token) => WRITE_TOKENS.has(token));

  // Explicit write signals always win so edits to SKILL.md (or files mentioning SKILL.md)
  // keep their diff details and named-markdown artifact interception.
  if (
    options.categoryHint === 'write' ||
    options.kindHint === 'edit' ||
    options.kindHint === 'write' ||
    isWriteName
  ) {
    return 'write';
  }

  if (
    tokens.some((token) => token === 'skill' || token === 'skills') ||
    mentionsSkillDoc(options.input ?? {})
  ) {
    return 'skill';
  }

  if (options.categoryHint) {
    return options.categoryHint;
  }
  if (options.kindHint === 'read' || options.kindHint === 'search') {
    return 'explore';
  }
  if (tokens.some((token) => MUTATING_CMD_TOKENS.has(token))) {
    return 'cmd';
  }
  if (tokens.some((token) => EXPLORE_TOKENS.has(token))) {
    return 'explore';
  }
  return 'cmd';
}

export function summarizeToolCall(
  name: string,
  category: ToolCategory,
  input: Record<string, unknown>,
): string {
  if (category === 'skill') {
    const target = summarizeSkillTarget(name, input);
    return target.length > 96 ? `${target.slice(0, 93)}...` : target;
  }
  if (tokenizeToolName(name).includes('question')) {
    const questions = Array.isArray(input['questions']) ? input['questions'] : [];
    const first: unknown = questions[0];
    const question =
      typeof first === 'object' && first !== null
        ? stringField(first as Record<string, unknown>, 'question', 'header')
        : null;
    const text = question ?? name;
    return text.length > 96 ? `${text.slice(0, 93)}...` : text;
  }
  if (category === 'explore') {
    const target = stringField(input, ...EXPLORE_TARGET_FIELDS) ?? name;
    return target.length > 96 ? `${target.slice(0, 93)}...` : target;
  }
  if (category === 'write') {
    const filePath = stringField(input, ...PATH_TARGET_FIELDS);
    return filePath ? basename(filePath) : name;
  }
  const cmd = stringField(input, ...COMMAND_TARGET_FIELDS) ?? name;
  const firstLine = cmd.split('\n', 1)[0] ?? cmd;
  return firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine;
}

export function classifyToolCall(call: ClassifyToolCallInput): ClassifiedToolCall {
  const input = parseInputObject(call.rawInput, call.inputText);

  // Stage 1: Spawn interception (runs before normal tool classification)
  if (call.name === 'Workflow') {
    const title = stringField(input, 'description', 'name') ?? 'Dynamic workflow';
    const workflow: DynamicWorkflowState = {
      runId: call.toolUseId,
      taskId: null,
      workflowName: title,
      status: 'running',
      tabs: ['ledger', 'timeline', 'script'],
      script: stringField(input, 'script', 'code'),
      scriptLanguage: 'javascript',
      phases: [],
      agents: [],
      startedAt: call.startedAt,
      endedAt: null,
      totalTokens: null,
      totalToolCalls: null,
      summary: null,
    };
    return {
      category: 'cmd',
      summary: title,
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'workflow',
        title,
        subtitle: null,
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: true,
        workflow,
      },
    };
  }

  if (call.name === 'run_workflow') {
    const title = stringField(input, 'Description') ?? 'Workflow';
    const script = stringField(input, 'Script');
    const workflow: DynamicWorkflowState = {
      runId: call.toolUseId,
      taskId: null,
      workflowName: title,
      status: 'running',
      tabs: ['script'],
      script,
      scriptLanguage: 'python',
      phases: [],
      agents: [],
      startedAt: call.startedAt,
      endedAt: null,
      totalTokens: null,
      totalToolCalls: null,
      summary: null,
    };
    return {
      category: 'cmd',
      summary: title,
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'workflow',
        title,
        subtitle: stringField(input, 'ScriptPath'),
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: false,
        workflow,
      },
    };
  }

  if (call.name === 'Agent' || call.name === 'Task') {
    const meta = call.subagentMeta;
    const title =
      meta?.title ?? stringField(input, 'description', 'name', 'subagent_type') ?? 'Sub-agent';
    const subtitle =
      meta?.subtitle !== undefined ? meta.subtitle : stringField(input, 'subagent_type');
    const model = meta?.model !== undefined ? meta.model : stringField(input, 'model');
    const effort =
      meta?.effort !== undefined ? meta.effort : stringField(input, 'effort', 'reasoningEffort');
    const prompt = meta?.prompt !== undefined ? meta.prompt : stringField(input, 'prompt');
    return {
      category: 'cmd',
      summary: title,
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'subagent',
        title,
        subtitle,
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: meta?.canReply ?? false,
        canStop: meta?.canStop ?? true,
        ...(model !== null ? { model } : {}),
        ...(effort !== null ? { effort } : {}),
        ...(prompt !== null ? { prompt } : {}),
        entries: [],
      },
    };
  }

  if (
    call.name === 'collabAgentToolCall' ||
    call.name === 'subAgentActivity' ||
    call.name === 'invoke_subagent' ||
    call.name === 'swarm'
  ) {
    const meta = call.subagentMeta;
    const title =
      meta?.title ??
      stringField(input, 'Role', 'role', 'description', 'name', 'agentPath', 'TypeName') ??
      'Sub-agent';
    const subtitle =
      meta?.subtitle !== undefined
        ? meta.subtitle
        : stringField(input, 'TypeName', 'agentPath', 'role');
    const rawModel = meta?.model !== undefined ? meta.model : stringField(input, 'model', 'Model');
    const model = rawModel === 'inherit' ? null : rawModel;
    const effort =
      meta?.effort !== undefined ? meta.effort : stringField(input, 'reasoningEffort', 'effort');
    const prompt =
      meta?.prompt !== undefined ? meta.prompt : stringField(input, 'prompt', 'Prompt', 'brief');
    return {
      category: 'cmd',
      summary: title,
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'subagent',
        title,
        subtitle,
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: meta?.canReply ?? false,
        canStop: meta?.canStop ?? false,
        ...(model !== null ? { model } : {}),
        ...(effort !== null ? { effort } : {}),
        ...(prompt !== null ? { prompt } : {}),
        entries: [],
      },
    };
  }

  if (call.name === 'Bash' && input.run_in_background === true) {
    const cmd = stringField(input, 'command');
    return {
      category: 'cmd',
      summary: summarizeToolCall(call.name, 'cmd', input),
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'shell',
        title: stringField(input, 'description') ?? cmd?.split('\n', 1)[0] ?? 'Background shell',
        subtitle: cmd,
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: true,
        outputTail: '',
        ...(cmd !== null ? { command: cmd } : {}),
      },
    };
  }

  if (call.name === 'run_command' && input.IsDaemon === true) {
    const cmd = stringField(input, 'CommandLine');
    return {
      category: 'cmd',
      summary: summarizeToolCall(call.name, 'cmd', input),
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'shell',
        title: stringField(input, 'toolSummary') ?? cmd?.split('\n', 1)[0] ?? 'Background shell',
        subtitle: cmd,
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: false,
        outputTail: '',
        ...(cmd !== null ? { command: cmd } : {}),
      },
    };
  }

  // Stage 2: Best-effort tool classification (`explore` -> `skill` -> `write` -> `cmd`)
  const category = classifyToolCategory(call.name, {
    kindHint: call.kindHint,
    categoryHint: call.categoryHint,
    input,
  });
  const summary = summarizeToolCall(call.name, category, input);

  // Named markdown artifact produces BOTH a normal write row AND an artifact SpawnRecord
  if (category === 'write') {
    const filePath = stringField(input, 'file_path', 'Path', 'path', 'TargetFile');
    if (filePath && isNamedMarkdownArtifact(filePath)) {
      const markdownText =
        stringField(input, 'content', 'Content', 'new_string', 'Replacement') ?? '';
      return {
        category,
        summary,
        interceptedOnly: false,
        spawn: {
          id: `artifact:${filePath}`,
          kind: 'artifact',
          title: basename(filePath),
          subtitle: filePath,
          status: 'completed',
          parentToolUseId: call.parentToolUseId,
          startedAt: call.startedAt,
          endedAt: call.startedAt,
          canReply: false,
          canStop: false,
          artifactPath: filePath,
          outputTail: markdownText,
        },
      };
    }
  }

  return { category, summary, spawn: null, interceptedOnly: false };
}

export interface ExtractToolResultDetailInput {
  readonly category: ToolCategory;
  readonly toolName: string;
  readonly rawInput?: Record<string, unknown> | null | undefined;
  readonly content: string;
  readonly exitCode?: number | null | undefined;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly before?: string | undefined;
  readonly after?: string | undefined;
}

/** Stage 3: Deterministic typed `ToolResultDetail` extraction. */
export function extractToolResultDetail(input: ExtractToolResultDetailInput): ToolResultDetail {
  const raw = input.rawInput ?? {};
  if (input.category === 'write') {
    const path = stringField(raw, 'file_path', 'Path', 'path', 'TargetFile') ?? input.toolName;
    let before = input.before ?? stringField(raw, 'old_string', 'Target') ?? undefined;
    let after =
      input.after ??
      stringField(raw, 'new_string', 'Replacement', 'content', 'Content') ??
      undefined;
    if (before === undefined && after === undefined && Array.isArray(raw['Edits'])) {
      const edits = raw['Edits'].filter(
        (e): e is Record<string, unknown> => typeof e === 'object' && e !== null,
      );
      if (edits.length > 0) {
        const targets = edits
          .map((e) => stringField(e, 'Target', 'old_string'))
          .filter((v): v is string => v !== null);
        const replacements = edits
          .map((e) => stringField(e, 'Replacement', 'new_string'))
          .filter((v): v is string => v !== null);
        if (targets.length > 0) before = targets.join('\n---\n');
        if (replacements.length > 0) after = replacements.join('\n---\n');
      }
    }
    const unified = input.unifiedDiff ?? undefined;
    if (before !== undefined || after !== undefined || unified !== undefined) {
      return {
        kind: 'diff',
        label: basename(path),
        path,
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(unified !== undefined ? { unified } : {}),
      };
    }
  }

  if (
    input.category === 'cmd' ||
    (input.category === 'skill' && stringField(raw, 'command', 'CommandLine', 'cmd') !== null)
  ) {
    const command = stringField(raw, 'command', 'CommandLine', 'cmd') ?? input.toolName;
    const firstLine = command.split('\n', 1)[0] ?? command;
    const label = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
    const cwd = stringField(raw, 'cwd', 'Cwd') ?? undefined;
    return {
      kind: 'command',
      label,
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      exitCode: input.exitCode ?? null,
      stdout: input.stdout ?? input.content,
      ...(input.stderr !== undefined ? { stderr: input.stderr } : {}),
    };
  }

  const target =
    stringField(raw, 'file_path', 'Path', 'path', 'pattern', 'query', 'url') ?? input.toolName;
  return {
    kind: 'output',
    label: target.length > 72 ? `${target.slice(0, 69)}...` : target,
    text: input.content,
  };
}
