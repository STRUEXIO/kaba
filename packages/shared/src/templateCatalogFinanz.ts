import { trK } from './locale.js';
/*
 * 0.83 (Paket E): Vorlagen „Finanzen & Verwaltung“ und „Steuererklärung privat“. Sie nutzen die Bausteine
 * aus 0.79–0.82: verbindliche Spaltenregeln (Vier-Augen-Prinzip), Feldtyp Freigabe, Abfrage beim
 * Hineinziehen, Schreibschutz, laufende Nummern, Zahl rechnen, berechnete Felder, Summen und Kennzahlen.
 * Platzhalter wie im übrigen Katalog („col:“, „label:“, „field:“ mit Index).
 */
import type { BuiltinTemplate } from './templateCatalog.js';
import type { AutomationAction, AutomationPredicate, ConditionGroup, FieldTest } from './automation.js';
import type { ColumnGate, FieldConfig } from './types.js';
import type { FormExpr } from './forms.js';
import { DEFAULT_APPROVAL, type ApprovalConfig } from './approval.js';
import { c, cols, done, fieldBecomes, labelsOf, meOn, opts, view, wg } from './templateHelpers.js';

/* ---------- kleine Bausteine ---------- */

const F = (i: number) => `field:${i}`;
const C = (i: number) => `col:${i}`;
/** Verbindliche Regel – Besitzer*innen dürfen mit Begründung übergehen */
const gate = (message: string, ...items: ConditionGroup['items']): ColumnGate => ({ when: { op: 'all', items }, message, ownerOverride: true });
const anyOf = (...items: ConditionGroup['items']): ConditionGroup => ({ op: 'any', items });
const all = (...items: ConditionGroup['items']): ConditionGroup => ({ op: 'all', items });
const field = (i: number, test: FieldTest): AutomationPredicate => ({ type: 'field', fieldId: F(i), test });
const inCols = (...i: number[]): AutomationPredicate => ({ type: 'column', mode: 'in', columnIds: i.map(C) });
const notCreator: AutomationPredicate = { type: 'actor', mode: 'isNot', who: { kind: 'creator' } };
const notApprover = (i: number): AutomationPredicate => ({ type: 'actor', mode: 'isNot', who: { kind: 'approvedBy', fieldId: F(i) } });
const changed = (i: number, to: FieldTest) => ({ type: 'fieldChanged' as const, fieldId: F(i), to });
const move = (col: number, placement: 'top' | 'bottom' = 'bottom'): AutomationAction => ({ type: 'move', columnId: C(col), placement });
/** Nachricht an Hauptverantwortliche, Zuständige und Beobachtende (nie feste Personen) */
const tell = (text: string): AutomationAction => ({ type: 'notify', text, recipients: { owner: true, assignees: true, watchers: true, users: [], groups: [] } });
const approval = (a: Partial<ApprovalConfig>): FieldConfig => ({ approval: { ...DEFAULT_APPROVAL, ...a } });
const ref = (i: number): FormExpr => ({ k: 'ref', q: F(i) });
const formula = (expr: FormExpr): FieldConfig => ({ formula: { expr, result: 'currency' }, aggregate: 'sum' });
const sum = { aggregate: 'sum' } as const;
/** Kennzahl der Boardübersicht über ein Feld dieses Boards */
const metric = (fieldIndex: number, title: string, groupBy: 'none' | 'column' | 'label' | 'month' | 'assignee' = 'column', cards: 'open' | 'all' = 'all', size: 6 | 12 = 6, labels: number[] = []) =>
  wg('metric', size, { agg: 'sum', map: [{ boardId: 'board', fieldId: F(fieldIndex), ...(labels.length ? { labelIds: labels.map((l) => `label:${l}`) } : {}) }], groupBy, cards, target: null }, title);
/** Vier Tätigkeitsbereiche gemeinnütziger Vereine (Steuerrecht) */
const SPHERES = [
  { name: trK("Ideeller Bereich"), color: 'blue' as const },
  { name: trK("Vermögensverwaltung"), color: 'sky' as const },
  { name: trK("Zweckbetrieb"), color: 'green' as const },
  { name: trK("Wirtschaftl. Geschäftsbetrieb"), color: 'purple' as const },
];

