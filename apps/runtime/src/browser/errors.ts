import { Data } from 'effect';

import type {
  BrowserHostSetupReason,
  BrowserLaunchFailureReason,
  BrowserRejectionReason,
} from '@isagi/shared/contracts';

export const MAX_BROWSER_DIAGNOSTIC_BYTES = 2_048;

export function truncateDiagnostic(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const encoded = Buffer.from(trimmed, 'utf8');
  if (encoded.byteLength <= MAX_BROWSER_DIAGNOSTIC_BYTES) return trimmed;
  return encoded.subarray(0, MAX_BROWSER_DIAGNOSTIC_BYTES).toString('utf8');
}

export class BrowserRejected extends Data.TaggedError('BrowserRejected')<{
  readonly reason: BrowserRejectionReason;
  readonly message: string;
  readonly targetId?: string | undefined;
  readonly browserSessionId?: number | undefined;
  readonly diagnostic?: string | null | undefined;
}> {}

export class BrowserUploadTooLarge extends Data.TaggedError('BrowserUploadTooLarge')<{
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly message: string;
}> {}

export class BrowserUnavailable extends Data.TaggedError('BrowserUnavailable')<{
  readonly diagnostic: string | null;
  readonly browserSessionId?: number | undefined;
}> {}

export class BrowserLaunchFailed extends Data.TaggedError('BrowserLaunchFailed')<{
  readonly reason: BrowserLaunchFailureReason;
  readonly diagnostic: string | null;
  readonly browserSessionId?: number | undefined;
  readonly status?: 409 | 503 | undefined;
  readonly targetDestroyed?: boolean | undefined;
}> {}

export class BrowserHostSetupRequired extends Data.TaggedError('BrowserHostSetupRequired')<{
  readonly reason: BrowserHostSetupReason;
  readonly missingLibraries: readonly string[];
  readonly diagnostic: string | null;
  readonly browserSessionId?: number | undefined;
}> {}

export class BrowserControlHeldByHuman extends Data.TaggedError('BrowserControlHeldByHuman')<{
  readonly browserSessionId: number;
  readonly idleExpiresAt: string;
}> {}

export class BrowserControlHeldByAgent extends Data.TaggedError('BrowserControlHeldByAgent')<{
  readonly browserSessionId: number;
  readonly leaseExpiresAt: string | null;
}> {}

export class BrowserCdpUnauthorized extends Data.TaggedError('BrowserCdpUnauthorized')<{
  readonly browserSessionId: number;
}> {}

export type BrowserHostError = BrowserUnavailable | BrowserLaunchFailed | BrowserHostSetupRequired;

export type BrowserDomainError = BrowserRejected | BrowserHostError;

export type BrowserControlError = BrowserControlHeldByHuman | BrowserControlHeldByAgent;
