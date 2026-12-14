import { createRoot } from 'react-dom/client';

import '../../fixture.css';
import { installFakeRuntime } from './fake-runtime.js';
import { GuiChatApp } from './GuiChatApp.js';

// The theme is the runtime's to serve; this page plays that part from `?theme=`.
document.documentElement.dataset.theme =
  new URLSearchParams(window.location.search).get('theme') === 'light' ? 'light' : 'dark';

// Before React, because the surface-detail query fires on its first render and has to find a
// runtime already answering. Not `StrictMode`, like the other harnesses.
const runtime = installFakeRuntime();

createRoot(document.getElementById('root')!).render(<GuiChatApp runtime={runtime} />);
