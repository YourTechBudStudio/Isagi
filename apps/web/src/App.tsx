import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router';

import { StartupGate } from './routes/startup/StartupGate.js';

// THROWAWAY MOCK (issue #110): dev-only onboarding journey mock. `import.meta.env.DEV` is false in
// production builds, so the route and its chunk never ship. Remove with routes/__mock/.
const OnboardingMock = import.meta.env.DEV
  ? lazy(() =>
      import('./routes/__mock/onboarding/OnboardingMock.js').then((m) => ({
        default: m.OnboardingMock,
      })),
    )
  : null;

export function App() {
  return (
    <Routes>
      {OnboardingMock ? (
        <Route
          element={
            <Suspense fallback={null}>
              <OnboardingMock />
            </Suspense>
          }
          path="/__mock/onboarding"
        />
      ) : null}
      <Route element={<StartupGate />} path="*" />
    </Routes>
  );
}
