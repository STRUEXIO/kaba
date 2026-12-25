import { trK } from '../locale';
import { Component, type ReactNode } from 'react';

/**
 * 0.108.1: Letztes Netz. Ohne diese Grenze nimmt React nach einem Fehler beim Anzeigen oder Aufräumen die ganze
 * Oberfläche weg – übrig bliebe eine leere Seite. Bewusst ohne eigene Bausteine und Hooks, damit sie selbst nicht scheitert.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main role="alert" className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6 text-center">
        <h1 className="text-lg font-semibold">{trK("Hier ist etwas schiefgegangen.")}</h1>
        <p className="max-w-md text-sm text-[var(--ink-soft)]">{trK("Lade die Seite neu, dann geht es weiter. Was bereits gespeichert war, bleibt erhalten.")}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <button type="button" className="min-h-11 rounded-lg bg-accent px-4 text-sm font-medium text-on-accent" onClick={() => location.reload()}>
            {trK("Seite neu laden")}
          </button>
          <a className="inline-flex min-h-11 items-center rounded-lg bg-black/5 px-4 text-sm font-medium dark:bg-white/10" href="/">
            {trK("Zur Startseite")}
          </a>
        </div>
      </main>
    );
  }
}
