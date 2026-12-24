import { describe, expect, it } from 'vitest';
import {
  checkFormStructure,
  evaluateForm,
  formatExpr,
  normalizeAnswers,
  parseFormula,
  publicDefinition,
  resolveFormCard,
  roundDecimal,
  validateForm,
  type FormDefinition,
} from './forms.js';
import { FORM_TEMPLATES } from './formTemplates.js';
import { formDefinitionSchema } from './schemas.js';

const tpl = (key: string): FormDefinition => {
  const t = FORM_TEMPLATES.find((x) => x.key === key)!;
  return { ...structuredClone(t.definition), mapping: { ...structuredClone(t.definition.mapping), columnId: 'col-main', columnConfirmed: true } } as FormDefinition;
};

describe('Vorlagen', () => {
  for (const t of FORM_TEMPLATES)
    it(`${t.key}: gültig, ohne Strukturfehler, Testfall besteht`, () => {
      const def = tpl(t.key);
      expect(formDefinitionSchema.safeParse(def).success).toBe(true);
      expect(checkFormStructure(def).filter((i) => i.blocking)).toEqual([]);
      for (const tc of def.tests) {
        const ev = evaluateForm(def, normalizeAnswers(def, tc.answers));
        // Dateien gibt es in Testfällen nicht – wie beim Veröffentlichen (runFormTests) zählen sie nicht
        expect(validateForm(def, ev).filter((i) => !/Datei/.test(i.message))).toEqual([]);
        expect(resolveFormCard(def, ev).errors).toEqual([]);
      }
    });
});

describe('Bedingte Pflicht (A02)', () => {
  const def = tpl('gestaltung');
  it('Druck: Auflage sichtbar und Pflicht', () => {
    const ev = evaluateForm(def, { titel: 'X', leistung: 'druck' });
    expect(ev.visible.has('auflage')).toBe(true);
    expect(ev.required.has('auflage')).toBe(true);
    expect(validateForm(def, ev).map((i) => i.key)).toContain('auflage');
  });
  it('Wechsel zu Beratung: Auflage verborgen, entfernt, nicht Pflicht', () => {
    const ev = evaluateForm(def, { titel: 'X', leistung: 'beratung', auflage: 500, format: 'a4' });
    expect(ev.visible.has('auflage')).toBe(false);
    expect(ev.required.has('auflage')).toBe(false);
    expect(ev.active.auflage).toBeUndefined();
    expect(ev.removed).toEqual(expect.arrayContaining(['auflage', 'format']));
    const card = resolveFormCard(def, ev);
    expect(card.description).not.toContain('500');
  });
  it('fehlende Antwort: „ist nicht“ ist falsch, nur „unbeantwortet“ wahr', () => {
    const d: FormDefinition = {
      ...tpl('anfrage'),
      pages: [
        {
          id: 'p',
          title: '',
          items: [
            { kind: 'question', id: 'a', type: 'choice', label: 'A', options: [{ id: 'x', label: 'X' }] },
            { kind: 'question', id: 'b', type: 'text', label: 'B', visibleIf: { mode: 'all', items: [{ q: 'a', op: 'neq', value: 'x' }] } },
            { kind: 'question', id: 'c', type: 'text', label: 'C', visibleIf: { mode: 'all', items: [{ q: 'a', op: 'unanswered' }] } },
          ],
        },
      ],
    };
    const ev = evaluateForm(d, {});
    expect(ev.visible.has('b')).toBe(false);
    expect(ev.visible.has('c')).toBe(true);
  });
  it('0 und Nein sind gültige Antworten', () => {
    const d: FormDefinition = {
      ...tpl('anfrage'),
      pages: [
        {
          id: 'p',
          title: '',
          items: [
            { kind: 'question', id: 'n', type: 'number', label: 'N', required: true, decimals: 0 },
            { kind: 'question', id: 'j', type: 'yesno', label: 'J', required: true },
            { kind: 'question', id: 'k', type: 'confirm', label: 'K', required: true },
          ],
        },
      ],
    };
    const ev = evaluateForm(d, { n: 0, j: false, k: false });
    expect(validateForm(d, ev)).toEqual([{ key: 'k', message: 'Bitte bestätigen.' }]);
  });
  it('unbekannte Fragen und falsche Typen werden zurückgewiesen', () => {
    expect(() => normalizeAnswers(def, { gibtsnicht: 1 })).toThrow();
    expect(() => normalizeAnswers(def, { auflage: '500' })).toThrow();
  });
});

