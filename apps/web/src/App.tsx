import { lazy, Suspense, useEffect } from 'react';
import { Route, Routes } from 'react-router';

import { routeDevToolsShortcut } from './lib/browser/focused-pane.js';
import { subscribeToggleDevTools, toggleHostDevTools } from './lib/desktop-bridge.js';
import { useRegistry } from './lib/state/registry.js';
import { StartupGate } from './routes/startup/StartupGate.js';

// MOCK (#151), throwaway: remove with `routes/mock/`. Development only, so it never reaches a build.
const BrowserControlMock = import.meta.env.DEV
  ? lazy(() =>
      import('./routes/mock/browser-control/BrowserControlMock.js').then((module) => ({
        default: module.BrowserControlMock,
      })),
    )
  : null;

export function App() {
  // Above the startup gate, so the desktop's DevTools shortcut also works on the loader and sign-in screens.
  const registry = useRegistry();
  useEffect(
    () => subscribeToggleDevTools(() => routeDevToolsShortcut(registry, toggleHostDevTools)),
    [registry],
  );

  return (
    <Routes>
      {BrowserControlMock ? (
        <Route
          element={
            <Suspense>
              <BrowserControlMock />
            </Suspense>
          }
          path="/mock/browser-control"
        />
      ) : null}
      <Route element={<StartupGate />} path="*" />
    </Routes>
  );
}
