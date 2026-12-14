import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router';

import { StartupGate } from './routes/startup/StartupGate.js';

// TEMPORARY (Issue #108 review mock): presentation-only Chat UI page. Remove with src/mock/.
const MockChatPage = lazy(() =>
  import('./mock/chat/MockChatPage.js').then((m) => ({ default: m.MockChatPage })),
);

export function App() {
  return (
    <Routes>
      <Route
        element={
          <Suspense fallback={null}>
            <MockChatPage />
          </Suspense>
        }
        path="/__mock/chat"
      />
      <Route element={<StartupGate />} path="*" />
    </Routes>
  );
}
