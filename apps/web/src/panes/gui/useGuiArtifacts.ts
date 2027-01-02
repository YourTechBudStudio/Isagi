import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ArtifactDescriptorWire, ReadGuiArtifactOutput } from '@isagi/shared/contracts';

import {
  extractArtifactCandidates,
  probeBatches,
  probeRequest,
  replyArtifacts,
  withProbeResults,
  type ArtifactProbeCache,
  type ProbeReply,
  type ReplyArtifacts,
} from '../../lib/chat/artifacts.js';
import type { TranscriptItem } from '../../lib/chat/transcript.js';
import { openGuiArtifact, probeGuiArtifacts, readGuiArtifact } from '../../lib/chat/transport.js';
import { useRegistry } from '../../lib/state/registry.js';
import { runApp } from '../../lib/state/runtime.js';

export type OpenArtifact = (artifact: ArtifactDescriptorWire, fragment?: string | null) => void;

export interface GuiArtifacts {
  /** Verified artifacts per settled main-thread reply, by transcript item key. */
  readonly byReply: ReadonlyMap<string, ReplyArtifacts>;
  /**
   * Opens an artifact (focusing an already-promoted surface when one exists, else the sidebar) and
   * records it in the native session's Overview list. A link says which `fragment` it names
   * (`null` for none); a chip or Overview row leaves it out.
   */
  readonly open: OpenArtifact;
  /** Opens an artifact directly in the right side panel and records it in Overview. */
  readonly openInSidePanel: OpenArtifact;
  /** Reads an artifact's current content through the runtime. */
  readonly read: (artifact: ArtifactDescriptorWire) => Promise<ReadGuiArtifactOutput>;
}

type SettledReply = ProbeReply & { readonly key: string; readonly text: string };

/** The probing owned by one agent session in one mounted pane; aborted when either goes. */
interface ProbeScope {
  readonly controller: AbortController;
  /** Replies (by key and text) whose candidates were already asked about. */
  readonly asked: Set<string>;
  readonly pending: Set<string>;
  /** Mentions that arrived while their candidate was in flight, asked again once it lands. */
  deferred: ReadonlySet<string>;
}

/**
 * The pane's artifact detection: candidates from settled main-thread replies (never a streaming
 * one, never a sub-agent thread) are asked about once per reply, newest reply first, through the
 * runtime. A verified answer is kept for the pane's life; a "no" is asked again only when a later
 * reply mentions the same candidate, so a file announced before it is written still gets its chip,
 * while re-rendering and scrolling never send a request.
 *
 * The answers belong to this agent session (relative paths resolve against its worktree), not to
 * the native session, so `/new` keeps them. Unmounting the pane or switching agent session aborts
 * the batches still running. The Overview list is not here: it is the runtime's
 * (`ChatSession.openedArtifacts`), and `open` only asks the runtime to add to it.
 */