export const FINANCE_TEMPLATES: BuiltinTemplate[] = [
  /* ---------- Kassenprüfung ---------- */
  {
    id: 'builtin:audit',
    name: trK("Kassenprüfung"),
    category: 'finanzen',
    summary: trK("Prüfbereiche von Unterlagen bis Ergebnis – geprüft wird von einer zweiten Person"),
    description:
      trK("Für Kassenprüfer*innen in Vereinen und Organisationen: Jeder Prüfbereich (Bankkonto, Barkasse, Belege eines Bereichs) ist eine Karte mit Prüfcheckliste. Ist die Checkliste fertig, wandert die Karte zur Prüfung; bei einer Beanstandung geht sie mit Frist als Rückfrage an die Kasse. Nach „Geprüft“ darf nur, wer die Karte nicht selbst angelegt hat – und nur mit Ergebnis. Differenzen und geprüfte Belege werden je Spalte summiert."),
    tags: [trK("Vier-Augen-Prinzip"), trK("Prüfcheckliste"), trK("Summen"), trK("Rückfragen mit Frist")],
    color: '#2b8a3e',
    version: 2,
    adjust: [trK("Tätigkeitsbereiche (Labels) – passend zu eurer Satzung"), trK("Frist für Rückfragen an die Kasse: 7 Tage")],
    data: {
      overview: { widgets: [metric(3, trK("Geprüfte Belege")), metric(2, trK("Differenzen")), wg('deadlines', 12)] },
      views: [view(trK("Beanstandungen"), { view: 'list', filter: { labels: labelsOf(4) } }), view(trK("Meine Prüfbereiche"), { filter: { assignees: ['me'], completed: 'hide' } })],
      columns: cols(
        { title: trK("Unterlagen anfordern") },
        { title: trK("Bereit zur Prüfung"), entryRule: trK("Kassenbuch, Kontoauszüge und Belege liegen vor") },
        { title: trK("In Prüfung"), wipLimit: 4 },
        { title: trK("Rückfrage an die Kasse") },
        {
          title: trK("Geprüft"),
          color: 'green',
          entryGate: gate(
            trK("Geprüft wird von einer zweiten Person (nicht von der, die die Karte angelegt hat) – und mit Ergebnis „Ohne Beanstandung“ oder „Mit Hinweisen“."),
            field(0, { op: 'anyOf', optionIds: ['ohne', 'hinweis'] }),
            notCreator,
          ),
        },
      ),
      labels: [...SPHERES, { name: trK("Beanstandung"), color: 'red' }],
      fields: [
        { name: trK("Ergebnis"), pinned: true, type: 'select', showOnCard: true, options: opts(['offen', trK("Offen"), 'gray'], ['ohne', trK("Ohne Beanstandung"), 'green'], ['hinweis', trK("Mit Hinweisen"), 'yellow'], ['beanstandung', trK("Beanstandung"), 'red']) },
        { name: trK("Prüfer*in"), type: 'person' },
        { name: trK("Differenz"), pinned: true, type: 'currency', showOnCard: true, config: sum },
        { name: trK("Geprüfte Belege"), pinned: true, type: 'number', config: { aggregate: 'sum', unit: trK("Belege"), decimals: 0 } },
        { name: trK("Belegnummern"), type: 'text' },
      ],
      cardTemplates: [
        {
          name: trK("Prüfbereich"),
          title: (trK("Prüfbereich:") + " "),
          description:
            '<p><strong>Zeitraum:</strong> </p><p><strong>Unterlagen:</strong> Kassenbuch, Kontoauszüge, Belege</p><p><strong>Stichprobe:</strong> </p><p><strong>Feststellungen:</strong> </p>',
          checklist: [trK("Anfangs- und Endbestand stimmen"), trK("Belege lückenlos und nummeriert"), trK("Kontoauszüge abgeglichen"), trK("Ausgaben durch Beschlüsse gedeckt"), trK("Stichprobe geprüft")],
        },
      ],
      automations: [
        { name: trK("Unterlagen vollständig → bereit zur Prüfung"), trigger: { type: 'checklistDone' }, when: all(inCols(0)), actions: [move(1)] },
        meOn(2, trK("Prüfung beginnt: mir zuweisen")),
        {
          name: trK("Beanstandung → Rückfrage an die Kasse (7 Tage)"),
          trigger: fieldBecomes(0, 'beanstandung'),
          actions: [move(3, 'top'), { type: 'addLabel', labelId: 'label:4' }, { type: 'setDue', days: 7 }, tell(trK("Bei der Kassenprüfung gibt es eine Rückfrage an die Kasse."))],
        },
        {
          name: trK("Ergebnis eingetragen (zweite Person) → Geprüft"),
          trigger: changed(0, { op: 'anyOf', optionIds: ['ohne', 'hinweis'] }),
          when: all(notCreator),
          actions: [move(4, 'top')],
        },
        done(4),
      ],
      cards: [
        c(0, trK("Kontoauszüge Januar bis Dezember"), [0], { checklist: [trK("Girokonto"), trK("Tagesgeld"), 'PayPal'] }),
        c(1, trK("Barkasse: Kassenbuch und Zählprotokoll"), [0], { checklist: [trK("Kassenbuch"), trK("Zählprotokoll 31.12."), trK("Quittungsblock")] }),
        c(2, trK("Belege Sommerfest"), [3], { custom: { [F(3)]: 48, [F(4)]: '112–160' }, checklist: [trK("Einnahmen Getränke"), trK("Einkauf"), trK("Musik und GEMA")] }),
        c(3, trK("Fehlender Beleg Getränkeeinkauf"), [2, 4], { dueInDays: 7, custom: { [F(0)]: 'beanstandung', [F(2)]: -23.4 } }),
        c(4, trK("Mitgliedsbeiträge"), [0], { custom: { [F(0)]: 'ohne', [F(3)]: 112 } }),
      ],
    },
  },

  /* ---------- Rechnungseingang ---------- */
  {
    id: 'builtin:invoices',
    name: trK("Rechnungseingang"),
    category: 'finanzen',
    summary: trK("Eingang, sachliche Prüfung, Freigabe, Zahlung – mit Vier-Augen-Prinzip und Skonto"),
    description:
      trK("Eingangsrechnungen von der Post bis zur Ablage: Wer die Rechnung sachlich prüft, hakt „Sachlich richtig“ ab; freigeben darf jemand anderes, ab 1.000 € braucht es eine zweite Freigabe. Ändert sich der Betrag oder die Datei, verfällt die Freigabe. Bezahlen darf nicht, wer freigegeben hat; beim Verschieben nach „Bezahlt“ fragt KaBa nach dem Zahltag. Jede Rechnung bekommt eine Belegnummer, Skontofristen erinnern zwei Arbeitstage vorher, „Abgelegt“ ist schreibgeschützt."),
    tags: [trK("Vier-Augen-Prinzip"), trK("Freigabe ab Betrag"), trK("Belegnummer"), trK("Skonto-Erinnerung"), trK("Formular")],
    color: '#1864ab',
    version: 4,
    adjust: [trK("Zweite Freigabe ab 1.000 €"), trK("Skonto-Erinnerung 2 Arbeitstage vorher"), trK("Belegnummer ER-Jahr-0001")],
    data: {
      overview: { widgets: [metric(2, trK("Offene Rechnungen"), 'column', 'open', 12), wg('deadlines', 6), wg('tasks', 6, { rows: 10, sort: 'due' }, trK("Ohne Zuständige"), { assignees: ['none'] })] },
      views: [view(trK("Offen nach Fälligkeit"), { view: 'list', filter: { completed: 'hide' }, sort: 'due' }), view(trK("Meine Prüfungen"), { filter: { assignees: ['me'], completed: 'hide' } })],
      columns: cols(
        { title: trK("Eingang") },
        { title: trK("Sachlich prüfen") },
        { title: trK("Freigabe"), entryGate: gate(trK("Erst sachlich prüfen: „Sachlich richtig“ abhaken."), field(5, { op: 'checked' })) },
        { title: trK("Zur Zahlung"), entryGate: gate(trK("Die Rechnung braucht eine Freigabe."), field(6, { op: 'approved' })) },
        {
          title: trK("Bezahlt"),
          color: 'green',
          entryGate: gate(trK("Wer freigegeben hat, bezahlt nicht selbst (Vier-Augen-Prinzip)."), notApprover(6)),
          entryAsk: { fieldIds: [F(7)], required: [F(7)] },
        },
        { title: trK("Abgelegt"), locked: true },
      ),
      labels: [
        { name: trK("Dringend"), color: 'red' },
        { name: trK("Skonto"), color: 'green' },
        { name: trK("Dauerauftrag"), color: 'blue' },
        { name: trK("Rückfrage"), color: 'yellow' },
      ],
      fields: [
        { name: trK("Rechnungsnr."), type: 'text' },
        { name: trK("Lieferant"), type: 'text', showOnCard: true },
        { name: trK("Betrag"), pinned: true, type: 'currency', showOnCard: true, config: sum },
        { name: trK("Skonto bis"), type: 'date' },
        { name: trK("Kostenstelle"), type: 'text' },
        { name: trK("Sachlich richtig"), pinned: true, type: 'checkbox' },
        { name: trK("Freigabe"), pinned: true, type: 'approval', showOnCard: true, config: approval({ notCreator: true, second: { fieldId: F(2), above: 1000 }, resetFields: [F(2)], resetFiles: true }) },
        { name: trK("Bezahlt am"), type: 'date' },
        { name: trK("Belegnr."), type: 'sequence', showOnCard: true, config: { sequence: { prefix: 'ER-{JJJJ}-', digits: 4, yearly: true } } },
      ],
      forms: [{ template: 'rechnung', column: 0, title: trK("Rechnung einreichen") }],
      // 0.90 (K5, Pilot „Geregelter Rechnungseingang“): der geregelte Ablauf steht in „Worum es geht“; was für den
      // nächsten Schritt fehlt, zeigt der Hinweis an der Karte aus denselben Spaltenregeln
      context: {
        description:
          trK("Geregelter Rechnungseingang: Eingang → Sachlich prüfen → Freigabe → Zur Zahlung → Bezahlt → Abgelegt.\n• In „Freigabe“ erst mit „Sachlich richtig“.\n• In „Zur Zahlung“ erst mit Freigabe – die gibt nicht, wer die Karte angelegt hat; ab 1.000 € braucht es eine zweite Freigabe. Ändert sich Betrag oder Rechnungsdatei, verfällt die Freigabe.\n• Nach „Bezahlt“ nicht durch die Person, die freigegeben hat (Vier-Augen-Prinzip); KaBa fragt nach dem Zahltag.\n• „Abgelegt“ ist schreibgeschützt."),
        outcome: trK("Jede Rechnung ist sachlich geprüft, freigegeben, fristgerecht bezahlt und abgelegt"),
        refs: [],
      },
      automations: [
        { name: trK("Per Formular mit Rechnung eingegangen → sachlich prüfen"), trigger: { type: 'created', columnId: C(0) }, when: all({ type: 'files', kind: 'any', includeComments: false, min: 1 }), actions: [move(1)] },
        { name: trK("Rechnung angehängt → sachlich prüfen"), trigger: { type: 'fileAdded', kind: 'any', includeComments: false }, when: all(inCols(0)), actions: [move(1)] },
        meOn(1, trK("Sachliche Prüfung: mir zuweisen")),
        { name: trK("Sachlich richtig → zur Freigabe"), trigger: changed(5, { op: 'checked' }), when: all(inCols(0, 1)), actions: [move(2), tell(trK("Eine Rechnung wartet auf Freigabe."))] },
        { name: trK("Freigegeben → zur Zahlung"), trigger: changed(6, { op: 'approved' }), when: all(inCols(2)), actions: [move(3)] },
        {
          name: trK("Abgelehnt → zurück zur sachlichen Prüfung"),
          trigger: changed(6, { op: 'rejected' }),
          actions: [move(1, 'top'), { type: 'clearField', fieldId: F(5) }, { type: 'addLabel', labelId: 'label:3' }, tell(trK("Eine Rechnung wurde bei der Freigabe abgelehnt."))],
        },
        {
          name: trK("Skonto: zwei Arbeitstage vorher erinnern"),
          trigger: { type: 'dateReached', which: 'due', fieldId: F(3), offset: { mode: 'workdays', days: -2, time: '09:00' } },
          when: all(inCols(0, 1, 2, 3)),
          actions: [{ type: 'addLabel', labelId: 'label:1' }, tell(trK("Die Skontofrist läuft in zwei Arbeitstagen ab."))],
        },
        { name: trK("Bezahlt → abhaken"), trigger: { type: 'moved', columnId: C(4) }, actions: [{ type: 'complete' }] },
      ],
      cards: [
        c(0, 'Stadtwerke – Strom Oktober', [2], { custom: { [F(1)]: trK("Stadtwerke"), [F(2)]: 184.2 } }),
        c(1, trK("Druckerei Müller – Flyer Herbst"), [], { custom: { [F(0)]: '2026-1187', [F(1)]: trK("Druckerei Müller"), [F(2)]: 1450, [F(4)]: trK("Öffentlichkeitsarbeit") } }),
        c(1, trK("Getränkehandel – Sommerfest"), [1], { dueInDays: 10, custom: { [F(1)]: trK("Getränke Huber"), [F(2)]: 612.75, [F(4)]: trK("Sommerfest") } }),
        c(2, trK("Büromaterial"), [], { custom: { [F(1)]: trK("Bürobedarf Schmidt"), [F(2)]: 86.4, [F(5)]: true } }),
      ],
    },
  },

  /* ---------- Ausgangsrechnungen & Mahnwesen ---------- */
  {
    id: 'builtin:dunning',
    name: trK("Ausgangsrechnungen & Mahnwesen"),
    category: 'finanzen',
    summary: trK("Rechnungsnummern, Zahlungsziel, Mahnstufen mit Gebühren – offene Posten im Blick"),
    description:
      trK("Für Rechnungen, die ihr stellt: Jede Karte bekommt fortlaufend eine Rechnungsnummer. Wird die Rechnung gestellt, gilt ein Zahlungsziel von 14 Tagen. Ist sie überfällig, erhöht KaBa die Mahnstufe, rechnet 5 € Mahngebühr dazu und setzt eine neue Frist; nach der dritten Mahnung geht die Karte zur Klärung. „Offen gesamt“ rechnet Betrag plus Gebühren, Summen zeigen die offenen Posten je Spalte. Beim Verschieben nach „Bezahlt“ fragt KaBa nach dem Zahlungseingang."),
    tags: [trK("Rechnungsnummer"), trK("Mahnstufen"), trK("Berechnetes Feld"), trK("Offene Posten")],
    color: '#c92a2a',
    version: 2,
    adjust: [trK("Zahlungsziel 14 Tage"), trK("Mahngebühr 5 € je Stufe, neue Frist 10 Tage"), trK("Klärung nach der 3. Mahnung"), trK("Rechnungsnummer RE-Jahr-0001")],
    data: {
      overview: { widgets: [metric(4, trK("Offene Posten"), 'column', 'open', 12), metric(2, trK("Umsatz nach Monat"), 'month', 'all', 12)] },
      views: [view(trK("Offene Posten"), { view: 'list', filter: { completed: 'hide' }, sort: 'due' })],
      columns: cols(
        { title: trK("Zu fakturieren") },
        { title: trK("Rechnung gestellt"), entryGate: gate(trK("Ohne Betrag keine Rechnung: Bitte „Betrag“ eintragen."), field(2, { op: 'filled' })) },
        { title: trK("Gemahnt") },
        { title: trK("Klärung"), exitRule: trK("Ratenzahlung, Inkasso oder Ausbuchung entschieden") },
        { title: trK("Bezahlt"), color: 'green', entryAsk: { fieldIds: [F(6)], required: [F(6)] } },
      ),
      labels: [
        { name: trK("Teilzahlung"), color: 'yellow' },
        { name: trK("Gutschrift"), color: 'blue' },
        { name: trK("Klärung"), color: 'red' },
      ],
      fields: [
        { name: trK("Rechnungsnr."), type: 'sequence', showOnCard: true, config: { sequence: { prefix: 'RE-{JJJJ}-', digits: 4, yearly: true } } },
        { name: trK("Kunde"), pinned: true, type: 'text', showOnCard: true },
        { name: trK("Betrag"), type: 'currency', config: sum },
        { name: trK("Mahngebühren"), type: 'currency', config: sum },
        { name: trK("Offen gesamt"), pinned: true, type: 'formula', showOnCard: true, config: formula({ k: 'op', op: '+', a: ref(2), b: ref(3) }) },
        { name: trK("Mahnstufe"), pinned: true, type: 'number', showOnCard: true, config: { decimals: 0 } },
        { name: trK("Zahlungseingang am"), type: 'date' },
      ],
      automations: [
        { name: trK("Rechnung gestellt: Zahlungsziel 14 Tage"), trigger: { type: 'moved', columnId: C(1) }, actions: [{ type: 'setDue', days: 14 }] },
        {
          name: trK("Rechnung gestellt: Mahnstufe und Gebühren starten bei 0"),
          trigger: { type: 'moved', columnId: C(1) },
          when: all(field(5, { op: 'empty' })),
          actions: [
            { type: 'calcField', fieldId: F(5), op: 'set', value: 0 },
            { type: 'calcField', fieldId: F(3), op: 'set', value: 0 },
          ],
        },
        // Zuerst prüfen, ob schon dreimal gemahnt wurde – sonst würde die dritte Mahnung sofort zur Klärung führen
        {
          name: trK("Nach der dritten Mahnung überfällig → Klärung"),
          trigger: { type: 'overdue' },
          when: all(inCols(2), field(5, { op: 'gte', value: 3 })),
          actions: [move(3, 'top'), { type: 'addLabel', labelId: 'label:2' }, tell(trK("Auch nach der dritten Mahnung ist nicht bezahlt – bitte klären."))],
        },
        {
          name: trK("Überfällig → mahnen (Stufe +1, 5 € Gebühr, 10 Tage)"),
          trigger: { type: 'overdue' },
          when: all(inCols(1, 2), field(5, { op: 'lt', value: 3 })),
          actions: [
            move(2, 'top'),
            { type: 'calcField', fieldId: F(5), op: 'add', value: 1 },
            { type: 'calcField', fieldId: F(3), op: 'add', value: 5 },
            { type: 'setDue', days: 10 },
            tell(trK("Eine Rechnung ist überfällig – die Mahnstufe wurde erhöht. Bitte Mahnung verschicken.")),
          ],
        },
        { name: trK("Bezahlt → abhaken"), trigger: { type: 'moved', columnId: C(4) }, actions: [{ type: 'complete' }, { type: 'clearDue' }] },
      ],
      cards: [
        c(0, trK("Workshop Teamtag"), [], { custom: { [F(1)]: trK("Stadtbibliothek"), [F(2)]: 780 } }),
        c(1, trK("Saalmiete Oktober"), [], { dueInDays: 9, custom: { [F(1)]: trK("Musikschule"), [F(2)]: 350, [F(3)]: 0, [F(5)]: 0 } }),
        c(2, trK("Standgebühr Herbstmarkt"), [], { dueInDays: 4, custom: { [F(1)]: 'Café Sonnenkorn', [F(2)]: 120, [F(3)]: 5, [F(5)]: 1 } }),
        c(4, trK("Anzeige Festschrift"), [], { custom: { [F(1)]: trK("Autohaus Berg"), [F(2)]: 450, [F(3)]: 0, [F(5)]: 0 } }),
      ],
    },
  },

  /* ---------- Auslagen & Reisekosten ---------- */
  {
    id: 'builtin:expenses',
    name: trK("Auslagen & Reisekosten"),
    category: 'finanzen',
    summary: trK("Auslagen einreichen, Beleg prüfen, freigeben, erstatten – Fahrtkosten rechnet KaBa"),
    description:
      trK("Wer etwas vorgestreckt hat, reicht es per Formular oder als Karte ein: Betrag und Beleg, bei Fahrten die Kilometer – die Fahrtkosten (0,30 € je km) rechnet KaBa. Ohne Beleg geht die Karte in die Rückfrage. Freigeben darf nicht, wer eingereicht hat; ab 500 € braucht es zwei Freigaben. Auszahlen darf nicht, wer freigegeben hat, und beim Verschieben nach „Erstattet“ fragt KaBa nach dem Auszahlungstag."),
    tags: [trK("Vier-Augen-Prinzip"), trK("Kilometerpauschale"), trK("Formular"), trK("Belegpflicht")],
    color: '#e8590c',
    version: 3,
    adjust: [trK("Kilometerpauschale 0,30 € (Formel „Fahrtkosten“)"), trK("Zweite Freigabe ab 500 €")],
    data: {
      overview: { widgets: [metric(0, trK("Offene Auslagen"), 'column', 'open'), metric(2, trK("Fahrtkosten"), 'column', 'open'), metric(0, trK("Erstattet nach Monat"), 'month', 'all', 12)] },
      columns: cols(
        { title: trK("Eingereicht") },
        { title: trK("Rückfrage") },
        {
          title: trK("Prüfung & Freigabe"),
          entryGate: { when: anyOf({ type: 'files', kind: 'any', includeComments: false, min: 1 }, field(1, { op: 'filled' })), message: trK("Bitte einen Beleg anhängen (bei Fahrten genügen die Kilometer)."), ownerOverride: true },
        },
        { title: trK("Zur Auszahlung"), entryGate: gate(trK("Die Auslage braucht eine Freigabe."), field(4, { op: 'approved' })) },
        {
          title: trK("Erstattet"),
          color: 'green',
          entryGate: gate(trK("Wer freigegeben hat, zahlt nicht selbst aus (Vier-Augen-Prinzip)."), notApprover(4)),
          entryAsk: { fieldIds: [F(5)], required: [F(5)] },
        },
      ),
      labels: [
        { name: trK("Reisekosten"), color: 'blue' },
        { name: trK("Bewirtung"), color: 'orange' },
        { name: 'Material', color: 'green' },
        { name: trK("Beleg fehlt"), color: 'red' },
      ],
      fields: [
        { name: trK("Betrag"), pinned: true, type: 'currency', showOnCard: true, config: sum },
        { name: trK("Kilometer"), type: 'number', config: { aggregate: 'sum', unit: 'km', decimals: 0 } },
        { name: trK("Fahrtkosten"), pinned: true, type: 'formula', showOnCard: true, config: formula({ k: 'op', op: '*', a: ref(1), b: { k: 'num', v: 0.3 } }) },
        { name: trK("Anlass"), type: 'text' },
        { name: trK("Freigabe"), pinned: true, type: 'approval', showOnCard: true, config: approval({ notCreator: true, second: { fieldId: F(0), above: 500 }, resetFields: [F(0), F(1)], resetFiles: true }) },
        { name: trK("Ausgezahlt am"), type: 'date' },
        { name: trK("Kostenstelle"), type: 'text' },
      ],
      forms: [{ template: 'auslage', column: 0, title: trK("Auslage einreichen") }],
      cardTemplates: [
        { name: trK("Auslage"), title: (trK("Auslage:") + " "), description: '<p><strong>Wofür:</strong> </p><p>Beleg als Datei anhängen.</p>', assignCreator: false },
        { name: trK("Dienstfahrt"), title: (trK("Fahrt:") + " "), labelIds: ['label:0'], description: '<p><strong>Von – nach:</strong> </p><p><strong>Anlass:</strong> </p><p>Kilometer ins Feld „Kilometer“ – die Fahrtkosten rechnet KaBa.</p>' },
      ],
      automations: [
        {
          name: trK("Ohne Beleg eingereicht → Rückfrage"),
          trigger: { type: 'created', columnId: C(0) },
          when: all({ type: 'files', kind: 'any', includeComments: false, min: 0 }, field(1, { op: 'empty' })),
          actions: [move(1), { type: 'addLabel', labelId: 'label:3' }],
        },
        { name: trK("Beleg nachgereicht → Prüfung"), trigger: { type: 'fileAdded', kind: 'any', includeComments: false }, when: all(inCols(0, 1)), actions: [{ type: 'removeLabel', labelId: 'label:3' }, move(2)] },
        { name: trK("Freigegeben → zur Auszahlung"), trigger: changed(4, { op: 'approved' }), when: all(inCols(2)), actions: [move(3)] },
        { name: trK("Abgelehnt → Rückfrage"), trigger: changed(4, { op: 'rejected' }), actions: [move(1, 'top'), tell(trK("Eine Auslage wurde nicht freigegeben – bitte die Begründung im Verlauf ansehen."))] },
        { name: trK("Erstattet → abhaken"), trigger: { type: 'moved', columnId: C(4) }, actions: [{ type: 'complete' }] },
      ],
      cards: [
        c(0, trK("Fahrt zum Landesverbandstreffen"), [0], { custom: { [F(1)]: 148, [F(3)]: trK("Landesverbandstreffen") } }),
        c(1, trK("Blumen für die Jubilarin"), [1, 3], { custom: { [F(0)]: 24.9, [F(3)]: trK("Ehrung") } }),
        c(2, trK("Bastelmaterial Kindergruppe"), [2], { custom: { [F(0)]: 63.15, [F(3)]: trK("Kindergruppe") } }),
      ],
    },
  },

  /* ---------- Monatsabschluss ---------- */
  {
    id: 'builtin:monthclose',
    name: trK("Monatsabschluss"),
    category: 'finanzen',
    summary: trK("Wiederkehrende Abschlussaufgaben mit Kontrolle durch eine zweite Person"),
    description:
      trK("Die Aufgaben, die jeden Monat anstehen – Bankabstimmung, Kasse, offene Posten, Lohn, Umsatzsteuer-Voranmeldung – kommen als wiederkehrende Karten mit Checkliste. Ist die Checkliste fertig, geht die Karte zur Kontrolle; abschließen darf nur jemand anderes als die Person, die sie zur Kontrolle gegeben hat. Gefundene Abweichungen werden summiert."),
    tags: [trK("Wiederkehrend"), trK("Vier-Augen-Kontrolle"), trK("Checklisten"), trK("Mit Beispielkarten")],
    color: '#5f3dc4',
    version: 2,
    cardsDefault: true,
    adjust: [trK("Fristen der wiederkehrenden Aufgaben (Tag im Monat)")],
    data: {
      overview: { widgets: [wg('deadlines', 12), metric(0, trK("Abweichungen"), 'month', 'all', 12)] },
      columns: cols(
        { title: trK("Anstehend") },
        { title: trK("In Arbeit") },
        { title: trK("Zur Kontrolle") },
        {
          title: trK("Erledigt"),
          color: 'green',
          entryGate: gate(trK("Kontrolle durch eine zweite Person: Wer die Aufgabe zur Kontrolle gegeben hat, schließt sie nicht selbst ab."), {
            type: 'actor',
            mode: 'isNot',
            who: { kind: 'movedTo', columnId: C(2) },
          }),
        },
      ),
      labels: [
        { name: 'Bank', color: 'blue' },
        { name: trK("Kasse"), color: 'green' },
        { name: trK("Lohn"), color: 'purple' },
        { name: trK("Steuer"), color: 'orange' },
      ],
      fields: [{ name: trK("Abweichung"), pinned: true, type: 'currency', showOnCard: true, config: sum }],
      automations: [
        meOn(1),
        { name: trK("Checkliste fertig → zur Kontrolle"), trigger: { type: 'checklistDone' }, when: all(inCols(0, 1)), actions: [move(2), tell(trK("Eine Abschlussaufgabe wartet auf Kontrolle."))] },
        done(3),
      ],
      cards: [
        c(0, trK("Bankkonten abstimmen"), [0], { dueInDays: 5, checklist: [trK("Kontoauszüge importiert"), trK("Buchungen zugeordnet"), trK("Saldo stimmt")], recurrence: { freq: 'monthly', interval: 1, basis: 'due' } }),
        c(0, trK("Kasse zählen und Kassenbuch abschließen"), [1], { dueInDays: 3, checklist: [trK("Bestand gezählt"), trK("Kassenbuch fortgeschrieben"), trK("Belege abgelegt")], recurrence: { freq: 'monthly', interval: 1, basis: 'due' } }),
        c(0, trK("Offene Posten prüfen"), [0], { dueInDays: 7, checklist: [trK("Eingangsrechnungen fällig?"), trK("Ausgangsrechnungen überfällig?"), trK("Mahnungen verschickt")], recurrence: { freq: 'monthly', interval: 1, basis: 'due' } }),
        c(0, trK("Lohnabrechnung kontrollieren"), [2], { dueInDays: 8, checklist: [trK("Stunden und Zuschläge"), trK("Ein- und Austritte"), trK("Überweisungen")], recurrence: { freq: 'monthly', interval: 1, basis: 'due' } }),
        c(0, trK("Umsatzsteuer-Voranmeldung"), [3], { dueInDays: 10, checklist: [trK("Umsätze abgestimmt"), trK("Vorsteuer geprüft"), trK("Übermittelt")], recurrence: { freq: 'monthly', interval: 1, basis: 'due' } }),
      ],
    },
  },

  /* ---------- Jahresabschluss & Steuern ---------- */
  {
    id: 'builtin:yearclose',
    name: trK("Jahresabschluss & Steuern"),
    category: 'finanzen',
    summary: trK("Vom Inventar bis zur Abgabe beim Finanzamt – mit Freigabe durch den Vorstand"),
    description:
      trK("Der Jahresabschluss als Fahrplan rückwärts von der Abgabefrist: Beim Einrichten gibst du die Frist an, die Beispielkarten bekommen ihre Termine davor. Was fehlt, sammelt „Unterlagen fehlen“. Ans Steuerbüro geht eine Karte erst mit fertiger Checkliste; abgeschlossen ist sie erst mit Freigabe – und die gibt nicht, wer zuständig war."),
    tags: [trK("Stichtag"), trK("Freigabe"), trK("Abhängigkeiten"), trK("Steuerbüro")],
    color: '#364fc7',
    version: 2,
    adjust: [trK("Abstände der Aufgaben zur Abgabefrist"), trK("Erinnerung 3 Tage vor „Unterlagen bis“")],
    data: {
      setup: { label: trK("Abgabefrist"), help: trK("Bis wann müssen Abschluss und Steuererklärungen beim Finanzamt sein? Die Aufgaben bekommen ihre Fristen davor.") },
      overview: { widgets: [wg('deadlines', 12), wg('blocked', 6, { rows: 10 }), wg('ready', 6, { rows: 10 })] },
      views: [view(trK("Zeitplan"), { view: 'timeline' })],
      columns: cols(
        { title: trK("Vorbereiten") },
        { title: trK("Unterlagen fehlen") },
        { title: trK("In Arbeit"), wipLimit: 5 },
        { title: trK("Beim Steuerbüro"), entryGate: gate(trK("Erst die Checkliste abarbeiten – dann geht es ans Steuerbüro."), { type: 'checklist', op: 'complete' }) },
        { title: trK("Freigabe") },
        { title: trK("Abgeschlossen"), color: 'green', entryGate: gate(trK("Der Abschluss braucht eine Freigabe."), field(0, { op: 'approved' })) },
      ),
      labels: [
        { name: trK("Bilanz / EÜR"), color: 'blue' },
        { name: trK("Körperschaftsteuer"), color: 'purple' },
        { name: trK("Umsatzsteuer"), color: 'orange' },
        { name: trK("Gemeinnützigkeit"), color: 'green' },
      ],
      fields: [
        { name: trK("Freigabe"), pinned: true, type: 'approval', showOnCard: true, config: approval({ notCreator: false, notAssignee: true, resetFiles: true }) },
        { name: trK("Ansprechperson Steuerbüro"), type: 'text' },
        { name: trK("Unterlagen bis"), pinned: true, type: 'date' },
      ],
      automations: [
        meOn(2),
        { name: trK("Zur Freigabe: Verantwortliche informieren"), trigger: { type: 'moved', columnId: C(4) }, actions: [tell(trK("Ein Teil des Jahresabschlusses wartet auf Freigabe."))] },
        { name: trK("Freigegeben → abgeschlossen"), trigger: changed(0, { op: 'approved' }), when: all(inCols(4)), actions: [move(5, 'top')] },
        { name: trK("Abgelehnt → zurück in Arbeit"), trigger: changed(0, { op: 'rejected' }), actions: [move(2, 'top'), tell(trK("Die Freigabe wurde abgelehnt – bitte die Begründung im Verlauf ansehen."))] },
        {
          name: trK("Unterlagen bis: drei Tage vorher erinnern"),
          trigger: { type: 'dateReached', which: 'due', fieldId: F(2), offset: { mode: 'calendar', days: -3, time: '09:00' } },
          when: all(inCols(0, 1)),
          actions: [tell(trK("In drei Tagen müssen die Unterlagen beim Steuerbüro sein."))],
        },
        done(5),
      ],
      cards: [
        c(0, trK("Inventur und Bestandsliste"), [0], { dueFromSetup: -75, checklist: [trK("Kasse"), trK("Lager"), trK("Anlagen")] }),
        c(0, trK("Konten zum 31.12. abstimmen"), [0], { dueFromSetup: -70, checklist: ['Bank', trK("Kasse"), trK("Forderungen"), trK("Verbindlichkeiten")] }),
        c(1, trK("Spendenbelege und Zuwendungsliste"), [3], { dueFromSetup: -60 }),
        c(0, trK("Belege an das Steuerbüro"), [0], { dueFromSetup: -55, after: [0, 1, 2], checklist: [trK("Buchhaltung exportiert"), trK("Belege vollständig"), trK("Fragen notiert")] }),
        c(0, trK("Abschluss prüfen und freigeben"), [0], { dueFromSetup: -14, after: [3] }),
        c(0, trK("Steuererklärungen abgeben"), [1, 2], { dueFromSetup: 0, after: [4] }),
      ],
    },
  },

  /* ---------- Haushalts- und Budgetplanung ---------- */
  {
    id: 'builtin:budget',
    name: trK("Haushalts- & Budgetplanung"),
    category: 'finanzen',
    summary: trK("Plan, Ist und Abweichung je Posten – Summen je Spalte, Übersicht mit Kennzahlen"),
    description:
      trK("Jeder Haushaltsposten ist eine Karte mit Plan und Ist; die Abweichung rechnet KaBa. Posten wandern vom Entwurf über die Abstimmung zum Beschluss und werden im laufenden Jahr mit Ist-Werten gefüllt. Summen stehen im Spaltenkopf, die Boardübersicht zeigt Plan und Ist getrennt für Einnahmen und Ausgaben. Geht ein Posten über den Plan, bekommt er ein Label und die Verantwortlichen eine Nachricht."),
    tags: [trK("Plan/Ist"), trK("Berechnetes Feld"), trK("Summen"), trK("Kennzahlen")],
    color: '#087f5b',
    version: 3,
    adjust: [trK("Kategorien Einnahme/Ausgabe (Labels) – jeder Posten braucht genau eines")],
    data: {
      overview: {
        widgets: [
          metric(0, trK("Einnahmen – Plan"), 'column', 'all', 6, [0]),
          metric(1, trK("Einnahmen – Ist"), 'column', 'all', 6, [0]),
          metric(0, trK("Ausgaben – Plan"), 'column', 'all', 6, [1]),
          metric(1, trK("Ausgaben – Ist"), 'column', 'all', 6, [1]),
          metric(2, trK("Ausgaben – Abweichung (über Plan positiv)"), 'column', 'all', 12, [1]),
        ],
      },
      views: [view(trK("Einnahmen"), { view: 'table', filter: { labels: labelsOf(0) } }), view(trK("Ausgaben"), { view: 'table', filter: { labels: labelsOf(1) } }), view(trK("Über Plan"), { view: 'list', filter: { labels: labelsOf(2) } })],
      columns: cols(
        { title: trK("Entwurf") },
        { title: trK("Abstimmung") },
        { title: trK("Beschlossen"), entryGate: gate(trK("Ein Posten braucht einen Planwert, bevor er beschlossen wird."), field(0, { op: 'filled' })) },
        { title: trK("Laufend") },
        { title: trK("Abgerechnet"), color: 'green', entryGate: gate(trK("Zum Abrechnen bitte den Ist-Wert eintragen."), field(1, { op: 'filled' })) },
      ),
      labels: [
        { name: trK("Einnahme"), color: 'green' },
        { name: trK("Ausgabe"), color: 'orange' },
        { name: trK("Über Plan"), color: 'red' },
      ],
      fields: [
        { name: 'Plan', pinned: true, type: 'currency', showOnCard: true, config: sum },
        { name: trK("Ist"), pinned: true, type: 'currency', showOnCard: true, config: sum },
        { name: trK("Abweichung"), pinned: true, type: 'formula', showOnCard: true, config: formula({ k: 'op', op: '-', a: ref(1), b: ref(0) }) },
        { name: trK("Kostenstelle"), type: 'text' },
      ],
      automations: [
        {
          name: trK("Ausgabe über Plan → Label und Nachricht"),
          trigger: { type: 'fieldChanged', fieldId: F(1) },
          when: all({ type: 'labels', mode: 'any', labelIds: labelsOf(1) }, field(2, { op: 'gt', value: 0 })),
          actions: [{ type: 'addLabel', labelId: 'label:2' }, tell(trK("Ein Haushaltsposten liegt über dem Plan."))],
        },
        { name: trK("Wieder im Plan → Label weg"), trigger: { type: 'fieldChanged', fieldId: F(1) }, when: all(field(2, { op: 'lte', value: 0 })), actions: [{ type: 'removeLabel', labelId: 'label:2' }] },
        done(4),
      ],
      cards: [
        c(0, trK("Mitgliedsbeiträge"), [0], { custom: { [F(0)]: 18000 } }),
        c(1, trK("Zuschuss Stadt"), [0], { custom: { [F(0)]: 5000 } }),
        c(2, trK("Hallenmiete"), [1], { custom: { [F(0)]: 6400, [F(3)]: 'Sport' } }),
        c(3, trK("Übungsleitungen"), [1], { custom: { [F(0)]: 9600, [F(1)]: 7200, [F(3)]: 'Sport' } }),
        c(3, trK("Versicherungen"), [1, 2], { custom: { [F(0)]: 1200, [F(1)]: 1340 } }),
        c(4, trK("Sommerfest"), [0], { custom: { [F(0)]: 2500, [F(1)]: 3120.5 } }),
      ],
    },
  },

  /* ---------- Spenden & Zuwendungsbestätigungen ---------- */
  {
    id: 'builtin:donations',
    name: trK("Spenden & Zuwendungsbestätigungen"),
    category: 'finanzen',
    summary: trK("Spendeneingang, Bestätigung mit fortlaufender Nummer, Versand und Dank"),
    description:
      trK("Für gemeinnützige Organisationen: Jede Spende ist eine Karte mit Betrag, Eingangsdatum und Art; die Bestätigungsnummer vergibt KaBa fortlaufend je Jahr. Über 300 € markiert KaBa die Bestätigung als Pflicht, Sachspenden bekommen eine Checkliste für den Wertnachweis. Versendet ist eine Bestätigung erst mit angehängtem PDF; „Abgelegt“ ist schreibgeschützt."),
    tags: [trK("Laufende Nummer"), trK("Summen"), trK("Sachspenden"), trK("Schreibschutz")],
    color: '#a61e4d',
    version: 2,
    adjust: [trK("Grenze für die Bestätigungspflicht: 300 €"), trK("Großspende ab 1.000 €"), trK("Bestätigungsnummer ZB-Jahr-001")],
    data: {
      overview: { widgets: [metric(1, trK("Spenden nach Monat"), 'month', 'all', 12), metric(1, trK("Spenden nach Art"), 'label')] },
      views: [view(trK("Bestätigung fällig"), { view: 'list', filter: { labels: labelsOf(0), completed: 'hide' } })],
      columns: cols(
        { title: trK("Eingegangen") },
        { title: trK("Zu bestätigen"), entryGate: gate(trK("Für die Bestätigung braucht es Betrag und Eingangsdatum."), field(1, { op: 'filled' }), field(2, { op: 'filled' })) },
        { title: trK("Bestätigung erstellt") },
        { title: trK("Versendet"), color: 'green', entryGate: gate(trK("Bitte die Zuwendungsbestätigung als PDF anhängen."), { type: 'files', kind: 'pdf', includeComments: false, min: 1 }) },
        { title: trK("Abgelegt"), locked: true },
      ),
      labels: [
        { name: trK("Bestätigung Pflicht"), color: 'orange' },
        { name: trK("Sammelbestätigung"), color: 'blue' },
        { name: trK("Dank offen"), color: 'yellow' },
        { name: trK("Großspende"), color: 'purple' },
      ],
      fields: [
        { name: trK("Spender*in"), pinned: true, type: 'text', showOnCard: true },
        { name: trK("Betrag"), pinned: true, type: 'currency', showOnCard: true, config: sum },
        { name: trK("Eingang am"), type: 'date' },
        { name: trK("Art"), pinned: true, type: 'select', showOnCard: true, options: opts(['geld', trK("Geldspende"), 'green'], ['sach', trK("Sachspende"), 'blue'], ['verzicht', trK("Aufwandsverzicht"), 'purple']) },
        { name: trK("Bestätigungsnr."), type: 'sequence', config: { sequence: { prefix: 'ZB-{JJJJ}-', digits: 3, yearly: true } } },
      ],
      automations: [
        { name: trK("Über 300 € → Bestätigung Pflicht"), trigger: { type: 'fieldChanged', fieldId: F(1) }, when: all(field(1, { op: 'gt', value: 300 })), actions: [{ type: 'addLabel', labelId: 'label:0' }] },
        { name: trK("Ab 1.000 € → Großspende, Dank offen"), trigger: { type: 'fieldChanged', fieldId: F(1) }, when: all(field(1, { op: 'gte', value: 1000 })), actions: [{ type: 'labels', add: labelsOf(3, 2), remove: [] }] },
        { name: trK("Sachspende → Wertnachweis"), trigger: fieldBecomes(3, 'sach'), actions: [{ type: 'addChecklist', items: [trK("Wert ermitteln (Rechnung oder Gutachten)"), trK("Alter und Zustand notieren"), trK("Herkunft: Privat- oder Betriebsvermögen")] }] },
        { name: trK("Versendet → abhaken"), trigger: { type: 'moved', columnId: C(3) }, actions: [{ type: 'complete' }] },
      ],
      cards: [
        c(0, trK("Spende Familie Weber"), [], { custom: { [F(0)]: trK("Familie Weber"), [F(1)]: 150, [F(3)]: 'geld' } }),
        c(1, trK("Spende Autohaus Berg"), [0, 3, 2], { custom: { [F(0)]: trK("Autohaus Berg"), [F(1)]: 2000, [F(3)]: 'geld' } }),
        c(1, trK("Laptop für die Geschäftsstelle"), [0], { custom: { [F(0)]: 'K. Sommer', [F(1)]: 420, [F(3)]: 'sach' } }),
        c(2, trK("Fahrtkosten-Verzicht Trainer"), [1], { custom: { [F(0)]: 'M. Yilmaz', [F(1)]: 360, [F(3)]: 'verzicht' } }),
      ],
    },
  },

  /* ---------- Beschaffung mit Freigabe ---------- */
  {
    id: 'builtin:purchasing',
    name: trK("Beschaffung mit Freigabe"),
    category: 'finanzen',
    summary: trK("Bedarf, Vergleichsangebote, Freigabe ab Betrag, Bestellung und Lieferung"),
    description:
      trK("Anschaffungen nachvollziehbar machen: Ab 1.000 € braucht es drei Vergleichsangebote, bevor eine Karte zur Freigabe darf. Freigeben darf nicht, wer den Bedarf angelegt hat; ab 2.500 € braucht es zwei Freigaben, und ändern sich Kosten oder Angebote, verfällt die Freigabe. Erst danach wird bestellt – mit Bestellnummer. Kommt die Lieferung nicht zum erwarteten Termin, gibt es eine Nachricht."),
    tags: [trK("Vier-Augen-Prinzip"), trK("Vergleichsangebote"), trK("Bestellnummer"), trK("Liefertermin")],
    color: '#0b7285',
    version: 2,
    adjust: [trK("Drei Vergleichsangebote ab 1.000 €"), trK("Zweite Freigabe ab 2.500 €")],
    data: {
      overview: { widgets: [metric(0, trK("Kosten nach Spalte"), 'column', 'open'), metric(0, trK("Bestellt nach Monat"), 'month', 'all'), wg('deadlines', 12)] },
      columns: cols(
        { title: trK("Bedarf") },
        { title: trK("Angebote einholen") },
        {
          title: trK("Freigabe"),
          entryGate: {
            when: all(field(0, { op: 'filled' }), anyOf(field(0, { op: 'lt', value: 1000 }), field(2, { op: 'gte', value: 3 }))),
            message: trK("Bitte die geschätzten Kosten eintragen; ab 1.000 € braucht es drei Vergleichsangebote (Feld „Angebote“)."),
            ownerOverride: true,
          },
        },
        { title: trK("Bestellt"), entryGate: gate(trK("Bestellt wird erst nach der Freigabe."), field(3, { op: 'approved' })) },
        { title: trK("Geliefert") },
        trK("Erledigt"),
      ),
      labels: [
        { name: 'IT', color: 'blue' },
        { name: trK("Ausstattung"), color: 'green' },
        { name: trK("Dienstleistung"), color: 'purple' },
        { name: trK("Eilt"), color: 'red' },
      ],
      fields: [
        { name: trK("Kosten (geschätzt)"), pinned: true, type: 'currency', showOnCard: true, config: sum },
        { name: trK("Lieferant"), type: 'text' },
        { name: trK("Angebote"), pinned: true, type: 'number', config: { unit: trK("Angebote"), decimals: 0 } },
        { name: trK("Freigabe"), pinned: true, type: 'approval', showOnCard: true, config: approval({ notCreator: true, second: { fieldId: F(0), above: 2500 }, resetFields: [F(0), F(2)], resetFiles: true }) },
        { name: trK("Bestellnr."), type: 'sequence', config: { sequence: { prefix: 'B-{JJJJ}-', digits: 3, yearly: true } } },
        { name: trK("Lieferung erwartet"), type: 'date' },
      ],
      cardTemplates: [
        {
          name: trK("Bedarf"),
          title: (trK("Bedarf:") + " "),
          description: '<p><strong>Was und wofür:</strong> </p><p><strong>Menge:</strong> </p><p><strong>Bis wann nötig:</strong> </p>',
          checklist: [trK("Angebot 1"), trK("Angebot 2"), trK("Angebot 3")],
          assignCreator: true,
        },
      ],
      automations: [
        { name: trK("Freigabe nötig: Verantwortliche informieren"), trigger: { type: 'moved', columnId: C(2) }, actions: [tell(trK("Eine Anschaffung wartet auf Freigabe."))] },
        { name: trK("Freigegeben → bestellen"), trigger: changed(3, { op: 'approved' }), when: all(inCols(2)), actions: [move(3, 'top')] },
        { name: trK("Abgelehnt → zurück zu den Angeboten"), trigger: changed(3, { op: 'rejected' }), actions: [move(1, 'top'), tell(trK("Eine Anschaffung wurde nicht freigegeben."))] },
        {
          name: trK("Lieferung überfällig → nachfragen"),
          trigger: { type: 'dateReached', which: 'due', fieldId: F(5), offset: { mode: 'workdays', days: 1, time: '09:00' } },
          when: all(inCols(3)),
          actions: [{ type: 'addLabel', labelId: 'label:3' }, tell(trK("Die erwartete Lieferung ist noch nicht da – bitte beim Lieferanten nachfragen."))],
        },
        { name: trK("Geliefert → Wareneingang prüfen"), trigger: { type: 'moved', columnId: C(4) }, actions: [{ type: 'addChecklist', items: [trK("Lieferung vollständig und unbeschädigt"), trK("Rechnung an die Buchhaltung"), trK("Inventarliste ergänzt")] }] },
        { name: trK("Wareneingang fertig → erledigt"), trigger: { type: 'checklistDone' }, when: all(inCols(4)), actions: [move(5)] },
        done(5),
      ],
      cards: [
        c(0, trK("Beamer für den Seminarraum"), [1], { custom: { [F(0)]: 900 } }),
        c(1, trK("Neue Laptops Geschäftsstelle"), [0], { custom: { [F(0)]: 3600, [F(2)]: 2 }, checklist: [trK("Angebot 1"), trK("Angebot 2"), trK("Angebot 3")] }),
        c(2, trK("Reinigung Vereinsheim (Jahresvertrag)"), [2], { custom: { [F(0)]: 1800, [F(1)]: trK("Glanz & Co."), [F(2)]: 3 } }),
        c(5, trK("Erste-Hilfe-Kasten"), [1], { custom: { [F(0)]: 49.9 } }),
      ],
    },
  },
];

