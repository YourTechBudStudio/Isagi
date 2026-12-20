// THROWAWAY MOCK — Screen 2 roster state for issue #110: fixtures stand in for GET /control-plane and
// Rescan is simulated.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { AgentHarness } from '@isagi/shared/contracts';

export type Availability =
  | 'available'
  | 'missing'
  | 'incompatible'
  | 'probe_failed'
  | 'unavailable'
  | 'pending';

interface Entry {
  readonly harness: AgentHarness;
  readonly availability: Availability;
  /** null = terminal-only (no SDK driver), which no shipping harness is today. */
  readonly protocolLabel: string | null;
}

/** Display names: the app's HARNESS_LABELS, except Claude reads "Claude Code" (decided in review). */
export const HARNESS_NAME: Record<AgentHarness, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
};

/** Alphabetical by display name (decided in review), not the snapshot's canonical order. */
const CANONICAL: readonly AgentHarness[] = (Object.keys(HARNESS_NAME) as AgentHarness[]).sort(
  (a, b) => HARNESS_NAME[a].localeCompare(HARNESS_NAME[b]),
);

/** The real SDK protocol labels from apps/runtime (not the spec's placeholder strings). */
const PROTOCOL: Record<AgentHarness, string> = {
  pi: 'Pi RPC',
  opencode: 'OpenCode Server',
  claude: 'Claude Agent SDK',
  codex: 'Codex App Server',
  antigravity: 'Antigravity ACP',
};

export type Fixture = 'fresh' | 'mixed' | 'terminal_only' | 'none';
export type RescanOutcome = 'finds_pi' | 'up_to_date' | 'fails';

export const FIXTURE_LABEL: Record<Fixture, string> = {
  fresh: '3 detected',
  mixed: 'every state',
  terminal_only: 'terminal-only harness',
  none: 'none detected',
};

const FIXTURES: Record<Fixture, Record<AgentHarness, Availability>> = {
  fresh: {
    pi: 'missing',
    opencode: 'missing',
    claude: 'available',
    codex: 'available',
    antigravity: 'available',
  },
  mixed: {
    pi: 'pending',
    opencode: 'unavailable',
    claude: 'available',
    codex: 'incompatible',
    antigravity: 'probe_failed',
  },
  terminal_only: {
    pi: 'missing',
    opencode: 'available',
    claude: 'available',
    codex: 'available',
    antigravity: 'missing',
  },
  none: {
    pi: 'missing',
    opencode: 'missing',
    claude: 'missing',
    codex: 'missing',
    antigravity: 'missing',
  },
};

export const AVAILABILITY: Record<Availability, { text: string; tone: 'ok' | 'warn' | 'quiet' }> = {
  available: { text: 'detected', tone: 'ok' },
  missing: { text: 'not installed', tone: 'quiet' },
  incompatible: { text: 'incompatible', tone: 'warn' },
  probe_failed: { text: 'check failed', tone: 'warn' },
  unavailable: { text: 'not in this version', tone: 'quiet' },
  pending: { text: 'checking…', tone: 'quiet' },
};

function entriesFor(fixture: Fixture, overrides: Partial<Record<AgentHarness, Availability>>) {
  return CANONICAL.map((harness): Entry => ({
    harness,
    availability: overrides[harness] ?? FIXTURES[fixture][harness],
    protocolLabel: fixture === 'terminal_only' && harness === 'opencode' ? null : PROTOCOL[harness],
  }));
}

function initialEnabled(entries: readonly Entry[]): Set<AgentHarness> {
  return new Set(entries.filter((e) => e.availability === 'available').map((e) => e.harness));
}

export interface RescanState {
  readonly scanning: boolean;
  /** Transient button label after a scan (`Found Pi`, `Up to date`). */
  readonly flash: string | null;
  readonly error: string | null;
  /** Bumps on every scan so the ↻ glyph spins once per click. */
  readonly spin: number;
}

export function useRoster(k: number) {
  const [fixture, setFixtureState] = useState<Fixture>('fresh');
  const [outcome, setOutcome] = useState<RescanOutcome>('finds_pi');
  const [overrides, setOverrides] = useState<Partial<Record<AgentHarness, Availability>>>({});
  const [enabled, setEnabled] = useState(() => initialEnabled(entriesFor('fresh', {})));
  const [touched, setTouched] = useState<ReadonlySet<AgentHarness>>(new Set());
  const [rescan, setRescan] = useState<RescanState>({
    scanning: false,
    flash: null,
    error: null,
    spin: 0,
  });
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const canonicalEntries = useMemo(() => entriesFor(fixture, overrides), [fixture, overrides]);
  const entries = canonicalEntries;

  const setFixture = useCallback((next: Fixture) => {
    setFixtureState(next);
    setOverrides({});
    setEnabled(initialEnabled(entriesFor(next, {})));
    setTouched(new Set());
    setRescan((r) => ({ ...r, scanning: false, flash: null, error: null }));
  }, []);

  const toggle = useCallback((harness: AgentHarness) => {
    setEnabled((prev) => {
      const next = new Set(prev);
      if (next.has(harness)) next.delete(harness);
      else next.add(harness);
      return next;
    });
    setTouched((prev) => new Set(prev).add(harness));
  }, []);

  const runRescan = useCallback(() => {
    if (rescan.scanning) return;
    setRescan((r) => ({ scanning: true, flash: null, error: null, spin: r.spin + 1 }));
    const finish = setTimeout(() => {
      if (outcome === 'fails') {
        setRescan((r) => ({
          ...r,
          scanning: false,
          error: "Rescan didn't finish — the runtime didn't answer. Try again.",
        }));
        return;
      }
      const piWasMissing =
        outcome === 'finds_pi' && (overrides.pi ?? FIXTURES[fixture].pi) !== 'available';
      if (piWasMissing) {
        setOverrides((o) => ({ ...o, pi: 'available' }));
        // A newly detected harness is switched on unless the user already decided about it.
        if (!touched.has('pi')) setEnabled((prev) => new Set(prev).add('pi'));
      }
      setRescan((r) => ({
        ...r,
        scanning: false,
        flash: piWasMissing ? 'Found Pi' : 'Up to date',
      }));
      timers.current.push(setTimeout(() => setRescan((r) => ({ ...r, flash: null })), 1600 * k));
    }, 900 * k);
    timers.current.push(finish);
  }, [fixture, k, outcome, overrides.pi, rescan.scanning, touched]);

  return {
    fixture,
    setFixture,
    outcome,
    setOutcome,
    entries,
    enabled,
    enabledCount: enabled.size,
    toggle,
    rescan,
    runRescan,
  };
}

export type Roster = ReturnType<typeof useRoster>;
