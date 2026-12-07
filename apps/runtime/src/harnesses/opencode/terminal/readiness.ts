/**
 * OpenCode readiness and its report filter (program design §4.5, A D-5, D-7). Observe's `Ready`, turn-start eligibility
 * and admission all use `openCodeReadiness`.
 */
import type { ProgramStatusCaptureView, Readiness, RecordedReport } from '../../contract.js';
import { quietReportReadiness, type ParsedReport } from '../../observation/program-status.js';

/**
 * A startup reports one root `idle` and nothing more until input, but input pasted within about 0.75 s of it is lost
 * and the configured model resolved up to 1.22 s after it; 3 s of quiet is 2.5× the worst observation.
 */
export const openCodeQuietIdleMs = 3_000;

/** Per-session reports (`id=`) are not the root summary that carries the agent's live state. */
export const ignoreOpenCodeSessionRecord = (report: ParsedReport) => report.id !== undefined;

export function openCodeReadiness(
  lines: readonly RecordedReport[],
  capture: ProgramStatusCaptureView,
): Readiness {
  return quietReportReadiness(lines, capture, {
    quietMs: openCodeQuietIdleMs,
    isCandidate: (report) => report.id === undefined && report.state === 'idle',
  });
}
