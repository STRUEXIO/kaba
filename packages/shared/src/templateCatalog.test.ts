import { describe, expect, it } from 'vitest';
import { TEMPLATE_CATALOG, TEMPLATE_CATEGORIES } from './templateCatalog.js';
import { BUILTIN_TEMPLATES, templateSummary } from './templates.js';
import { boardTemplateDataSchema } from './schemas.js';
import { ruleProblems, ruleWhen, type RuleRefs } from './automation.js';
import { normalizeFieldValue } from './fields.js';
import { FORM_TEMPLATES } from './formTemplates.js';
import type { CustomField } from './types.js';

/** Felder einer Vorlage mit Platzhalter-IDs („field:<i>“) */
const fieldsOf = (t: (typeof BUILTIN_TEMPLATES)[number]): CustomField[] =>
  (t.data.fields ?? []).map((f, i) => ({ id: `field:${i}`, boardId: 'b', name: f.name, type: f.type, options: f.options ?? [], position: String(i), showOnCard: !!f.showOnCard, pinned: false }));
/** Datumsfelder, die wie Frist oder Start heißen, wären widersprüchlich zur Kartenfrist */
const DATE_CLASH = /^(frist|fällig|fälligkeit|start|beginn|termin)$/i;

describe('Vorlagenkatalog', () => {
  it('eindeutige IDs, jede Kategorie belegt', () => {
    const ids = BUILTIN_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [cat] of TEMPLATE_CATEGORIES) expect(TEMPLATE_CATALOG.some((t) => t.category === cat)).toBe(true);
    expect(TEMPLATE_CATALOG.length).toBeGreaterThanOrEqual(30);
  });

  for (const t of BUILTIN_TEMPLATES) {
    it(`${t.id} ist gültig und alle Platzhalter zeigen auf vorhandene Elemente`, () => {
      const r = boardTemplateDataSchema.safeParse(t.data);
      expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
      const n = { col: t.data.columns.length, label: t.data.labels.length, field: t.data.fields?.length ?? 0 };
      const refs = JSON.stringify(t.data).match(/"(col|label|field):\d+"/g) ?? [];
      for (const ref of refs) {
        const [, kind, i] = /"(\w+):(\d+)"/.exec(ref)!;
        expect(Number(i), `${t.id}: ${ref}`).toBeLessThan(n[kind as keyof typeof n]);
      }
      for (const c of t.data.cards ?? []) expect(c.column).toBeLessThan(n.col);
      expect(t.summary.length).toBeLessThanOrEqual(90);
      expect(t.color).toMatch(/^#[0-9a-f]{6}$/i);
      const s = templateSummary(t, { builtIn: true, shared: true, createdBy: null });
      expect(s.preview.columns).toHaveLength(n.col);
    });
  }

  /* ---------- 0.67: Prüfbericht 0.63, Paket 4 ---------- */
  for (const t of BUILTIN_TEMPLATES) {
    it(`${t.id}: Regeln ohne tote Verweise und ohne feste Empfänger, Felder und Termine stimmig`, () => {
      const fields = fieldsOf(t);
      const refs: RuleRefs = {
        columns: new Set(t.data.columns.map((_, i) => `col:${i}`)),
        labels: new Set(t.data.labels.map((_, i) => `label:${i}`)),
        members: new Set(),
        fields: new Map(fields.map((f) => [f.id, f])),
        groups: new Set(),
      };
      for (const a of t.data.automations ?? []) {
        expect(ruleProblems({ trigger: a.trigger, when: ruleWhen(a), actions: a.actions }, refs), `${t.id}: ${a.name}`).toEqual([]);
        for (const x of a.actions) {
          if (x.type === 'assign') expect(x.userId, `${t.id}: ${a.name}`).toBe('actor');
          if (x.type === 'notify' && x.recipients) expect(x.recipients.users.length + x.recipients.groups.length, `${t.id}: ${a.name}`).toBe(0);
          expect(['archive'], `${t.id}: keine stillen Löschungen`).not.toContain(x.type);
        }
      }
      // Werte in Beispielkarten und Kartenvorlagen passen zu den Feldern (Auswahl nur mit vorhandenen Optionen)
      for (const card of [...(t.data.cards ?? []), ...(t.data.cardTemplates ?? [])]) {
        for (const [k, v] of Object.entries(card.custom ?? {})) {
          const f = fields.find((x) => x.id === k);
          expect(f, `${t.id}: ${card.title} → ${k}`).toBeTruthy();
          expect(() => normalizeFieldValue(f!, v), `${t.id}: ${card.title} → ${f!.name}`).not.toThrow();
          expect(normalizeFieldValue(f!, v), `${t.id}: ${card.title} → ${f!.name}`).not.toBeNull();
        }
      }
      for (const f of t.data.fields ?? []) if (f.type === 'date') expect(f.name, `${t.id}: Datumsfeld neben der Kartenfrist`).not.toMatch(DATE_CLASH);
      // Beispielkarten: Abhängigkeiten zeigen auf andere vorhandene Karten, ohne Kreis; Stichtag nur mit Einrichtungsfrage
      const cards = t.data.cards ?? [];
      cards.forEach((card, i) => {
        for (const j of card.after ?? []) {
          expect(j, `${t.id}: ${card.title}`).not.toBe(i);
          expect(j, `${t.id}: ${card.title}`).toBeLessThan(cards.length);
          expect(j, `${t.id}: ${card.title} wartet nur auf frühere Karten`).toBeLessThan(i);
        }
        if (card.dueFromSetup !== undefined) {
          expect(t.data.setup, `${t.id}: ${card.title}`).toBeTruthy();
          expect(card.dueInDays ?? null, `${t.id}: ${card.title} – zwei Fristangaben`).toBeNull();
        }
      });
      if (t.data.setup) expect(cards.some((x) => x.dueFromSetup !== undefined)).toBe(true);
      // Formularentwürfe: Vorlage existiert, braucht nur Labels/Felder, die das Board mitbringt
      for (const f of t.data.forms ?? []) {
        const ft = FORM_TEMPLATES.find((x) => x.key === f.template);
        expect(ft, `${t.id}: ${f.template}`).toBeTruthy();
        expect(f.column).toBeLessThan(t.data.columns.length);
        for (const l of ft!.needs.labels) expect(t.data.labels.map((x) => x.name), `${t.id}: Label ${l.name}`).toContain(l.name);
        for (const n of ft!.needs.fields) expect(t.data.fields?.find((x) => x.name === n.name)?.type, `${t.id}: Feld ${n.name}`).toBe(n.type);
      }
      expect(Number.isInteger(t.version ?? 1) && (t.version ?? 1) >= 1).toBe(true);
      // 0.86: höchstens drei angeheftete Felder; verbindliche Regeln erscheinen als „Geregelter Ablauf“
      expect((t.data.fields ?? []).filter((f) => f.pinned).length, `${t.id}: angeheftet`).toBeLessThanOrEqual(3);
      const gated = t.data.columns.some((c) => c.entryGate || c.exitGate || c.locked || c.entryAsk);
      if (gated) expect(templateSummary(t, { builtIn: true, shared: true, createdBy: null }).governed.length, `${t.id}: geregelter Ablauf`).toBeGreaterThan(0);
    });
  }

  it('0.86: Einfaches Kanban ist der empfohlene Einstieg; Rechnungseingang erklärt seine Regeln', () => {
    expect(TEMPLATE_CATALOG.filter((t) => t.recommended).map((t) => t.id)).toEqual(['builtin:simple']);
    const s = templateSummary(TEMPLATE_CATALOG.find((t) => t.id === 'builtin:invoices')!, { builtIn: true, shared: true, createdBy: null });
    expect(s.governed.some((x) => x.includes('Nach „Bezahlt“ nur, wenn'))).toBe(true);
    expect(s.governed.some((x) => x.includes('über 1.000 in „Betrag“ zwei Personen'))).toBe(true);
    expect(s.governed.some((x) => x.includes('„Abgelegt“ ist schreibgeschützt'))).toBe(true);
    expect(s.adjust).toContain('Zweite Freigabe ab 1.000 €');
  });

  it('Design & Medien: Grafik und Druck zuerst, insgesamt fünf Vorlagen', () => {
    const design = TEMPLATE_CATALOG.filter((t) => t.category === 'design').map((t) => t.id);
    expect(design.slice(0, 2)).toEqual(['builtin:graphic', 'builtin:print']);
    expect(design).toHaveLength(5);
    const s = templateSummary(TEMPLATE_CATALOG.find((t) => t.id === 'builtin:gotomarket')!, { builtIn: true, shared: true, createdBy: null });
    expect(s.setup?.label).toBe('Launchdatum');
    expect(templateSummary(TEMPLATE_CATALOG.find((t) => t.id === 'builtin:graphic')!, { builtIn: true, shared: true, createdBy: null }).preview.forms).toEqual(['Gestaltungsauftrag']);
  });

  /* ---------- 0.90: Piloten aus dem Entwicklerbriefing „Kontext und Projektübergang“ (K5) ---------- */
  const byId = (id: string) => BUILTIN_TEMPLATES.find((t) => t.id === id)!;
  it('Einfaches Kanban bleibt schlicht: kein Kontext, keine Zusammenhänge, keine Rollenplätze, keine Spaltenregeln', () => {
    const t = byId('builtin:simple');
    expect(t.data.context).toBeUndefined();
    expect(t.data.fields ?? []).toEqual([]);
    for (const c of t.data.cards ?? []) {
      expect(c.relations).toBeUndefined();
      expect(c.roles).toBeUndefined();
    }
    for (const col of t.data.columns) expect((col as { entryGate?: unknown; exitGate?: unknown }).entryGate ?? (col as { exitGate?: unknown }).exitGate).toBeUndefined();
  });
  it('Kleiner Kundenauftrag (Kundenprojekte v4): Ziel, Briefing als Bezug, Zusammenhänge Vorbereitung → Ergebnis → Übergabe, offene Rollen', () => {
    const t = byId('builtin:clients');
    expect(t.version).toBe(4);
    const cards = t.data.cards!;
    expect(t.data.context?.outcome).toBeTruthy();
    const ref = t.data.context!.refs[0]!;
    expect(ref.kind === 'card' && cards[ref.card]!.title).toMatch(/Briefing/);
    const chain = cards.flatMap((c, i) => (c.relations ?? []).map((r) => [cards[i]!.title, r.kind, cards[r.to]!.title]));
    expect(chain).toHaveLength(3);
    for (const [, , to] of chain) expect(to).toMatch(/^Sonnenkorn/);
    const roles = cards.flatMap((c) => c.roles ?? []);
    expect(roles.length).toBeGreaterThan(0);
    // Nur Rolle und Beitrag – keine Person, keine Kontaktdaten
    for (const r of roles) expect(Object.keys(r).sort()).toEqual(['contribution', 'role']);
    expect(JSON.stringify(roles)).not.toMatch(/@|\+?\d{4,}/);
    // Rechnungsfreigabe bleibt
    expect(t.data.columns.some((c) => (c as { entryGate?: unknown }).entryGate)).toBe(true);
  });
  it('Geregelter Rechnungseingang (v4): Felder, Freigaben und Spaltenregeln unverändert, Ablauf in der Beschreibung', () => {
    const t = byId('builtin:invoices');
    expect(t.version).toBe(4);
    expect(t.data.columns.filter((c) => (c as { entryGate?: unknown }).entryGate)).toHaveLength(3);
    expect(t.data.fields!.map((f) => f.name)).toEqual(['Rechnungsnr.', 'Lieferant', 'Betrag', 'Skonto bis', 'Kostenstelle', 'Sachlich richtig', 'Freigabe', 'Bezahlt am', 'Belegnr.']);
    const d = t.data.context!.description!;
    for (const col of t.data.columns) expect(d).toContain(col.title);
    expect(d).toContain('Vier-Augen');
    for (const c of t.data.cards ?? []) expect(c.roles).toBeUndefined();
  });
});