describe('Seiten (A03)', () => {
  const def = tpl('veranstaltung');
  it('nicht passende Seiten entfallen', () => {
    expect(evaluateForm(def, { bedarf: 'druck' }).pages).toEqual(['p1', 'p2', 'p5']);
    expect(evaluateForm(def, { bedarf: 'technik' }).pages).toEqual(['p1', 'p3', 'p5']);
    expect(evaluateForm(def, {}).pages).toEqual(['p1', 'p5']);
  });
  it('„Weiter“ prüft nur die aktuelle Seite', () => {
    const ev = evaluateForm(def, { veranstaltung: 'Fest', datum: '2030-01-01', bedarf: 'druck' });
    expect(validateForm(def, ev, { pageId: 'p1' })).toEqual([]);
    expect(validateForm(def, ev, { pageId: 'p2' }).map((i) => i.key)).toEqual(['format', 'auflage', 'motiv']);
  });
  it('Vorwärtsbezug und Selbstbezug blockieren die Veröffentlichung', () => {
    const d = tpl('gestaltung');
    const items = d.pages[0]!.items;
    // „leistung“ ans Ende: „auflage“ bezieht sich dann auf eine spätere Frage
    const idx = items.findIndex((i) => i.id === 'leistung');
    items.push(items.splice(idx, 1)[0]!);
    expect(checkFormStructure(d).some((i) => i.blocking && /steht nicht vor/.test(i.message))).toBe(true);
    const s = tpl('anfrage');
    (s.pages[0]!.items[0] as { visibleIf?: unknown }).visibleIf = { mode: 'all', items: [{ q: 'betreff', op: 'answered' }] };
    expect(checkFormStructure(s).some((i) => /sich selbst/.test(i.message))).toBe(true);
  });
});

describe('Berechnungen (A04)', () => {
  const def = tpl('veranstaltung');
  const rows = [
    { _id: 'r1', bez: 'Beamer', menge: 2, preis: 19.99 },
    { _id: 'r2', bez: 'Mikro', menge: 3, preis: 0.1 },
  ];
  it('Zeilensummen und Gesamtsumme mit Dezimalarithmetik', () => {
    const ev = evaluateForm(def, { bedarf: 'technik', positionen: rows });
    expect(ev.calc['positionen[r1].zeile']).toEqual({ value: 39.98 });
    expect(ev.calc['positionen[r2].zeile']).toEqual({ value: 0.3 });
    expect(ev.calc.summe).toEqual({ value: 40.28 });
    const card = resolveFormCard(def, ev);
    expect(card.custom).toContainEqual({ fieldId: 'field:Gesamtbetrag', q: 'summe', value: 40.28 });
    expect(card.description).toContain('Position 1: Bezeichnung: Beamer · Menge: 2 · Einzelpreis: 19,99');
  });
  it('fehlender Wert: noch nicht berechenbar (nicht 0)', () => {
    const ev = evaluateForm(def, { bedarf: 'technik', positionen: [{ _id: 'r1', bez: 'X', menge: 2 }] });
    expect(ev.calc['positionen[r1].zeile']).toEqual({ value: null, error: 'missing' });
    expect(ev.calc.summe).toEqual({ value: null, error: 'missing' });
  });
  it('Division durch 0 ist ein Fehler; Rundung kaufmännisch', () => {
    const d: FormDefinition = {
      ...tpl('anfrage'),
      pages: [
        {
          id: 'p',
          title: '',
          items: [
            { kind: 'question', id: 'a', type: 'number', label: 'A', decimals: 2 },
            { kind: 'question', id: 'b', type: 'number', label: 'B', decimals: 2 },
            { kind: 'question', id: 'c', type: 'calc', label: 'C', decimals: 2, formula: { k: 'op', op: '/', a: { k: 'ref', q: 'a' }, b: { k: 'ref', q: 'b' } } },
          ],
        },
      ],
    };
    expect(evaluateForm(d, { a: 1, b: 0 }).calc.c).toEqual({ value: null, error: 'div0' });
    expect(evaluateForm(d, { a: 1, b: 8 }).calc.c).toEqual({ value: 0.13 }); // 0,125 → 0,13
    expect(evaluateForm(d, { a: -1, b: 8 }).calc.c).toEqual({ value: -0.13 });
    expect(roundDecimal(1.005, 2)).toBe(1.01);
    expect(roundDecimal(0.1 + 0.2, 2)).toBe(0.3);
  });
  it('Formeltext mit Beschriftungen', () => {
    const ids: Record<string, string> = { Menge: 'menge', Einzelpreis: 'preis', Zeilensumme: 'zeile' };
    const e = parseFormula('[Menge] * [Einzelpreis] + 2,5', (l) => ids[l] ?? null);
    expect(formatExpr(e, (q) => Object.keys(ids).find((k) => ids[k] === q)!)).toBe('[Menge] × [Einzelpreis] + 2,5');
    expect(parseFormula('SUMME([Zeilensumme])', (l) => ids[l] ?? null)).toEqual({ k: 'sum', q: 'zeile' });
    expect(() => parseFormula('[Menge] *', (l) => ids[l] ?? null)).toThrow(/unvollständig/);
    expect(() => parseFormula('alert(1)', () => null)).toThrow();
  });
});

