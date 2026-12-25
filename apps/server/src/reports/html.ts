import { currentLanguage } from '@kaba/shared';
import { trK } from '../locale.js';
/*
 * Berichts-HTML (Paket C, E03/E05): kontrolliertes HTML ohne Skripte, ohne externe Adressen.
 * Bilder kommen nur als data:-URIs aus bereits berechtigten internen Dateien. Nutzertext wird
 * immer maskiert; Beschreibungen und Kommentare laufen durch die Positivliste.
 */
import { decodeEntities, sanitizeCommentHtml } from '@kaba/shared';

export const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Beschreibung aus dem Editor: Überschriften und Aufgabenlisten lesbar, sonst wie Kommentare bereinigt */
export function richHtml(html: string | null): string {
  if (!html) return '';
  if (!/^\s*</.test(html)) return html.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  const pre = html
    .replace(/<li\b[^>]*data-checked="true"[^>]*>/gi, '<li>☑ ')
    .replace(/<li\b[^>]*data-checked="false"[^>]*>/gi, '<li>☐ ')
    // Aufgabe in einer Zeile: Absatz im Listeneintrag auflösen (Tiptap: label + div + p)
    .replace(/(<li>[☑☐] )\s*(?:<label\b[\s\S]*?<\/label>)?\s*(?:<div\b[^>]*>)?\s*<p\b[^>]*>/gi, '$1')
    .replace(/<h[1-6]\b[^>]*>/gi, '<p><strong>')
    .replace(/<\/h[1-6]>/gi, '</strong></p>');
  return sanitizeCommentHtml(pre);
}

export function commentHtml(body: string, format: number): string {
  return format === 2 ? sanitizeCommentHtml(body) : `<p>${esc(body).replace(/\n/g, '<br>')}</p>`;
}

export const plain = (html: string) => decodeEntities(html.replace(/<[^>]+>/g, ''));

/** Druckgestaltung: A4, wiederholte Tabellenköpfe, lesbare Umbrüche, Kontrast ≥ 4,5:1 */
export function page(opts: { title: string; accent: string; landscape: boolean; body: string; compact?: boolean }): string {
  const accent = /^#[0-9a-f]{6}$/i.test(opts.accent) ? opts.accent : '#3b5bdb';
  return `<!doctype html>
<html lang="${currentLanguage()}"><head><meta charset="utf-8"><title>${esc(opts.title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">
<style>
@page { size: A4 ${opts.landscape ? 'landscape' : 'portrait'}; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; font-family: 'Liberation Sans', Arial, 'DejaVu Sans', sans-serif; font-size: 10pt; line-height: 1.45; color: #1d2128; }
h1 { font-size: 17pt; line-height: 1.25; margin: 0 0 2mm; }
h2 { font-size: 13pt; margin: 7mm 0 2mm; break-after: avoid; }
h3 { font-size: 11pt; margin: 5mm 0 1.5mm; break-after: avoid; }
p { margin: 0 0 2mm; }
a { color: #24409e; word-break: break-all; }
.brand { display: flex; align-items: center; gap: 4mm; border-bottom: 0.6mm solid ${accent}; padding-bottom: 3mm; margin-bottom: 4mm; }
.brand img { max-height: 12mm; max-width: 45mm; object-fit: contain; }
.meta { color: #4d5563; font-size: 8.5pt; }
.facts { display: grid; grid-template-columns: max-content 1fr; gap: 1mm 5mm; margin: 3mm 0 4mm; }
.facts dt { color: #4d5563; }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.summary { display: flex; flex-wrap: wrap; gap: 3mm; margin: 3mm 0 5mm; }
.summary div { border: 0.3mm solid #c9ced8; border-radius: 2mm; padding: 2mm 4mm; min-width: 28mm; }
.summary b { display: block; font-size: 14pt; }
table { width: 100%; border-collapse: collapse; margin: 2mm 0 4mm; font-size: 8.5pt; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
th { text-align: left; background: #eef0f4; border-bottom: 0.4mm solid #9aa1ae; padding: 1.5mm 2mm; font-weight: 700; vertical-align: bottom; }
td { border-bottom: 0.2mm solid #d8dce3; padding: 1.5mm 2mm; vertical-align: top; overflow-wrap: anywhere; white-space: pre-line; }
.sheet { break-inside: auto; }
.sheet + .sheet { border-top: 0.5mm solid ${accent}; margin-top: 8mm; padding-top: 4mm; }
.sheet.newpage + .sheet.newpage { break-before: page; border-top: 0; margin-top: 0; padding-top: 0; }
.status { display: inline-block; border: 0.3mm solid #9aa1ae; border-radius: 1.5mm; padding: 0 2mm; font-size: 8.5pt; }
.prose { overflow-wrap: anywhere; }
.prose ul, .prose ol { margin: 0 0 2mm 5mm; padding: 0; }
.prose blockquote { margin: 0 0 2mm; padding-left: 3mm; border-left: 0.6mm solid #c9ced8; color: #4d5563; }
.prose pre, .prose code { font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace; font-size: 8.5pt; white-space: pre-wrap; }
ul.plain { list-style: none; padding: 0; margin: 0 0 2mm; }
ul.plain li { margin-bottom: 1mm; }
.comment { border-left: 0.6mm solid #c9ced8; padding-left: 3mm; margin-bottom: 3mm; break-inside: avoid; }
.images { display: flex; flex-wrap: wrap; gap: 3mm; }
.images figure { margin: 0; break-inside: avoid; }
.images img { max-width: 80mm; max-height: 60mm; object-fit: contain; border: 0.2mm solid #d8dce3; }
.images figcaption { font-size: 8pt; color: #4d5563; }
.cover img { width: 100%; max-height: 70mm; object-fit: cover; border-radius: 2mm; margin-bottom: 3mm; }
.note { font-size: 8.5pt; color: #4d5563; border-top: 0.2mm solid #d8dce3; padding-top: 2mm; margin-top: 6mm; }
/* Kompakt: nur Abstände kleiner – Schriftgrößen bleiben lesbar */
body.compact h1 { font-size: 15pt; }
body.compact h2 { margin: 4mm 0 1.5mm; }
body.compact h3 { margin: 3mm 0 1mm; }
body.compact .brand { padding-bottom: 2mm; margin-bottom: 3mm; }
body.compact .facts { margin: 2mm 0 3mm; }
body.compact .summary { margin: 2mm 0 3mm; gap: 2mm; }
body.compact table { margin: 1.5mm 0 3mm; }
body.compact .sheet + .sheet { margin-top: 5mm; padding-top: 3mm; }
body.compact .note { margin-top: 3mm; }
</style></head><body${opts.compact ? ' class="compact"' : ''}>${opts.body}</body></html>`;
}

/** Kopf- und Fußzeile (Playwright-Vorlagen; Seitenzahlen über pageNumber/totalPages) */
export function headerFooter(left: string, right: string, compact = false) {
  const base = `width:100%;font-family:Liberation Sans,Arial,sans-serif;font-size:7.5px;color:#4d5563;padding:0 ${compact ? 12 : 14}mm;display:flex;justify-content:space-between`;
  return {
    headerTemplate: `<div style="${base}"><span>${esc(left)}</span><span>${esc(right)}</span></div>`,
    footerTemplate: `<div style="${base}"><span>${trK("Erstellt mit KaBa")}</span><span>${trK("Seite")} <span class="pageNumber"></span> ${trK("von")} <span class="totalPages"></span></span></div>`,
  };
}
