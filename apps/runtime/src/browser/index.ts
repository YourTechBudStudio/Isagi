/**
 * Public production barrel for the `browser` runtime domain.
 * Keeps `ChromiumHost`, Playwright types, and low-level host/driver seams strictly internal.
 */
export { mapBrowserDomainError, mapBrowserRejectedError, registerBrowserRoutes } from './api.js';
export { registerCdpProxy } from './cdp-proxy.js';
export { chromiumManifest, chromiumManifestSource, chromiumTool } from './chromium-tool.js';
export { registerDevToolsProxy } from './devtools-proxy.js';
export {
  BrowserCdpUnauthorized,
  BrowserControlHeldByAgent,
  BrowserControlHeldByHuman,
  BrowserHostSetupRequired,
  BrowserLaunchFailed,
  BrowserRejected,
  BrowserUnavailable,
  BrowserUploadTooLarge,
  truncateDiagnostic,
  type BrowserControlError,
  type BrowserDomainError,
  type BrowserHostError,
} from './errors.js';
export { BrowserLayer } from './layer.js';
export {
  AGENT_DEPARTURE_WAIT_TIMEOUT_MS,
  AGENT_LEASE_MS,
  HUMAN_IDLE_TIMEOUT_MS,
  POPUP_ADOPTION_WAIT_TIMEOUT_MS,
  UNCLAIMED_CONTROL_STATE,
  type BrowserControlRequestDomainError,
  type BrowserControlRequestDomainEvent,
} from './session/control.js';
export { BrowserDownloadsStore } from './session/downloads-gc.js';
export { BrowserRepository, type InsertBrowserSessionInput } from './session/repository.js';
export { browserSessionRow, deriveBrowserSessionFacts } from './session/row-mapper.js';
export { BrowserService } from './session/service.js';
export { artifactBrowserUrl } from './session/urls.js';
export {
  DEFAULT_BROWSER_VIEWPORT,
  durableTargetId,
  ephemeralTargetId,
  parseDurableTargetId,
  parseEphemeralTargetId,
  safeUrlForLog,
  type AgentCdpCursorSample,
  type AgentCdpLease,
  type AttachEvictorResult,
  type BrowserLiveState,
  type BrowserSessionRow,
  type BrowserViewerHandle,
  type EphemeralOrigin,
  type PopupEvent,
} from './types.js';
