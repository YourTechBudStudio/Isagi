/**
 * Test-only seams for other modules' tests (`environment/testing.ts`, etc.).
 * Never imported by production code.
 */
export {
  BrowserTargetDriver,
  type BrowserTargetCallbacks,
  type BrowserTargetDriverShape,
  type LiveBrowserTarget,
  type TargetEvent,
} from './session/target.js';
