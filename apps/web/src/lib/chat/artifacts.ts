/**
 * Candidate artifacts in an agent reply: the local Markdown/HTML paths and web URLs a reply points
 * to, found from its parsed markdown so fenced and indented code never counts. These are only
 * candidates; the runtime decides which exist (`probeArtifacts`), and the client keeps that answer.
 *
 * Every candidate is spelled the way the rendered reply spells it, so a chip and an inline link
 * look up the same verified artifact: a web link is its `href`, a file link is the path its
 * `.md-file-link` carries in `data-file-path`, less any `#fragment`.
 */
import type { Token } from 'markdown-it';

import {
  BROWSER_FRAGMENT_MAX_LENGTH,
  guiArtifactProbeMaxCandidates,
  type ArtifactDescriptorWire,
  type ArtifactProbeMatchWire,
  type ArtifactUnreadableReason,
} from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { formatRuntimeError } from '../workspace/runtime-data.js';
import { fileReferencePath, isFileReference, markdown } from './markdown.js';

const artifactExtension = /\.(?:md|html?)$/i;
const webUrl = /^https?:\/\/\S+$/i;
const fileUrl = /^file:\/\//i;
/** A path-shaped word: no spaces, no glob or shell characters, and something before the extension. */
const bareFilePath = /^(?:~\/|\.{1,2}\/|\/)?[\w@%+\-.~/]*[\w@%+\-~]\.(?:md|html?)$/i;
const webUrlInText = /https?:\/\/[^\s<>"'`]+/gi;
// Emphasis is already parsed out of text tokens, so `_` and `*` left in a word are part of a name.
const leadingWrap = /^[([{<"']+/;
const trailingWrap = /[)\]}>"'.,;:!?]+$/;
/** An editor-style position after a path: `docs/plan.md:12` or `docs/plan.md:12:3`. */
const linePosition = /:\d+(?::\d+)?$/;

/**
 * A file reference's lookup spelling: its path with any `#fragment`, `?query` or `:line[:column]`
 * dropped, so `[a](docs/a.md#setup)` and `docs/a.md:12` both name `docs/a.md`.
 */
export function fileCandidate(path: string): string {
  return path
    .replace(/[#?].*$/, '')
    .trim()
    .replace(linePosition, '');
}

/** The candidate a rendered link names, or `null` when it cannot be an artifact. */
export function linkCandidate(
  link:
    | { readonly kind: 'web'; readonly href: string }
    | { readonly kind: 'file'; readonly path: string },
): string | null {
  if (link.kind === 'web') return webUrl.test(link.href) ? link.href : null;
  const path = fileCandidate(link.path);
  return artifactExtension.test(path) ? path : null;
}

/**
 * The `#fragment` a rendered link names, without its `#`, or `null`. The runtime puts it on the verified address; one
 * too long for it is dropped, so the link still opens.
 */
export function linkFragment(
  link:
    | { readonly kind: 'web'; readonly href: string }
    | { readonly kind: 'file'; readonly path: string },
): string | null {
  const text = link.kind === 'web' ? link.href : link.path;
  const at = text.indexOf('#');
  const fragment = at === -1 ? '' : text.slice(at + 1);
  return fragment === '' || fragment.length > BROWSER_FRAGMENT_MAX_LENGTH ? null : fragment;
}

function hrefCandidate(href: string): string | null {
  const trimmed = href.trim();
  if (isFileReference(trimmed))
    return linkCandidate({ kind: 'file', path: fileReferencePath(trimmed) });
  return linkCandidate({ kind: 'web', href: trimmed });
}

/**
 * A word of prose (or a whole code span) that names an artifact, as the runtime takes it. Prose
 * words lose surrounding brackets, quotes and punctuation; a code span is taken as written.
 */
function wordCandidate(word: string, unwrap = true): string | null {
  const trimmed = unwrap ? word.replace(leadingWrap, '').replace(trailingWrap, '') : word;
  if (trimmed === '') return null;
  if (webUrl.test(trimmed)) return trimmed;
  if (fileUrl.test(trimmed)) return hrefCandidate(trimmed);
  const path = trimmed.replace(linePosition, '');
  return bareFilePath.test(path) ? path : null;
}

function textCandidates(text: string, add: (candidate: string | null) => void): void {
  for (const match of text.matchAll(webUrlInText)) add(wordCandidate(match[0]));
  for (const word of text.split(/\s+/)) {
    if (!/^[([{<"']*https?:/i.test(word)) add(wordCandidate(word));
  }
}

function inlineCandidates(children: readonly Token[], add: (candidate: string | null) => void) {
  let linkDepth = 0;
  for (const child of children) {
    switch (child.type) {
      case 'link_open':
        linkDepth++;
        add(hrefCandidate(String(child.attrGet('href') ?? '')));
        break;
      case 'link_close':
        linkDepth = Math.max(0, linkDepth - 1);
        break;
      case 'text':
        // A link's label is the link; only its target counts.
        if (linkDepth === 0) textCandidates(child.content, add);
        break;
      case 'code_inline': {
        // A code span counts only when it is wholly one path or URL (`docs/plan.md`).
        const content = child.content.trim();
        if (linkDepth === 0 && !/\s/.test(content)) add(wordCandidate(content, false));
        break;
      }
    }
  }
}

/**
 * The distinct artifact candidates in one reply's markdown, in reading order. Fenced and indented
 * code blocks are skipped: they never produce inline tokens.
 */
export function extractArtifactCandidates(source: string): readonly string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const add = (candidate: string | null) => {
    if (candidate === null || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };
  for (const token of markdown.parse(source, {})) {
    if (token.type === 'inline' && token.children !== null) inlineCandidates(token.children, add);
  }
  return candidates;
}

/** One cached probe answer for a candidate: a matched artifact (possibly unconfirmed), or `null`. */
export interface ArtifactProbeEntry {
  readonly artifact: ArtifactDescriptorWire;
  /** True when the runtime returned a fallback (e.g. unreachable loopback URL) rather than a confirmed probe. */
  readonly unconfirmed?: boolean;
}

/**
 * The runtime's latest answer per candidate this pane has asked about: the matched artifact, or
 * `null` when it was not one at the time (or the probe failed). A confirmed answer is final; a
 * `null` or `unconfirmed` fallback is asked again by a later reply (`probeRequest`).
 */
export type ArtifactProbeCache = ReadonlyMap<string, ArtifactProbeEntry | null>;

/** One settled reply as the probe sees it: identity (key and text) and its candidates. */
export interface ProbeReply {
  readonly id: string;
  readonly candidates: readonly string[];
}

/**
 * What to ask the runtime about now: the candidates of replies not asked about yet, newest reply
 * first, that are neither known artifacts nor already on their way. A candidate the runtime said no
 * to is asked again when a later reply mentions it (an agent often names a file before writing it),
 * but never again for the same reply, so re-rendering and scrolling cost nothing.
 *
 * A mention that arrives while its candidate is still in flight is not lost: it is `deferred`, and
 * once that answer lands without verifying it, the candidate is asked once more.
 */
export function probeRequest(
  replies: readonly ProbeReply[],
  asked: ReadonlySet<string>,
  cache: ArtifactProbeCache,
  pending: ReadonlySet<string>,
  deferred: ReadonlySet<string> = new Set(),
): {
  readonly replyIds: readonly string[];
  readonly candidates: readonly string[];
  /** Mentions still waiting on an in-flight answer; the next call takes these back. */
  readonly deferred: ReadonlySet<string>;
} {
  const replyIds: string[] = [];
  const candidates: string[] = [];
  const stillDeferred = new Set<string>();
  const seen = new Set<string>();
  const consider = (candidate: string) => {
    const known = cache.get(candidate);
    if (
      (known !== undefined && known !== null && known.unconfirmed !== true) ||
      seen.has(candidate)
    ) {
      return;
    }
    if (pending.has(candidate)) {
      stillDeferred.add(candidate);
      return;
    }
    seen.add(candidate);
    candidates.push(candidate);
  };
  for (const candidate of deferred) consider(candidate);
  for (let at = replies.length - 1; at >= 0; at--) {
    const reply = replies[at]!;
    if (asked.has(reply.id)) continue;
    replyIds.push(reply.id);
    for (const candidate of reply.candidates) consider(candidate);
  }
  return { replyIds, candidates, deferred: stillDeferred };
}

/** Splits candidates into requests the probe endpoint accepts (at most 64 each). */
export function probeBatches(
  candidates: readonly string[],
  size: number = guiArtifactProbeMaxCandidates,
): readonly (readonly string[])[] {
  const batches: string[][] = [];
  for (let at = 0; at < candidates.length; at += size) {
    batches.push(candidates.slice(at, at + size));
  }
  return batches;
}

/** The cache with one batch answered: matched candidates map to their artifact, the rest to `null`. */
export function withProbeResults(
  cache: ArtifactProbeCache,
  sent: readonly string[],
  matches: readonly ArtifactProbeMatchWire[],
): ArtifactProbeCache {
  const next = new Map(cache);
  for (const candidate of sent) next.set(candidate, null);
  for (const match of matches) {
    next.set(
      match.candidate,
      match.unconfirmed === true
        ? { artifact: match.artifact, unconfirmed: true }
        : { artifact: match.artifact },
    );
  }
  return next;
}

/** One reply's matched artifacts: distinct by `key` for its chips, and by candidate for its links. */
export interface ReplyArtifacts {
  readonly artifacts: readonly ArtifactDescriptorWire[];
  readonly byCandidate: ReadonlyMap<string, ArtifactDescriptorWire>;
}

/** A reply's matched artifacts, or `null` while none of its candidates is known to be one. */
export function replyArtifacts(
  candidates: readonly string[],
  cache: ArtifactProbeCache,
): ReplyArtifacts | null {
  const artifacts: ArtifactDescriptorWire[] = [];
  const byCandidate = new Map<string, ArtifactDescriptorWire>();
  const keys = new Set<string>();
  for (const candidate of candidates) {
    const entry = cache.get(candidate);
    if (entry === undefined || entry === null) continue;
    const { artifact } = entry;
    byCandidate.set(candidate, artifact);
    if (keys.has(artifact.key)) continue;
    keys.add(artifact.key);
    artifacts.push(artifact);
  }
  return artifacts.length === 0 ? null : { artifacts, byCandidate };
}

/** Why an artifact could not be shown, in the terms the viewer explains. */
export type ArtifactReadFailure =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'too_large'; readonly maxBytes: number | null }
  | { readonly kind: 'unreadable'; readonly reason: ArtifactUnreadableReason | null }
  | { readonly kind: 'failed'; readonly message: string };

const unreadableReasons: readonly ArtifactUnreadableReason[] = [
  'unsupported_format',
  'read_failed',
  'fetch_failed',
  'timeout',
];

/** Maps a failed read, or a page that failed to open, to the viewer's recovery state. */
export function artifactReadFailure(error: unknown): ArtifactReadFailure {
  if (error instanceof RuntimeApiError) {
    const apiError = error.apiError as {
      readonly code: string;
      readonly data?: { readonly maxBytes?: unknown; readonly reason?: unknown };
    };
    switch (apiError.code) {
      case 'artifact_not_found':
        return { kind: 'not_found' };
      case 'browser_rejected':
        // Opening the file as a live page found nothing there.
        if (apiError.data?.reason === 'file_not_found') return { kind: 'not_found' };
        break;
      case 'artifact_too_large': {
        const maxBytes = apiError.data?.maxBytes;
        return { kind: 'too_large', maxBytes: typeof maxBytes === 'number' ? maxBytes : null };
      }
      case 'artifact_unreadable': {
        const reason = apiError.data?.reason;
        return {
          kind: 'unreadable',
          reason: unreadableReasons.find((known) => known === reason) ?? null,
        };
      }
    }
  }
  return { kind: 'failed', message: formatRuntimeError(error) };
}
