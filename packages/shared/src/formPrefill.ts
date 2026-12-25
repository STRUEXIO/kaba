import { trK } from './locale.js';
/*
 * 0.108: Formulare per Link vorbelegen und auf anderen Webseiten einbetten – reine Funktionen für Editor, Ausfüllseite
 * und Strukturprüfung.
 */
import { plausibleDate } from './dates.js';
import { flattenQuestions, type FormAnswers, type FormDefinition, type FormQuestion, type FormQuestionType, type FormValue } from './forms.js';

export const PREFILL_KEY = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** Von KaBa selbst benutzte Namen in der Adresse */
export const PREFILL_RESERVED = new Set(['fortsetzen', 'einbetten']);
const TYPES: ReadonlySet<FormQuestionType> = new Set(['text', 'longtext', 'email', 'phone', 'url', 'number', 'currency', 'choice', 'multichoice', 'yesno', 'date', 'rating']);
/** „Bestätigung“ gehört bewusst nicht dazu: Zustimmen muss die Person selbst */
export const canPrefill = (t: FormQuestionType) => TYPES.has(t);

const fold = (s: string) => s.normalize('NFC').trim().toLowerCase();

function valueOf(q: FormQuestion, raw: string): FormValue | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  const option = (x: string) => q.options?.find((o) => o.id === x.trim() || fold(o.label) === fold(x))?.id;
  switch (q.type) {
    case 'number':
    case 'currency':
    case 'rating': {
      // „1.234,5“ und „1234.5“
      const n = Number(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s);
      if (!Number.isFinite(n) || (q.type === 'rating' && (!Number.isInteger(n) || n < 1 || n > 5))) return undefined;
      return n;
    }
    case 'choice':
      return option(s);
    case 'multichoice': {
      const ids = s.split(/[,;]/).map(option).filter((x): x is string => !!x);
      return ids.length ? [...new Set(ids)] : undefined;
    }
    case 'yesno':
      return /^(ja|yes|1|true)$/i.test(s) ? true : /^(nein|no|0|false)$/i.test(s) ? false : undefined;
    case 'date': {
      const de = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
      const iso = de ? `${de[3]}-${de[2]!.padStart(2, '0')}-${de[1]!.padStart(2, '0')}` : s;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
      const d = new Date(`${iso}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso && plausibleDate(d.toISOString()) ? iso : undefined;
    }
    default:
      return s.slice(0, q.maxLength ?? (q.type === 'longtext' ? 5000 : 300));
  }
}

/** Antworten aus der Adresse; Unbekanntes und Unpassendes wird übergangen. Geprüft wird wie immer beim Absenden. */
export function prefillAnswers(def: Pick<FormDefinition, 'pages'>, params: { get(key: string): string | null }): FormAnswers {
  const out: FormAnswers = {};
  for (const { q, section } of flattenQuestions(def)) {
    if (!q.prefill || section?.repeat || !canPrefill(q.type)) continue;
    const raw = params.get(q.prefill);
    const v = raw === null ? undefined : valueOf(q, raw);
    if (v !== undefined) out[q.id] = v;
  }
  return out;
}

/** Namen aller vorbelegbaren Fragen */
export const prefillKeysOf = (def: Pick<FormDefinition, 'pages'>) => flattenQuestions(def).flatMap(({ q, section }) => (q.prefill && !section?.repeat && canPrefill(q.type) ? [{ key: q.prefill, q }] : []));

/** Beispielwert für die Adresse */
export function prefillExample(q: FormQuestion): string {
  const v = q.type === 'choice' || q.type === 'multichoice' ? (q.options?.[0]?.label ?? trK("Antwort")) : q.type === 'yesno' ? 'ja' : q.type === 'date' ? '24.12.2026' : q.type === 'number' || q.type === 'currency' || q.type === 'rating' ? '3' : q.type === 'email' ? 'name@example.org' : trK("Wert");
  return encodeURIComponent(v);
}

/** Vorschlag aus der Beschriftung: „Gewünschter Kurs?“ → `gewuenschter-kurs` */
export function suggestPrefillKey(label: string, taken: Iterable<string> = []): string {
  const base =
    label
      .toLowerCase()
      .replace(/ä/g, 'ae')
      .replace(/ö/g, 'oe')
      .replace(/ü/g, 'ue')
      .replace(/ß/g, 'ss')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30)
      .replace(/-+$/, '') || 'feld';
  const used = new Set([...taken, ...PREFILL_RESERVED]);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
}

/* ---------- Einbetten ---------- */

/** Webseite ohne Pfad; http nur für localhost (Ausprobieren) */
export const EMBED_ORIGIN = /^(https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?|http:\/\/localhost(:\d{1,5})?)$/;

/** Eingabe (eine Adresse je Zeile, gern mit Pfad oder ohne https://) → Webseiten; `bad` = nicht verstanden */
export function parseEmbedOrigins(text: string): { origins: string[]; bad: string[] } {
  const origins: string[] = [];
  const bad: string[] = [];
  for (const line of text.split(/[\s,;]+/).filter(Boolean)) {
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(line) ? line : `https://${line}`);
      if (!EMBED_ORIGIN.test(u.origin) || (u.hostname !== 'localhost' && !u.hostname.includes('.'))) throw new Error();
      if (!origins.includes(u.origin)) origins.push(u.origin);
    } catch {
      bad.push(line);
    }
  }
  return { origins, bad };
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Code zum Einfügen. Das Skript passt nur die Höhe an; ohne es scrollt das Formular in seinem Rahmen. */
export function embedCode(publicUrl: string, title: string): string {
  const id = `kaba-${publicUrl.split('/').pop()!.slice(0, 8)}`;
  return `<iframe id="${id}" src="${attr(publicUrl)}?einbetten=1" title="${attr(title)}" style="width:100%;height:900px;border:0" loading="lazy"></iframe>
<script>
addEventListener('message', function (e) {
  var f = document.getElementById('${id}');
  if (f && e.source === f.contentWindow && e.data && e.data.type === 'kaba-formular') {
    if (e.data.height) f.style.height = e.data.height + 'px';
    if (e.data.oben) f.scrollIntoView();
  }
});
</script>`;
}
