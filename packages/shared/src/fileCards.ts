import { trK } from './locale.js';
/** Karten aus Dateien (0.105): Dateien in eine Spalte ziehen – je Datei entsteht eine Karte mit Anhang. */

/** So viele Dateien auf einmal – schützt vor einem versehentlich abgelegten Fotoarchiv */
export const FILE_CARDS_MAX = 50;

/**
 * Kartentitel aus dem Dateinamen: ohne Endung, sonst unverändert (der Name bleibt wiedererkennbar).
 * Eine Endung enthält mindestens einen Buchstaben – „Protokoll 12.3“ behält also seine Zahl.
 */
export function cardTitleFromFile(filename: string): string {
  // macOS liefert Umlaute zerlegt (NFD) – so fände die Suche „Übersicht“ nicht
  const name = filename.normalize('NFC').replace(/\s+/g, ' ').trim();
  // Kein Lookbehind: ältere Safari-Versionen lesen das nicht und die ganze App bliebe leer
  const m = /^(.+)\.([a-z0-9]{1,10})$/i.exec(name);
  const base = m && /[a-z]/i.test(m[2]!) ? m[1]!.trim() : name;
  return (base || name || trK("Datei")).slice(0, 500).trim();
}
