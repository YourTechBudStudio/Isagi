/**
 * Shared OSC 7501 format helpers (program design §9.1). They interpret only the program-status report format, one
 * terminal protocol for every harness; each terminal driver chooses whether to call them and with what rules. They
 * never read a harness's native records.
 */
import { Effect } from 'effect';

import type {
  Degraded,
  IncarnationObserver,
  IncarnationSources,
  LiveState,
  ObservationResult,
  Observation,
  ProgramStatusCaptureView,
  Readiness,
  RecordedReport,
} from '../contract.js';

export type ReportState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear';
export type BlockedKind = 'permission' | 'question' | 'auth';

export interface ParsedReport {
  readonly state: ReportState;
  /** The raw kind, which may be one this runtime does not know. */
  readonly kind?: string;
  readonly app?: string;
  readonly id?: string;
  readonly title?: string;
  readonly msg?: string;
}

const reportStates: ReadonlySet<string> = new Set<ReportState>([
  'idle',
  'working',
  'done',
  'blocked',
  'error',
  'clear',
]);
const blockedKinds: ReadonlySet<string> = new Set<BlockedKind>(['permission', 'question', 'auth']);

/** The source name degradations from these helpers carry. */
export const programStatusSource = 'program-status.jsonl';

/** Parses `state=…[:kind=…][:app=…][:id=…][:title=b64][:msg=b64]`; null when there is no known `state`. */
export function parseProgramStatusReport(payload: string): ParsedReport | null {
  const fields = new Map<string, string>();
  for (const field of payload.split(':')) {
    const separator = field.indexOf('=');
    if (separator <= 0) continue;
    const name = field.slice(0, separator);
    if (!fields.has(name)) fields.set(name, field.slice(separator + 1));
  }
  const state = fields.get('state');
  if (state === undefined || !reportStates.has(state)) return null;
  const kind = fields.get('kind');
  const app = fields.get('app');
  const id = fields.get('id');
  const title = decodeBase64(fields.get('title'));
  const msg = decodeBase64(fields.get('msg'));
  return {
    state: state as ReportState,
    ...(kind ? { kind } : {}),
    ...(app ? { app } : {}),
    ...(id ? { id } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(msg !== undefined ? { msg } : {}),
  };
}

function decodeBase64(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Buffer.from(value, 'base64').toString('utf8');
}

export interface ReportRules {
  /** From the driver's `readiness(lines, capture)`. */
  readonly readiness: Readiness;
  readonly classifyWorking: (
    report: ParsedReport,
    line: RecordedReport,
  ) => 'eligible' | 'ineligible';
  /** Reports that are not the main agent's status (Claude's background children); dropped entirely. */
  readonly ignore?: ((report: ParsedReport) => boolean) | undefined;
}

/** Maps recorded program-status lines to observations; every `at` is the line's `receivedAt`. */
export function reportObservations(
  lines: readonly RecordedReport[],
  rules: ReportRules,
): { readonly observations: readonly Observation[]; readonly degraded: readonly Degraded[] } {
  const observations: Observation[] = [];
  const degraded: Degraded[] = [];
  for (const line of lines) {
    const at = line.receivedAt;
    if (line.line._tag === 'Gap') {
      observations.push({ _tag: 'Gap', at, lost: line.line.lost });
      continue;
    }
    const report = parseProgramStatusReport(line.line.payload);
    if (report === null) {
      degraded.push({
        code: 'unrecognised_record',
        source: programStatusSource,
        detail: `unparseable report at ${at}`,
      });
      continue;
    }
    if (rules.ignore?.(report)) continue;
    switch (report.state) {
      case 'idle':
      case 'done':
      case 'error':
        observations.push({ _tag: 'Activity', at, state: report.state });
        break;
      case 'working':
        observations.push({
          _tag: 'Activity',
          at,
          state: 'working',
          turnStart: rules.classifyWorking(report, line),
        });
        break;
      case 'blocked': {
        if (report.kind !== undefined && !blockedKinds.has(report.kind)) {
          degraded.push({
            code: 'unrecognised_record',
            source: programStatusSource,
            detail: `unknown blocked kind ${report.kind} at ${at}`,
          });
        }
        const kind =
          report.kind !== undefined && blockedKinds.has(report.kind)
            ? (report.kind as BlockedKind)
            : 'question';
        observations.push({ _tag: 'Blocked', at, kind });
        break;
      }
      case 'clear':
        // The harness withdrawing its status (exit, or a Claude child ending): nothing to observe.
        break;
    }
  }
  if (rules.readiness.readyAt !== null) {
    observations.push({ _tag: 'Ready', at: rules.readiness.readyAt });
  }
  return { observations, degraded };
}

/**
 * A terminal's live state for admission (A §11.2): ready from the driver's readiness, activity from the latest
 * counted report. Ignored, `clear` and unparseable reports do not count; a later gap line or a pending loss makes the
 * activity unknown.
 */
export function liveStateFromReports(
  lines: readonly RecordedReport[],
  capture: ProgramStatusCaptureView,
  readiness: Readiness,
  ignore?: (report: ParsedReport) => boolean,
): LiveState {
  const ready = readiness.readyAt !== null;
  let latest: LiveState['activity'] = 'unknown';
  for (const line of lines) {
    if (line.line._tag === 'Gap') {
      latest = 'unknown';
      continue;
    }
    const report = parseProgramStatusReport(line.line.payload);
    if (report === null || report.state === 'clear' || ignore?.(report)) continue;
    latest =
      report.state === 'working' ? 'working' : report.state === 'blocked' ? 'blocked' : 'idle';
  }
  return { ready, activity: capture.pendingLoss > 0 ? 'unknown' : latest };
}

/** Ready at the first recorded report (Claude, Pi). */
export function firstReportReadiness(lines: readonly RecordedReport[]): Readiness {
  const first = lines.find((line) => line.line._tag === 'Report');
  return { readyAt: first?.receivedAt ?? null };
}

/**
 * An observer that needs no native source: every observation comes from the incarnation's program-status lines.
 * Claude and Pi use it; Codex adds its rollout-based pre-readiness interrupt.
 */
export function reportOnlyObserver(rules: {
  readonly readiness: (
    lines: readonly RecordedReport[],
    capture: ProgramStatusCaptureView,
  ) => Readiness;
  readonly ignore?: ((report: ParsedReport) => boolean) | undefined;
}): IncarnationObserver {
  const observe = (sources: IncarnationSources): ObservationResult => {
    const readiness = rules.readiness(sources.programStatus, sources.capture);
    const result = reportObservations(sources.programStatus, {
      readiness,
      classifyWorking: () => 'eligible',
      ignore: rules.ignore,
    });
    return readiness.recheckAt === undefined
      ? result
      : { ...result, recheckAt: readiness.recheckAt };
  };
  return { poll: Effect.succeed({ changed: false, unreadable: [], observe }) };
}
