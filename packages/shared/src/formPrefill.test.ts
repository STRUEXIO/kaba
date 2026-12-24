import { describe, expect, it } from 'vitest';
import { embedCode, parseEmbedOrigins, prefillAnswers, prefillKeysOf, suggestPrefillKey } from './formPrefill.js';
import { blankFormDefinition } from './formTemplates.js';
import { checkFormStructure, type FormDefinition, type FormQuestion } from './forms.js';

const def = (questions: Partial<FormQuestion>[], repeat = false) => {
  const items = questions.map((q, i) => ({ id: `q${i}`, label: `Frage ${i}`, type: 'text', ...q }));
  return { ...blankFormDefinition(), pages: [{ id: 'p', title: 'Seite', items: repeat ? [{ kind: 'section', id: 's', title: 'Abschnitt', repeat: { min: 1, max: 3, itemLabel: 'Eintrag' }, items }] : items }] } as unknown as FormDefinition;
};
const fill = (q: Partial<FormQuestion>, value: string) => prefillAnswers(def([{ ...q, prefill: 'x' }]), new URLSearchParams({ x: value })).q0;
const options = [
  { id: 'a', label: 'Löten für Anfänger' },
  { id: 'b', label: 'Robotik' },
];

describe('Vorbelegen per Link', () => {
  it('versteht Text, Zahl, Datum, Auswahl und Ja/Nein', () => {
    expect(fill({}, ' Hallo ')).toBe('Hallo');
    expect(fill({ maxLength: 3 }, 'Hallo')).toBe('Hal');
    expect(fill({ type: 'number' }, '1.234,5')).toBe(1234.5);
    expect(fill({ type: 'number' }, '1234.5')).toBe(1234.5);
    expect(fill({ type: 'date' }, '3.4.2027')).toBe('2027-04-03');
    expect(fill({ type: 'date' }, '2027-04-03')).toBe('2027-04-03');
    expect(fill({ type: 'choice', options }, 'löten für anfänger')).toBe('a');
    expect(fill({ type: 'multichoice', options }, 'Robotik, a')).toEqual(['b', 'a']);
    expect(fill({ type: 'yesno' }, 'Nein')).toBe(false);
  });
  it('übergeht Unpassendes, Unbekanntes, Bestätigungen und wiederholte Abschnitte', () => {
    expect(fill({ type: 'number' }, 'viele')).toBeUndefined();
    expect(fill({ type: 'date' }, '31.02.2027')).toBeUndefined();
    expect(fill({ type: 'choice', options }, 'Töpfern')).toBeUndefined();
    expect(fill({ type: 'rating' }, '9')).toBeUndefined();
    expect(fill({ type: 'confirm' as FormQuestion['type'] }, 'ja')).toBeUndefined();
    expect(prefillAnswers(def([{ prefill: 'x' }], true), new URLSearchParams({ x: '1' }))).toEqual({});
    expect(prefillAnswers(def([{}]), new URLSearchParams({ q0: '1' }))).toEqual({});
  });
  it('schlägt brauchbare, freie Namen vor', () => {
    expect(suggestPrefillKey('Gewünschter Kurs?')).toBe('gewuenschter-kurs');
    expect(suggestPrefillKey('Kurs', ['kurs'])).toBe('kurs-2');
    expect(suggestPrefillKey('Einbetten')).toBe('einbetten-2');
    expect(suggestPrefillKey('???')).toBe('feld');
    expect(prefillKeysOf(def([{ prefill: 'a' }, {}])).map((k) => k.key)).toEqual(['a']);
  });
  it('Strukturprüfung meldet doppelte und unzulässige Namen', () => {
    const issues = (qs: Partial<FormQuestion>[]) => checkFormStructure(def(qs)).filter((i) => JSON.stringify(i).match(/Vorbelegen|Name „/)).length;
    expect(issues([{ prefill: 'kurs' }])).toBe(0);
    expect(issues([{ prefill: 'kurs' }, { prefill: 'kurs' }])).toBeGreaterThan(0);
    expect(issues([{ prefill: 'mein kurs' }])).toBeGreaterThan(0);
    expect(issues([{ prefill: 'einbetten' }])).toBeGreaterThan(0);
  });
});

describe('Einbetten', () => {
  it('macht aus Eingaben Webseiten ohne Pfad', () => {
    expect(parseEmbedOrigins('https://www.beispiel.de/kurse/\nbeispiel.org, http://localhost:8080\nhttps://www.beispiel.de')).toEqual({ origins: ['https://www.beispiel.de', 'https://beispiel.org', 'http://localhost:8080'], bad: [] });
  });
  it('lehnt http, Platzhalter und Unsinn ab', () => {
    const r = parseEmbedOrigins('http://beispiel.de https://*.beispiel.de javascript:alert(1) intranet');
    expect(r.origins).toEqual([]);
    expect(r.bad).toHaveLength(4);
  });
  it('maskiert den Titel im Code', () => {
    const c = embedCode('https://kaba.example/formular/abcdefghijkl', 'A "B" <script>');
    expect(c).toContain('src="https://kaba.example/formular/abcdefghijkl?einbetten=1"');
    expect(c).toContain('title="A &quot;B&quot; &lt;script>"');
  });
});
