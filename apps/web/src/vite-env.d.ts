/// <reference types="vite/client" />

import type { DesktopUpdateSnapshot } from './lib/desktop-bridge.js';

declare global {
  /** The desktop bridge, present only in the UI the desktop loaded from its managed runtime. */
  interface Window {
    isagi?: {
      setHostChromeVisible?: (visible: boolean) => Promise<void>;
      quitApp?: () => Promise<void>;
      getDesktopUpdate?: () => Promise<DesktopUpdateSnapshot>;
      subscribeDesktopUpdate?: (listener: (snapshot: DesktopUpdateSnapshot) => void) => () => void;
      checkForUpdates?: () => Promise<void>;
      downloadUpdate?: () => Promise<void>;
      requestUpdateRestart?: () => Promise<void>;
      confirmUpdateRestart?: () => Promise<void>;
      cancelUpdateRestart?: () => Promise<void>;
      openUpdateDownloadPage?: () => Promise<void>;
      subscribeToggleDevTools?: (listener: () => void) => () => void;
      toggleHostDevTools?: () => Promise<void>;
    };
  }
}

export {};