describe('Zuordnung (A05)', () => {
  it('erste passende Regel gewinnt, Standardfall ohne Regel', () => {
    const def = tpl('veranstaltung');
    def.routes.unshift({ id: 'r0', name: 'Alles mit Datum', when: { mode: 'all', items: [{ q: 'datum', op: 'answered' }] }, columnId: 'col-x' });
    const druck = resolveFormCard(def, evaluateForm(def, { veranstaltung: 'Fest', datum: '2030-01-01', bedarf: 'druck' }));
    expect(druck.routeName).toBe('Alles mit Datum');
    expect(druck.columnId).toBe('col-x');
    expect(druck.labelIds).toEqual([]); // Regel „Druck“ greift nicht zusätzlich
    def.routes.shift();
    const druck2 = resolveFormCard(def, evaluateForm(def, { veranstaltung: 'Fest', bedarf: 'druck' }));
    expect(druck2.labelIds).toEqual(['label:Druck']);
    expect(druck2.columnId).toBe('col-main');
    const sonst = resolveFormCard(def, evaluateForm(def, { veranstaltung: 'Fest', bedarf: 'sonst' }));
    expect(sonst.routeId).toBeNull();
    expect(sonst.title).toBe('Fest · Bedarf');
  });
  it('leerer Titel verhindert die Einsendung', () => {
    const def = tpl('anfrage');
    expect(resolveFormCard(def, evaluateForm(def, {})).errors[0]).toMatch(/leer/);
  });
  it('öffentliche Darstellung enthält keine Zuordnung', () => {
    const pub = publicDefinition(tpl('fehler')) as unknown as Record<string, unknown>;
    expect(pub.mapping).toBeUndefined();
    expect(pub.routes).toBeUndefined();
    expect(pub.tests).toBeUndefined();
  });
});

describe('0.77: Vorlagenformulare – Kombinationen aus Art und Dringlichkeit', () => {
  const card = (key: string, answers: Record<string, unknown>) => {
    const def = tpl(key);
    return resolveFormCard(def, evaluateForm(def, normalizeAnswers(def, answers)));
  };
  const base = { name: 'Alex', email: 'a@example.org' };
  it('IT-Ticket: Konto + „kann nicht arbeiten“ → Konto und Dringend, Priorität 4, Frist 1 Tag', () => {
    const c = card('itticket', { ...base, art: 'konto', was: 'Gesperrt', folge: 'stopp' });
    expect(c.labelIds.sort()).toEqual(['label:Dringend', 'label:Konto']);
    expect([c.priority, c.dueInDays]).toEqual([4, 1]);
    const n = card('itticket', { ...base, art: 'hardware', was: 'Drucker', folge: 'kaum' });
    expect([n.labelIds, n.priority]).toEqual([['label:Hardware'], 0]);
  });
  it('Druckauftrag: Plakat + Eilauftrag; Frist = Liefertermin', () => {
    const c = card('druckauftrag', { ...base, titel: 'X', produkt: 'plakat', endformat: 'A1', auflage: 10, termin: '2030-05-01', eilt: true });
    expect(c.labelIds.sort()).toEqual(['label:Eilauftrag', 'label:Plakat']);
    expect(c.priority).toBe(3);
    expect(c.dueAt).toBeTruthy();
  });
  it('Bestellung: Versand + eilt → Express und Versand; Kunde, Menge im Feld', () => {
    const c = card('bestellung', { artikel: 'Shirt', menge: 5, lieferung: 'versand', adresse: 'X', eilt: true, kunde: 'Verein', email: 'a@example.org' });
    expect(c.labelIds.sort()).toEqual(['label:Express', 'label:Versand']);
    expect(Object.fromEntries(c.custom.map((x) => [x.fieldId, x.value]))).toEqual({ 'field:Kunde': 'Verein', 'field:Menge': 5 });
  });
  it('Rückmeldung: blockierender Fehler → Fehler, Priorität 4; Wunsch → Wunsch', () => {
    expect(card('rueckmeldung', { ...base, art: 'fehler', was: 'X', schwere: 'stark' })).toMatchObject({ labelIds: ['label:Fehler'], priority: 4 });
    expect(card('rueckmeldung', { ...base, art: 'wunsch', was: 'Y' })).toMatchObject({ labelIds: ['label:Wunsch'], priority: 0 });
  });
});