export function useGuiArtifacts({
  agentSessionId,
  transcript,
  onOpen,
  onOpenInSidePanel,
}: {
  readonly agentSessionId: number;
  /** Main-thread items only (`transcriptItems`), so sub-agent replies never count. */
  readonly transcript: readonly TranscriptItem[];
  readonly onOpen: OpenArtifact;
  readonly onOpenInSidePanel: OpenArtifact;
}): GuiArtifacts {
  const registry = useRegistry();
  const [probe, setProbe] = useState<{
    readonly agentSessionId: number;
    readonly cache: ArtifactProbeCache;
  }>(() => ({ agentSessionId, cache: new Map() }));
  const cache: ArtifactProbeCache =
    probe.agentSessionId === agentSessionId ? probe.cache : emptyCache;
  const cacheRef = useRef(cache);
  cacheRef.current = cache;

  // Parsing runs once per reply text, not once per render.
  const candidatesByText = useRef(new Map<string, readonly string[]>());
  const settled = useMemo(() => {
    const out: SettledReply[] = [];
    for (const item of transcript) {
      if (item.kind !== 'reply' || item.streaming) continue;
      let candidates = candidatesByText.current.get(item.text);
      if (candidates === undefined) {
        candidates = extractArtifactCandidates(item.text);
        candidatesByText.current.set(item.text, candidates);
      }
      out.push({ id: `${item.key}\n${item.text}`, key: item.key, text: item.text, candidates });
    }
    return out;
  }, [transcript]);

  // One scope per agent session and mount: cleanup aborts what is still in flight.
  const scopeRef = useRef<ProbeScope | null>(null);
  useEffect(() => {
    const scope: ProbeScope = {
      controller: new AbortController(),
      asked: new Set(),
      pending: new Set(),
      deferred: new Set(),
    };
    scopeRef.current = scope;
    return () => {
      scope.controller.abort();
      if (scopeRef.current === scope) scopeRef.current = null;
    };
  }, [agentSessionId]);

  // Declared after the scope effect, so it always sees the current scope.
  useEffect(() => {
    const scope = scopeRef.current;
    if (scope === null) return;
    const request = probeRequest(
      settled,
      scope.asked,
      cacheRef.current,
      scope.pending,
      scope.deferred,
    );
    for (const id of request.replyIds) scope.asked.add(id);
    scope.deferred = request.deferred;
    if (request.candidates.length === 0) return;
    for (const candidate of request.candidates) scope.pending.add(candidate);
    const { signal } = scope.controller;
    void (async () => {
      // One batch at a time, newest reply first: history can hold many URLs, each a network check.
      for (const batch of probeBatches(request.candidates)) {
        // A failed probe counts as "not an artifact" for now; a later reply asks again.
        const matches = await runApp(registry, probeGuiArtifacts(agentSessionId, batch), {
          signal,
        }).then(
          (output) => output.artifacts,
          () => [],
        );
        if (signal.aborted) return;
        for (const candidate of batch) scope.pending.delete(candidate);
        setProbe((current) => {
          const base = current.agentSessionId === agentSessionId ? current.cache : emptyCache;
          return { agentSessionId, cache: withProbeResults(base, batch, matches) };
        });
      }
    })();
    // `cache` re-runs this as each batch lands, which is when deferred mentions are taken back;
    // with nothing new to ask, a run sends nothing.
  }, [agentSessionId, settled, cache, registry]);

  // A reply keeps its `ReplyArtifacts` while neither its text nor the cache changed, so streaming
  // elsewhere in the transcript never re-renders (or re-marks the links of) a settled reply.
  const previous = useRef(
    new Map<string, { text: string; cache: ArtifactProbeCache; value: ReplyArtifacts | null }>(),
  );
  const byReply = useMemo(() => {
    const out = new Map<string, ReplyArtifacts>();
    const next = new Map<
      string,
      { text: string; cache: ArtifactProbeCache; value: ReplyArtifacts | null }
    >();
    for (const reply of settled) {
      const kept = previous.current.get(reply.key);
      const value =
        kept !== undefined && kept.text === reply.text && kept.cache === cache
          ? kept.value
          : replyArtifacts(reply.candidates, cache);
      next.set(reply.key, { text: reply.text, cache, value });
      if (value !== null) out.set(reply.key, value);
    }
    previous.current = next;
    return out;
  }, [settled, cache]);

  const recordOpen = useCallback(
    (artifact: ArtifactDescriptorWire) => {
      // The Overview list arrives as `OpenedArtifactsChanged`; the response body is not used, so a
      // late answer never overwrites a newer list. A refused write leaves the viewer open.
      void runApp(registry, openGuiArtifact(agentSessionId, artifact)).catch(() => undefined);
    },
    [registry, agentSessionId],
  );
  const open = useCallback<OpenArtifact>(
    (artifact, fragment) => {
      onOpen(artifact, fragment);
      recordOpen(artifact);
    },
    [onOpen, recordOpen],
  );
  const openInSidePanel = useCallback<OpenArtifact>(
    (artifact, fragment) => {
      onOpenInSidePanel(artifact, fragment);
      recordOpen(artifact);
    },
    [onOpenInSidePanel, recordOpen],
  );
  const read = useCallback(
    (artifact: ArtifactDescriptorWire) =>
      runApp(registry, readGuiArtifact(agentSessionId, artifact)),
    [registry, agentSessionId],
  );

  return { byReply, open, openInSidePanel, read };
}

const emptyCache: ArtifactProbeCache = new Map();
