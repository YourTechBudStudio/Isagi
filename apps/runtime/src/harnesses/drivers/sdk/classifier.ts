/**
 * Shared deterministic tool classifier and spawn interceptor for all SDK drivers.
 *
 * Stage 1: Spawn interception (workflows, subagents, background shells, named markdown artifacts).
 * Stage 2: Normal tool categorization in fixed workflow order (`explore` -> `write` -> `cmd`).
 * Stage 3: Typed `ToolResultDetail` extraction (`diff` | `command` | `output`).
 */
import { basename } from 'node:path';

import type {
  DynamicWorkflowState,
  SpawnRecord,
  ToolCategory,
  ToolResultDetail,
} from './contract.js';

export interface ClassifyToolCallInput {
  readonly toolUseId: string;
  readonly name: string;
  readonly rawInput?: Record<string, unknown> | null | undefined;
  readonly inputText?: string | undefined;
  readonly kindHint?: string | null | undefined;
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

const EXPLORE_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'Find',
  'WebSearch',
  'WebFetch',
  'read_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'search_web',
  'ViewImage',
]);

/**
 * Tools that ask the user rather than act. The question itself is an interaction; its row is information gathering,
 * so it counts with `explore`, never as a command, and its summary is the first question.
 */
const QUESTION_TOOLS = new Set(['AskUserQuestion']);

const WRITE_TOOLS = new Set([
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'edit_file',
  'write_file',
  'replace_file_content',
]);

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

export function classifyToolCategory(name: string, kindHint?: string | null): ToolCategory {
  if (
    kindHint === 'read' ||
    kindHint === 'search' ||
    EXPLORE_TOOLS.has(name) ||
    QUESTION_TOOLS.has(name)
  ) {
    return 'explore';
  }
  if (kindHint === 'edit' || kindHint === 'write' || WRITE_TOOLS.has(name)) {
    return 'write';
  }
  return 'cmd';
}

export function summarizeToolCall(
  name: string,
  category: ToolCategory,
  input: Record<string, unknown>,
): string {
  if (QUESTION_TOOLS.has(name)) {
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
    const target =
      stringField(input, 'file_path', 'Path', 'path', 'pattern', 'query', 'url', 'DirectoryPath') ??
      name;
    return target.length > 96 ? `${target.slice(0, 93)}...` : target;
  }
  if (category === 'write') {
    const filePath = stringField(input, 'file_path', 'Path', 'path', 'TargetFile');
    return filePath ? basename(filePath) : name;
  }
  const cmd = stringField(input, 'command', 'CommandLine', 'cmd') ?? name;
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
    const title = stringField(input, 'description', 'name', 'subagent_type') ?? 'Sub-agent';
    return {
      category: 'cmd',
      summary: title,
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'subagent',
        title,
        subtitle: stringField(input, 'subagent_type', 'model'),
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: true,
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
    const title =
      stringField(input, 'Role', 'role', 'description', 'name', 'TypeName') ?? 'Sub-agent';
    return {
      category: 'cmd',
      summary: title,
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'subagent',
        title,
        subtitle: stringField(input, 'TypeName', 'model'),
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: false,
        entries: [],
      },
    };
  }

  if (call.name === 'Bash' && input.run_in_background === true) {
    const cmd = stringField(input, 'command') ?? 'Background shell';
    return {
      category: 'cmd',
      summary: summarizeToolCall(call.name, 'cmd', input),
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'shell',
        title: stringField(input, 'description') ?? cmd.split('\n', 1)[0] ?? 'Background shell',
        subtitle: cmd,
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: true,
        outputTail: '',
      },
    };
  }

  if (call.name === 'run_command' && input.IsDaemon === true) {
    const cmd = stringField(input, 'CommandLine') ?? 'Background shell';
    return {
      category: 'cmd',
      summary: summarizeToolCall(call.name, 'cmd', input),
      interceptedOnly: true,
      spawn: {
        id: call.toolUseId,
        kind: 'shell',
        title: stringField(input, 'toolSummary') ?? cmd.split('\n', 1)[0] ?? 'Background shell',
        subtitle: cmd,
        status: 'running',
        parentToolUseId: call.parentToolUseId,
        startedAt: call.startedAt,
        endedAt: null,
        canReply: false,
        canStop: false,
        outputTail: '',
      },
    };
  }

  // Stage 2: Normal tool classification (`explore` -> `write` -> `cmd`)
  const category = classifyToolCategory(call.name, call.kindHint);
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
    const before = input.before ?? stringField(raw, 'old_string', 'Target') ?? undefined;
    const after =
      input.after ??
      stringField(raw, 'new_string', 'Replacement', 'content', 'Content') ??
      undefined;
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

  if (input.category === 'cmd') {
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