/* ---------- Persönlich: Steuererklärung ---------- */
export const TAX_RETURN_TEMPLATE: BuiltinTemplate = {
  id: 'builtin:taxreturn',
  name: trK("Steuererklärung privat"),
  category: 'persoenlich',
  summary: trK("Belege sammeln, Fehlendes nachfordern, eintragen, abgeben – mit Summen je Anlage"),
  description:
    trK("Die eigene Steuererklärung ohne Schuhkarton: Jeder Beleg oder Posten ist eine Karte mit absetzbarem Betrag und Anlage. Was noch fehlt, liegt in „Fehlt noch“ – hängst du die Datei an, ist der Posten vollständig. Beim Einrichten gibst du die Abgabefrist an; Summen zeigen, was je Spalte und Anlage zusammenkommt."),
  tags: [trK("Persönlich"), trK("Stichtag"), trK("Summen"), trK("Mit Beispielkarten")],
  color: '#495057',
  version: 2,
  cardsDefault: true,
  data: {
    setup: { label: trK("Abgabefrist"), help: trK("Bis wann muss die Erklärung beim Finanzamt sein (ohne Steuerberatung meist der 31. Juli des Folgejahres)?") },
    overview: { widgets: [metric(0, trK("Absetzbar nach Anlage"), 'label', 'all', 12)] },
    columns: cols(trK("Sammeln"), trK("Fehlt noch"), trK("Vollständig"), trK("Eingetragen"), trK("Erledigt")),
    labels: [
      { name: trK("Werbungskosten"), color: 'blue' },
      { name: trK("Sonderausgaben"), color: 'purple' },
      { name: trK("Haushaltsnah"), color: 'green' },
      { name: trK("Außergewöhnliche Belastungen"), color: 'orange' },
      { name: trK("Kapitalerträge"), color: 'sky' },
    ],
    fields: [
      { name: trK("Betrag"), pinned: true, type: 'currency', showOnCard: true, config: sum },
      { name: trK("Anlage"), pinned: true, type: 'select', showOnCard: true, options: opts(['n', trK("Anlage N"), 'blue'], ['sonder', trK("Sonderausgaben"), 'purple'], ['kap', trK("Anlage KAP"), 'sky'], ['v', trK("Anlage V"), 'orange'], ['haus', trK("Haushaltsnahe Dienste"), 'green'], ['ab', trK("Außergewöhnl. Belastungen"), 'yellow']) },
    ],
    automations: [
      { name: trK("Beleg angehängt → vollständig"), trigger: { type: 'fileAdded', kind: 'any', includeComments: false }, when: all(inCols(0, 1)), actions: [move(2)] },
      done(4),
    ],
    cards: [
      c(0, trK("Lohnsteuerbescheinigung"), [0], { dueFromSetup: -60, custom: { [F(1)]: 'n' } }),
      c(0, trK("Fahrten zur Arbeit (Pendlerpauschale)"), [0], { dueFromSetup: -45, custom: { [F(1)]: 'n' }, checklist: [trK("Arbeitstage zählen"), trK("Entfernung prüfen")] }),
      c(0, trK("Homeoffice-Tage"), [0], { dueFromSetup: -45, custom: { [F(1)]: 'n' } }),
      c(1, trK("Spendenquittungen"), [1], { dueFromSetup: -30, custom: { [F(1)]: 'sonder' } }),
      c(1, trK("Handwerkerrechnungen"), [2], { dueFromSetup: -30, custom: { [F(1)]: 'haus' } }),
      c(0, trK("Versicherungsbeiträge"), [1], { dueFromSetup: -30, custom: { [F(1)]: 'sonder' } }),
      c(0, trK("Jahressteuerbescheinigung der Bank"), [4], { dueFromSetup: -30, custom: { [F(1)]: 'kap' } }),
      c(0, trK("Erklärung abschicken"), [], { dueFromSetup: 0, after: [0, 1, 2, 3, 4, 5, 6] }),
    ],
  },
};
