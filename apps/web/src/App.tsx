import { useEffect } from 'react';
import { Route, Routes } from 'react-router';

import { routeDevToolsShortcut } from './lib/browser/focused-pane.js';
import { subscribeToggleDevTools, toggleHostDevTools } from './lib/desktop-bridge.js';
import { useRegistry } from './lib/state/registry.js';
import { StartupGate } from './routes/startup/StartupGate.js';

export function App() {
  // Above the startup gate, so the desktop's DevTools shortcut also works on the loader and sign-in screens.
  const registry = useRegistry();
  useEffect(
    () => subscribeToggleDevTools(() => routeDevToolsShortcut(registry, toggleHostDevTools)),
    [registry],
  );

  return (
    <Routes>
      <Route element={<StartupGate />} path="*" />
    </Routes>
  );
}
