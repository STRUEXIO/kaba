import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { queryClient } from './lib/board';
import { hydrateOffline } from './lib/offline';
import { initOfflineSync, startOutbox } from './lib/offlineSync';
import { hasAnyDraft } from './lib/drafts';
import './index.css';

initOfflineSync();

// 0.106: Nach einer Aktualisierung des Servers gibt es Teile der alten Version nicht mehr. Ohne Service Worker
// (http im LAN) schlüge das Nachladen fehl – dann einmal neu laden, sofern nichts Ungespeichertes offen ist.
window.addEventListener('vite:preloadError', (e) => {
  try {
    if (hasAnyDraft() || Date.now() - Number(sessionStorage.getItem('kaba.reload') ?? 0) < 60_000) return;
    sessionStorage.setItem('kaba.reload', String(Date.now()));
  } catch {
    return; // ohne Speicher lieber nicht in eine Neulade-Schleife geraten
  }
  e.preventDefault();
  location.reload();
});

// Letzten Stand vom Gerät einsetzen (offline lesen), dann rendern – höchstens kurz warten (0.44)
void hydrateOffline(queryClient)
  .catch(() => null)
  .then((acc) => {
    if (acc) void startOutbox(acc);
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <ErrorBoundary>
            <App />
          </ErrorBoundary>
        </QueryClientProvider>
      </StrictMode>,
    );
  });
