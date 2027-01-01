export { useCloseWatcher } from './close-watcher.js';
export {
  applyDocumentShell,
  detectCurrentShellKind,
  detectShellKind,
  isPhoneShell,
  PHONE_MAX_SHORT_SIDE_PX,
  setShellKind,
  shellKindAtom,
  useShellKind,
  type ShellEnvironment,
  type ShellKind,
} from './detect.js';
export {
  createPhoneViewportTracker,
  DESKTOP_VIEWPORT_STATE,
  isTextEntryElement,
  KEYBOARD_HEIGHT_DROP_THRESHOLD_PX,
  usePhoneViewport,
  type PhoneViewportSample,
  type PhoneViewportSampleReason,
  type PhoneViewportState,
  type PhoneViewportTracker,
} from './viewport.js';
