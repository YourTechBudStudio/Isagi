import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '../fixture.css';
import { ensureDocumentTheme } from '../../../src/lib/appearance/theme.js';
import { setShellKind } from '../../../src/lib/shell/index.js';
import { AppStateProvider } from '../../../src/lib/state/AppStateProvider.js';
import { makeAppRegistry } from '../../../src/lib/state/registry.js';
import { PhoneContainersApp } from './PhoneContainersApp.js';

ensureDocumentTheme();
const registry = makeAppRegistry();
setShellKind(registry, 'phone');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppStateProvider registry={registry}>
      <PhoneContainersApp />
    </AppStateProvider>
  </StrictMode>,
);
