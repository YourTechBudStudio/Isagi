/**
 * Public production barrel for the `browser` runtime domain.
 * Keeps `ChromiumHost`, Playwright types, and low-level host/driver seams strictly internal.
 */
export { mapBrowserDomainError, mapBrowserRejectedError, registerBrowserRoutes } from './api.js';
export { chromiumManifest, chromiumManifestSource, chromiumTool } from './chromium-tool.js';
export { registerDevToolsProxy } from './devtools-proxy.js';
export {
  BrowserHostSetupRequired,
  BrowserLaunchFailed,
  BrowserRejected,
  BrowserUnavailable,
  truncateDiagnostic,
  type BrowserDomainError,
  type BrowserHostError,
} from './errors.js';
export { BrowserLayer } from './layer.js';
export { BrowserRepository, type InsertBrowserSessionInput } from './session/repository.js';
export { browserSessionRow, deriveBrowserSessionFacts } from './session/row-mapper.js';
export { BrowserService } from './session/service.js';
export {
  DEFAULT_BROWSER_VIEWPORT,
  durableTargetId,
  parseDurableTargetId,
  safeUrlForLog,
  type BrowserLiveState,
  type BrowserSessionRow,
  type BrowserViewerHandle,
} from './types.js';
