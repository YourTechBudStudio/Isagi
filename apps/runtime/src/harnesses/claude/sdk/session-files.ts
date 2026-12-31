/** Where Claude Code keeps a session's files. Read-only; the layout is Claude's own. */
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { nativeClaudeTranscriptPath } from '../conversation.js';

export function resolveClaudeSessionProjectDir(
  sessionId: string,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): { readonly projectDir: string; readonly sessionJsonlPath: string } {
  const home = environment?.HOME || homedir();
  const claudeDirectory = environment?.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const directJsonl = nativeClaudeTranscriptPath({
    claudeDirectory,
    cwd,
    harnessSessionId: sessionId,
  });
  if (existsSync(directJsonl)) {
    return { projectDir: dirname(directJsonl), sessionJsonlPath: directJsonl };
  }
  const directProjectDir = dirname(directJsonl);
  if (existsSync(join(directProjectDir, sessionId, 'workflows'))) {
    return { projectDir: directProjectDir, sessionJsonlPath: directJsonl };
  }
  // Fallback scan across `<claudeDirectory>/projects/*` (matches `discoverNativeTranscriptPaths` in conversation.ts)
  const projectsRoot = join(claudeDirectory, 'projects');
  if (existsSync(projectsRoot)) {
    try {
      for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidateDir = join(projectsRoot, entry.name);
        const candidateJsonl = join(candidateDir, `${sessionId}.jsonl`);
        if (existsSync(candidateJsonl) || existsSync(join(candidateDir, sessionId, 'workflows'))) {
          return { projectDir: candidateDir, sessionJsonlPath: candidateJsonl };
        }
      }
    } catch {
      // ignore unreadable projects directory
    }
  }
  return { projectDir: directProjectDir, sessionJsonlPath: directJsonl };
}

/** Whether a native ID (an agent's or a workflow run's) can name a file without leaving its folder. */
export function isSafePathSegment(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}
