import {StrictMode, lazy, Suspense} from 'react';
import {createRoot} from 'react-dom/client';
import { ErrorBoundary } from './components/layout/ErrorBoundary.tsx';
import { FullScreenStatus } from './components/layout/FullScreenStatus.tsx';
import { ThemeProvider } from './utils/ThemeContext.tsx';
import { BackHandlerProvider } from './hooks/backHandler.tsx';
import { ToastProvider } from './hooks/toast.tsx';
import { GarageInputProvider } from './hooks/garageInput.tsx';
import { ServerTimeProvider } from './hooks/serverTimeContext.tsx';
import { reloadIfStaleChunk } from './utils/staleChunkReload.ts';
import { debugRecorder } from './debug/debugRecorder.ts';
import { DebugHud } from './debug/DebugHud.tsx';
import './index.css';

// DEBUG (owner full-project debug session, 2026-11-17): start the black-box
// recorder before anything else so boot-time errors and the very first API
// calls are captured. Purely observational; no behavioral impact.
debugRecorder.init();

const LazyApp = lazy(() => import('./App.tsx'));

function BootSplash() {
  return <FullScreenStatus label="جاري تحميل البيانات..." />;
}

// Auto-recover from stale chunks on new deployments
window.addEventListener('vite:preloadError', (event) => {
  console.warn('Vite preload error detected, reloading page to fetch latest version...', event);
  reloadIfStaleChunk();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      {/* DEBUG (owner audit 2026-11-17): outside the provider tree so the
          export button survives provider-level failures and works on every
          view, including the login screen.
          Audit fix (2026-11-21): gated behind ?debug=1 — the HUD previously
          rendered for EVERY user (all garage workers, login screen), exposing
          a debug file export containing sessionId / UA / URL to anyone.
          Open the app with ?debug=1 in the URL to show it. */}
      <DebugHud enabled={new URLSearchParams(window.location.search).has('debug')} />
      <ThemeProvider>
        <BackHandlerProvider>
          <ToastProvider>
            <GarageInputProvider>
              <ServerTimeProvider>
                <Suspense fallback={<BootSplash />}>
                  <LazyApp />
                </Suspense>
              </ServerTimeProvider>
            </GarageInputProvider>
          </ToastProvider>
        </BackHandlerProvider>
      </ThemeProvider>
    </ErrorBoundary>
  </StrictMode>,
);
