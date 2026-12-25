import { trK } from './locale.js';
/*
 * Mitgelieferte Board-Vorlagen (0.29): Kategorien, Kurzbeschreibung für die Kachel, Erklärung für die
 * Detailseite, Merkmale und Beispielkarten für die Vorschau. Platzhalter in Automationen und Karten:
 * „col:<index>“, „label:<index>“, „field:<index>“ (siehe templates.ts).
 */
import type { BoardTemplateData } from './templates.js';
import { DEFAULT_APPROVAL } from './approval.js';

export const TEMPLATE_CATEGORIES = [
  ['projekte', trK("Projekte & Teamarbeit")],
  ['veranstaltungen', trK("Veranstaltungen")],
  ['bildung', trK("Bildung & Schule")],
  ['marketing', trK("Marketing & Kommunikation")],
  ['design', trK("Design & Medien")],
  ['verein', trK("Verein & Ehrenamt")],
  ['finanzen', trK("Finanzen & Verwaltung")],
  ['personal', trK("Personal & Organisation")],
  ['it', trK("Software & IT")],
  ['service', trK("Anfragen & Service")],
  ['vertrieb', trK("Vertrieb & Kunden")],
  ['persoenlich', trK("Persönlich & Alltag")],
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number][0];
export const TEMPLATE_CATEGORY_LABELS: Record<TemplateCategory | 'eigene', string> = {
  ...(Object.fromEntries(TEMPLATE_CATEGORIES) as Record<TemplateCategory, string>),
  eigene: trK("Eigene Vorlagen"),
};

export interface BuiltinTemplate {
  id: string;
  name: string;
  category: TemplateCategory;
  /** Eine Zeile für die Kachel */
  summary: string;
  /** Zwei, drei Sätze für die Detailseite */
  description: string;
  /** Merkmale als Chips, z. B. „WIP-Limit“, „Checklisten“ */
  tags: string[];
  /** Akzentfarbe der Vorschau (HEX) */
  color: string;
  /** Beispielkarten standardmäßig mit anlegen (Checklisten-Vorlagen wie Umzug, Onboarding) */
  cardsDefault?: boolean;
  /** 0.86: Werte, die in der Vorlage stecken und vor dem Start angepasst werden sollten */
  adjust?: string[];
  /** 0.86: im Katalog als empfohlener Einstieg hervorheben */
  recommended?: boolean;
  /**
   * 0.67: Fassung der Vorlage (ohne Angabe 1). Bei inhaltlichen Änderungen erhöhen – bestehende Boards merken
   * sich Kennung und Fassung und werden nie nachträglich verändert.
   */
  version?: number;
  data: BoardTemplateData;
}

import { c, cols, opts, fieldBecomes, view, labelsOf, wg, ROWS, done, meOn } from './templateHelpers.js';
import { FINANCE_TEMPLATES, TAX_RETURN_TEMPLATE } from './templateCatalogFinanz.js';

export const TEMPLATE_CATALOG: BuiltinTemplate[] = [
  /* ---------- Projekte & Teamarbeit ---------- */
  {
    id: 'builtin:simple',
    recommended: true,
    name: trK("Einfaches Kanban"),
    category: 'projekte',
    summary: trK("Offen, In Arbeit, Prüfung, Erledigt – der bewährte Start"),
    description:
      trK("Das klassische Kanban-Board für jede Art von Aufgaben. Vier Spalten zeigen auf einen Blick, was ansteht, was läuft und was fertig ist. Wer eine Karte nach „Erledigt“ zieht, hakt sie automatisch ab."),
    tags: [trK("4 Spalten"), trK("Automatisch erledigt")],
    color: '#3b5bdb',
    data: {
      columns: cols(trK("Offen"), trK("In Arbeit"), trK("Prüfung"), trK("Erledigt")),
      labels: [
        { name: trK("Wichtig"), color: 'red' },
        { name: trK("Schnell erledigt"), color: 'green' },
        { name: trK("Wartet"), color: 'yellow' },
        { name: trK("Idee"), color: 'purple' },
      ],
      automations: [{ name: trK("Erledigt-Spalte hakt ab"), trigger: { type: 'moved', columnId: 'col:3' }, actions: [{ type: 'complete' }] }],
      cards: [
        c(0, trK("Angebot für den Druck einholen"), [0], { dueInDays: 5 }),
        c(0, trK("Termin mit dem Vorstand finden"), [2]),
        c(0, trK("Ideen für das Sommerfest sammeln"), [3]),
        c(1, trK("Website-Texte überarbeiten"), [], { checklist: [trK("Startseite"), trK("Über uns"), trK("Kontakt")] }),
        c(1, trK("Fotos sortieren"), [1]),
        c(2, trK("Flyer-Entwurf"), [], { checklist: [trK("Text"), trK("Bilder"), trK("Freigabe")] }),
        c(3, trK("Raum reserviert"), [1]),
      ],
    },
  },
  {
    id: 'builtin:project',
    version: 5,
    name: trK("Projekt mit Prüfung"),
    category: 'projekte',
    summary: trK("Ideen bis Abschluss, WIP-Limit, Freigabe nach dem Vier-Augen-Prinzip"),
    description:
      trK("Für Projekte, bei denen Qualität zählt: Eine Begrenzung für „In Arbeit“ verhindert Verzetteln, Spaltenregeln sagen, wann eine Aufgabe weiter darf. Ist die Checkliste fertig, ist die Karte prüfbereit und wandert in die Prüfung. Abgeschlossen ist sie erst mit einer Freigabe – und die gibt jemand, der nicht selbst zuständig war; eine Ablehnung schickt die Karte zurück in Arbeit. Für Meilensteine, Risiken und Zulieferungen gibt es eigene Kartenvorlagen; Abhängigkeiten verbinden, was aufeinander wartet."),
    tags: [trK("WIP-Limit"), trK("Vier-Augen-Freigabe"), trK("Meilensteine & Risiken"), trK("5 Automationen")],
    color: '#5f3dc4',
    data: {
      views: [
        view(trK("Meine Aufgaben"), { filter: { assignees: ['me'], completed: 'hide' }, sort: 'due' }),
        view(trK("Meilensteine und Risiken"), { view: 'list', filter: { labels: labelsOf(1, 2) }, sort: 'due' }),
        view(trK("Zeitplan"), { view: 'timeline' }),
      ],
      overview: { widgets: [wg('deadlines', 12), wg('blocked', 6, ROWS), wg('ready', 6, ROWS), wg('tasks', 6, { rows: 10, sort: 'due' }, trK("Ohne Zuständige"), { assignees: ['none'] }), wg('flow', 6)] },
      columns: cols(
        trK("Ideen"),
        { title: trK("Geplant"), entryRule: trK("Ziel und Ansprechperson stehen fest") },
        { title: trK("In Arbeit"), wipLimit: 5 },
        { title: trK("Prüfung"), exitRule: trK("Freigegeben oder zurück zur Überarbeitung") },
        {
          title: trK("Erledigt"),
          color: 'green',
          entryGate: {
            when: { op: 'all', items: [{ type: 'field', fieldId: 'field:0', test: { op: 'approved' } }] },
            message: trK("Erledigt ist eine Aufgabe erst mit Freigabe durch eine zweite Person."),
            ownerOverride: true,
          },
        },
      ),
      labels: [
        { name: trK("Wichtig"), color: 'red' },
        { name: trK("Meilenstein"), color: 'blue' },
        { name: trK("Risiko"), color: 'orange' },
        { name: trK("Wartet"), color: 'yellow' },
        { name: trK("Idee"), color: 'purple' },
      ],
      fields: [{ name: trK("Freigabe"), pinned: true, type: 'approval', showOnCard: true, config: { approval: { ...DEFAULT_APPROVAL, notCreator: false, notAssignee: true } } }],
      cardTemplates: [
        {
          name: trK("Aufgabe"),
          title: trK("Neue Aufgabe"),
          description: '<p><strong>Ziel:</strong> </p><p><strong>Fertig, wenn:</strong> </p>',
          checklist: [trK("Ziel klären"), trK("Umsetzen"), trK("Prüfen lassen")],
          assignCreator: true,
        },
        {
          name: trK("Meilenstein"),
          title: (trK("Meilenstein:") + " "),
          labelIds: ['label:1'],
          description: '<p><strong>Erreicht, wenn:</strong> </p><p><strong>Datum:</strong> steht als Frist auf der Karte.</p><p>Aufgaben, die vorher fertig sein müssen, unter „Abhängigkeiten“ verknüpfen.</p>',
        },
        {
          name: trK("Risiko"),
          title: (trK("Risiko:") + " "),
          labelIds: ['label:2'],
          description: '<p><strong>Was kann passieren?</strong> </p><p><strong>Auswirkung:</strong> </p><p><strong>Gegenmaßnahme:</strong> </p><p><strong>Spätestens prüfen bis:</strong> Frist der Karte.</p>',
        },
        {
          name: trK("Zulieferung"),
          title: (trK("Zulieferung:") + " "),
          labelIds: ['label:3'],
          description: '<p><strong>Wer liefert was?</strong> </p><p>Karten, die darauf warten, verknüpfst du unter „Abhängigkeiten“ mit dieser Karte.</p>',
        },
      ],
      automations: [
        meOn(2),
        { name: trK("Checkliste fertig → prüfbereit"), trigger: { type: 'checklistDone' }, actions: [{ type: 'move', columnId: 'col:3', placement: 'bottom' }] },
        { name: trK("Freigegeben → Erledigt"), trigger: { type: 'fieldChanged', fieldId: 'field:0', to: { op: 'approved' } }, actions: [{ type: 'move', columnId: 'col:4', placement: 'top' }, { type: 'complete' }] },
        { name: trK("Abgelehnt → zurück in Arbeit"), trigger: { type: 'fieldChanged', fieldId: 'field:0', to: { op: 'rejected' } }, actions: [{ type: 'move', columnId: 'col:2', placement: 'top' }] },
        { name: trK("Erledigt-Spalte hakt ab"), trigger: { type: 'moved', columnId: 'col:4' }, actions: [{ type: 'complete' }] },
      ],
      cards: [
        c(0, trK("Mitgliederumfrage digital"), [4]),
        c(0, trK("Neues Logo prüfen"), [4]),
        c(1, trK("Förderantrag Stiftung"), [0], { dueInDays: 14, checklist: [trK("Ziel klären"), trK("Umsetzen"), trK("Prüfen lassen")] }),
        c(1, trK("Raumplanung Herbst"), [3]),
        c(2, trK("Jahresbericht schreiben"), [0], { checklist: [trK("Gliederung"), trK("Texte"), trK("Fotos"), 'Layout'] }),
        c(1, trK("Meilenstein: Jahresbericht gedruckt"), [1], { dueInDays: 30, after: [4] }),
        c(1, trK("Risiko: Druckerei ausgebucht"), [2], { dueInDays: 10 }),
        c(3, trK("Datenschutzhinweise aktualisiert"), []),
        c(4, trK("Kick-off durchgeführt"), []),
      ],
    },
  },
  {
    id: 'builtin:okr',
    name: trK("Ziele & Quartalsplanung"),
    category: 'projekte',
    summary: trK("Quartalsziele, Wochenplanung und messbare Ergebnisse (OKR)"),
    description:
      trK("Verbindet große Ziele mit der Arbeit dieser Woche. Ziele stehen als eigene Spalte, Vorhaben wandern über „Diese Woche“ nach „Erreicht“. Ein Feld für den Fortschritt in Prozent zeigt, wie weit ihr seid."),
    tags: [trK("Quartal"), trK("Fortschritt in %"), trK("Wochenfokus")],
    color: '#0c8599',
    data: {
      columns: cols(trK("Ziele"), trK("Vorhaben"), { title: trK("Diese Woche"), wipLimit: 6 }, trK("In Arbeit"), trK("Erreicht")),
      labels: [
        { name: trK("Ziel"), color: 'purple' },
        { name: 'Q1', color: 'sky' },
        { name: 'Q2', color: 'lime' },
        { name: trK("Gefährdet"), color: 'red' },
      ],
      fields: [{ name: trK("Fortschritt (%)"), type: 'number', showOnCard: true }],
      automations: [done(4)],
      cards: [
        c(0, trK("Ziel: 200 neue Teilnehmende gewinnen"), [0, 1]),
        c(0, trK("Ziel: Abläufe digital und papierlos"), [0, 1]),
        c(1, trK("Anmeldung online statt per Fax"), [1]),
        c(1, trK("Kooperationsschulen ansprechen"), [1]),
        c(2, trK("Infoabend vorbereiten"), [1], { dueInDays: 6 }),
        c(3, trK("Formulare digitalisieren"), [1, 3], { checklist: [trK("Anmeldung"), trK("Einverständnis"), trK("Abrechnung")] }),
        c(4, trK("Neue Website online"), [1]),
      ],
    },
  },
  {
    id: 'builtin:meeting',
    name: trK("Besprechungen & Beschlüsse"),
    category: 'projekte',
    summary: trK("Themen sammeln, besprechen, beschließen und umsetzen"),
    description:
      trK("Damit aus Besprechungen Ergebnisse werden: Alle sammeln Themen vorab, in der Sitzung wandern sie nach „Beschlossen“, und jede Umsetzung bekommt eine zuständige Person mit Frist. Eine Kartenvorlage hält Beschluss und Begründung fest."),
    tags: [trK("Tagesordnung"), trK("Beschlüsse"), trK("Kartenvorlage")],
    color: '#1971c2',
    data: {
      columns: cols(trK("Themen"), trK("Nächste Sitzung"), trK("Beschlossen"), { title: trK("Umsetzung"), entryRule: trK("Zuständig und Frist stehen fest") }, trK("Erledigt")),
      labels: [
        { name: 'Info', color: 'blue' },
        { name: trK("Entscheidung"), color: 'orange' },
        { name: trK("Vertraulich"), color: 'red' },
      ],
      cardTemplates: [
        {
          name: trK("Beschluss"),
          title: (trK("Beschluss:") + " "),
          description: '<p><strong>Beschluss:</strong> </p><p><strong>Begründung:</strong> </p><p><strong>Abstimmung:</strong> </p>',
        },
      ],
      automations: [done(4), { name: trK("Umsetzung: Frist 14 Tage"), trigger: { type: 'moved', columnId: 'col:3' }, actions: [{ type: 'setDue', days: 14 }] }],
      cards: [
        c(0, trK("Neue Öffnungszeiten"), [1]),
        c(0, 'Budget 2027', [1, 2]),
        c(1, trK("Bericht aus der Arbeitsgruppe"), [0]),
        c(1, trK("Termin Sommerfest"), [1]),
        c(2, trK("Beschluss: Fahrradständer anschaffen"), [1]),
        c(3, trK("Angebote für Fahrradständer einholen"), [], { dueInDays: 10 }),
        c(4, trK("Protokoll Oktober verschickt"), [0]),
      ],
    },
  },
  {
    id: 'builtin:website',
    name: trK("Website-Projekt"),
    category: 'projekte',
    summary: trK("Konzept, Gestaltung, Umsetzung, Test und Livegang"),
    description:
      trK("Für den Relaunch oder eine neue Website: Seiten und Aufgaben laufen vom Konzept bis „Live“. Vor dem Livegang sorgt eine Testspalte mit Regel für Qualität, eine Kartenvorlage bringt die Checkliste je Seite mit."),
    tags: [trK("Seiten-Checkliste"), trK("Test vor Livegang")],
    color: '#e8590c',
    data: {
      columns: cols(trK("Konzept"), trK("Gestaltung"), { title: trK("Umsetzung"), wipLimit: 4 }, { title: 'Test', exitRule: trK("Mobil, Desktop und Barrierefreiheit geprüft") }, trK("Live")),
      labels: [
        { name: 'Design', color: 'purple' },
        { name: trK("Inhalt"), color: 'blue' },
        { name: trK("Technik"), color: 'green' },
        { name: 'SEO', color: 'yellow' },
      ],
      cardTemplates: [{ name: trK("Seite"), title: (trK("Seite:") + " "), checklist: [trK("Text"), trK("Bilder mit Alternativtext"), trK("Mobil geprüft"), trK("Links geprüft")] }],
      automations: [done(4)],
      cards: [
        c(0, trK("Sitemap abstimmen"), [1]),
        c(0, trK("Zielgruppen und Ziele"), [1]),
        c(1, trK("Startseite gestalten"), [0], { checklist: ['Moodboard', trK("Entwurf mobil"), trK("Entwurf Desktop")] }),
        c(1, trK("Farbwelt und Schrift"), [0]),
        c(2, trK("Seite: Über uns"), [1, 2], { checklist: [trK("Text"), trK("Bilder mit Alternativtext"), trK("Mobil geprüft"), trK("Links geprüft")] }),
        c(2, trK("Kontaktformular"), [2]),
        c(3, trK("Ladezeit messen"), [2, 3]),
        c(4, trK("Domain umgestellt"), [2]),
      ],
    },
  },

  /* ---------- Veranstaltungen ---------- */
  {
    id: 'builtin:event',
    version: 3,
    name: trK("Veranstaltung planen"),
    category: 'veranstaltungen',
    summary: trK("Workshops, Kurse und Events mit Termin, Ort, Budget und Orga-Checkliste"),
    description:
      trK("Von der Idee bis zur Nachbereitung: Jede Veranstaltung ist eine Karte mit Veranstaltungstag, Ort, Teilnehmendenzahl und Budget. Die Kartenvorlage bringt die bewährte Orga-Checkliste mit; nach der Durchführung erinnert KaBa an Bericht und Abrechnung."),
    tags: [trK("Termin & Ort"), 'Budget', trK("Orga-Checkliste"), trK("Nachbereitung")],
    color: '#2f9e44',
    data: {
      views: [view(trK("Meine Aufgaben"), { filter: { assignees: ['me'], completed: 'hide' }, sort: 'due' }), view(trK("Kalender (Frist)"), { view: 'calendar' }), view(trK("Dringend"), { filter: { labels: labelsOf(3) } })],
      overview: { widgets: [wg('deadlines', 12), wg('agenda', 6, { days: 30, rows: 10 }), wg('ready', 6, ROWS), wg('blocked', 6, ROWS)] },
      columns: cols(
        trK("Ideen"),
        { title: trK("In Planung"), entryRule: trK("Datum und Zielgruppe stehen") },
        trK("Orga läuft"),
        trK("Durchgeführt"),
        { title: trK("Nachbereitet"), entryRule: trK("Bericht und Abrechnung erledigt") },
      ),
      labels: [
        { name: trK("Schule"), color: 'blue' },
        { name: trK("Öffentlich"), color: 'green' },
        { name: trK("Förderung"), color: 'purple' },
        { name: trK("Dringend"), color: 'red' },
      ],
      fields: [
        { name: trK("Veranstaltungstag"), type: 'date', showOnCard: true },
        { name: trK("Ort"), type: 'text', showOnCard: true },
        { name: trK("Teilnehmende"), type: 'number' },
        { name: 'Budget', type: 'currency' },
      ],
      cardTemplates: [
        {
          name: trK("Veranstaltung"),
          title: trK("Neue Veranstaltung"),
          checklist: [
            trK("Termin und Raum festlegen"),
            trK("Referent*innen anfragen"),
            trK("Material und Technik klären"),
            trK("Einladung / Ankündigung verschicken"),
            trK("Anmeldungen prüfen"),
            trK("Teilnehmerliste und Fotos"),
            trK("Nachbericht und Abrechnung"),
          ],
          dueInDays: 28,
          assignCreator: true,
        },
      ],
      automations: [
        {
          name: trK("Durchgeführt → Nachbereitung"),
          trigger: { type: 'moved', columnId: 'col:3' },
          actions: [
            { type: 'setDue', days: 14 },
            { type: 'addChecklist', items: [trK("Nachbericht schreiben"), trK("Abrechnung einreichen")] },
          ],
        },
        { name: trK("Nachbereitet hakt ab"), trigger: { type: 'moved', columnId: 'col:4' }, actions: [{ type: 'complete' }] },
      ],
      cards: [
        c(0, trK("Robotik-Workshop für Grundschulen"), [0]),
        c(0, trK("Tag der offenen Tür"), [1]),
        c(1, trK("Lehrkräftefortbildung Informatik"), [0, 2], { dueInDays: 21 }),
        c(2, trK("Ferienkurs Elektronik"), [1], {
          checklist: [trK("Termin und Raum festlegen"), trK("Referent*innen anfragen"), trK("Material und Technik klären"), trK("Einladung / Ankündigung verschicken")],
        }),
        c(2, trK("Infoabend Eltern"), [1, 3], { dueInDays: 4 }),
        c(3, trK("Mathe-Olympiade Regionalrunde"), [0]),
        c(4, trK("Sommerakademie 2026"), [2]),
      ],
    },
  },
  {
    id: 'builtin:conference',
    version: 2,
    name: trK("Tagung / Fachkonferenz"),
    category: 'veranstaltungen',
    summary: trK("Programm, Referierende, Räume und Teilnehmende im Griff"),
    description:
      trK("Für Tagungen mit mehreren Programmpunkten: Jeder Vortrag oder Workshop läuft von der Anfrage bis zur Zusage, Organisationsaufgaben haben eigene Labels. Felder für Raum, Zeitfenster und Referent*in machen das Programm auf den Karten sichtbar. Vorschläge fürs Programm kommen auf Wunsch über das mitgelieferte Formular „Beitrag einreichen“ (Entwurf) – mit Kurzbeschreibung und Technikbedarf."),
    tags: [trK("Programm"), trK("Referierende"), trK("Räume & Zeiten"), trK("Formularentwurf")],
    color: '#4263eb',
    data: {
      columns: cols(trK("Ideen fürs Programm"), trK("Angefragt"), { title: trK("Zugesagt"), entryRule: trK("Titel, Kurzbeschreibung und Technikbedarf liegen vor") }, 'Organisation', trK("Fertig")),
      labels: [
        { name: trK("Vortrag"), color: 'blue' },
        { name: 'Workshop', color: 'green' },
        { name: 'Orga', color: 'gray' },
        { name: 'Catering', color: 'orange' },
      ],
      fields: [
        { name: trK("Raum"), type: 'text', showOnCard: true },
        { name: trK("Zeitfenster"), type: 'text', showOnCard: true },
        { name: trK("Referent*in"), type: 'text' },
      ],
      automations: [done(4), { name: trK("Angefragt: Nachfassen in 7 Tagen"), trigger: { type: 'moved', columnId: 'col:1' }, actions: [{ type: 'setDue', days: 7 }] }],
      forms: [{ template: 'beitrag', column: 0, title: trK("Beitrag einreichen") }],
      cards: [
        c(0, trK("Keynote: KI im Unterricht"), [0]),
        c(1, trK("Workshop: Experimente mit Alltagsmaterial"), [1], { dueInDays: 7 }),
        c(1, trK("Podium: Fachkräfte von morgen"), [0]),
        c(2, trK("Vortrag: MINT-Förderung im ländlichen Raum"), [0]),
        c(3, trK("Namensschilder drucken"), [2], { dueInDays: 12 }),
        c(3, trK("Mittagessen bestellen"), [3], { checklist: [trK("Anzahl"), trK("Vegetarisch / vegan"), trK("Allergien")] }),
        c(4, trK("Räume gebucht"), [2]),
      ],
    },
  },
  {
    id: 'builtin:camp',
    name: trK("Ferienprogramm / Camp"),
    category: 'veranstaltungen',
    summary: trK("Angebote, Betreuung, Plätze und Elterninfos für Ferienwochen"),
    description:
      trK("Plant Ferienangebote für Kinder und Jugendliche: Jedes Angebot hat Plätze, Altersgruppe und Betreuung. Die Kartenvorlage denkt an Einverständniserklärungen, Notfallnummern und Elterninfo – ideal für Vereine, Schulen und Jugendarbeit."),
    tags: [trK("Plätze"), trK("Altersgruppe"), trK("Elterninfo")],
    color: '#f08c00',
    data: {
      columns: cols(trK("Ideen"), trK("Ausgeschrieben"), trK("Ausgebucht"), trK("Läuft"), trK("Abgeschlossen")),
      labels: [
        { name: trK("6–9 Jahre"), color: 'yellow' },
        { name: trK("10–13 Jahre"), color: 'orange' },
        { name: trK("Ab 14"), color: 'red' },
        { name: trK("Draußen"), color: 'lime' },
      ],
      fields: [
        { name: trK("Plätze"), type: 'number', showOnCard: true },
        { name: trK("Betreuung"), type: 'person' },
        { name: trK("Zeitraum"), type: 'text', showOnCard: true },
      ],
      cardTemplates: [
        {
          name: trK("Angebot"),
          title: trK("Neues Angebot"),
          checklist: [trK("Ausschreibung"), trK("Betreuung geklärt"), trK("Einverständniserklärungen"), trK("Notfallnummern"), trK("Elterninfo verschickt"), 'Material'],
        },
      ],
      automations: [done(4)],
      cards: [
        c(0, 'Bachforscher-Tag', [0, 3]),
        c(1, trK("Programmieren mit Calliope"), [1], { checklist: [trK("Ausschreibung"), trK("Betreuung geklärt"), trK("Einverständniserklärungen")] }),
        c(1, trK("Kletterwald"), [2, 3]),
        c(2, trK("Erfinderwerkstatt"), [1]),
        c(3, trK("Zeltlager am See"), [1, 3]),
        c(4, trK("Osterferien: Raketenbau"), [1]),
      ],
    },
  },
  {
    id: 'builtin:fair',
    name: trK("Messeauftritt"),
    category: 'veranstaltungen',
    summary: trK("Stand, Material, Personal und Nachbereitung einer Messe"),
    description:
      trK("Damit am Messetag alles da ist: Aufgaben laufen vom Plan über Bestellung bis zum Aufbau, ein Feld hält Kosten fest. Nach der Messe kümmert sich eine eigene Spalte um Kontakte und Auswertung."),
    tags: [trK("Kosten"), trK("Bestellungen"), trK("Kontakte nachfassen")],
    color: '#0b7285',
    data: {
      columns: cols(trK("Planen"), trK("Bestellt / angefragt"), trK("Bereit"), trK("Messetag"), trK("Nachbereitung")),
      labels: [
        { name: trK("Stand"), color: 'blue' },
        { name: 'Material', color: 'purple' },
        { name: trK("Personal"), color: 'green' },
        { name: trK("Kontakte"), color: 'orange' },
      ],
      fields: [{ name: trK("Kosten"), type: 'currency', showOnCard: true }],
      automations: [{ name: trK("Nachbereitung: Frist 7 Tage"), trigger: { type: 'moved', columnId: 'col:4' }, actions: [{ type: 'setDue', days: 7 }] }],
      cards: [
        c(0, trK("Standplan und Strom"), [0]),
        c(0, trK("Dienstplan Standpersonal"), [2]),
        c(1, 'Roll-up drucken', [1], { dueInDays: 10 }),
        c(1, 'Give-aways bestellen', [1]),
        c(2, trK("Präsentationsrechner"), [0]),
        c(4, trK("Kontakte ins CRM übertragen"), [3], { dueInDays: 7 }),
      ],
    },
  },
  {
    id: 'builtin:party',
    name: trK("Fest / Feier planen"),
    category: 'veranstaltungen',
    summary: trK("Sommerfest, Jubiläum oder Weihnachtsfeier ohne Stress"),
    description:
      trK("Ein leichtes Board für Feste: Essen, Programm, Helfende und Einkäufe stehen als Labels bereit, eine Spalte „Am Tag“ sammelt alles, was erst kurz vorher passiert. Nach dem Fest bleibt Platz für Dank und Fotos."),
    tags: [trK("Helfende"), trK("Einkauf"), trK("Am Tag")],
    color: '#d6336c',
    data: {
      columns: cols(trK("Ideen"), trK("Zu erledigen"), trK("Am Tag"), trK("Erledigt")),
      labels: [
        { name: trK("Essen & Trinken"), color: 'orange' },
        { name: trK("Programm"), color: 'purple' },
        { name: trK("Helfende"), color: 'green' },
        { name: trK("Einkauf"), color: 'yellow' },
      ],
      automations: [done(3)],
      cards: [
        c(0, trK("Hüpfburg oder Spielstraße?"), [1]),
        c(1, trK("Grill und Kühlung organisieren"), [0]),
        c(1, trK("Helferliste rumschicken"), [2], { dueInDays: 7 }),
        c(1, trK("Einkaufsliste"), [3], { checklist: [trK("Getränke"), trK("Grillgut"), trK("Salate"), trK("Becher und Servietten")] }),
        c(2, trK("Musikanlage aufbauen"), [1]),
        c(2, trK("Kasse und Wechselgeld"), [0]),
        c(3, trK("Einladung verschickt"), [1]),
      ],
    },
  },

  /* ---------- Bildung & Schule ---------- */
  {
    id: 'builtin:lesson',
    name: trK("Unterrichtsplanung"),
    category: 'bildung',
    summary: trK("Stunden und Einheiten vorbereiten, durchführen und reflektieren"),
    description:
      trK("Für Lehrkräfte und Kursleitungen: Jede Einheit wandert von der Idee über die Vorbereitung bis zur Reflexion. Felder für Klasse und Datum stehen auf der Karte; die Kartenvorlage strukturiert Ziel, Ablauf und Material."),
    tags: [trK("Klasse & Datum"), trK("Reflexion"), trK("Kartenvorlage")],
    color: '#1098ad',
    data: {
      columns: cols(trK("Ideen"), trK("Vorbereiten"), trK("Bereit"), trK("Durchgeführt"), trK("Reflektiert")),
      labels: [
        { name: trK("Mathe"), color: 'blue' },
        { name: trK("Physik"), color: 'purple' },
        { name: trK("Informatik"), color: 'green' },
        { name: trK("Projekt"), color: 'orange' },
      ],
      fields: [
        { name: trK("Klasse"), type: 'text', showOnCard: true },
        { name: trK("Datum"), type: 'date', showOnCard: true },
      ],
      cardTemplates: [
        {
          name: trK("Einheit"),
          title: (trK("Einheit:") + " "),
          description: '<p><strong>Lernziel:</strong> </p><p><strong>Ablauf:</strong> </p><p><strong>Material:</strong> </p>',
          checklist: [trK("Material vorbereiten"), trK("Arbeitsblatt"), trK("Differenzierung")],
        },
      ],
      automations: [done(4)],
      cards: [
        c(0, trK("Escape-Room Bruchrechnung"), [0]),
        c(1, trK("Einheit: Stromkreise bauen"), [1], { checklist: [trK("Material vorbereiten"), trK("Arbeitsblatt"), trK("Differenzierung")] }),
        c(1, trK("Einheit: Algorithmen im Alltag"), [2]),
        c(2, trK("Lineare Funktionen – Stationenlernen"), [0]),
        c(3, trK("Projekttag Wetterstation"), [3]),
        c(4, trK("Einheit: Hebelgesetz"), [1]),
      ],
    },
  },
  {
    id: 'builtin:competition',
    version: 2,
    name: trK("Wettbewerb betreuen"),
    category: 'bildung',
    summary: trK("Teams, Anmeldungen, Arbeitsphase, Abgabe und Jury"),
    description:
      trK("Für Schülerwettbewerbe und Challenges: Jedes Team ist eine Karte, die von der Anmeldung über Arbeitsphase und Abgabe bis zur Bewertung läuft. Felder für Schule, Altersklasse und Punkte machen den Stand sichtbar; vor der Abgabe erinnert KaBa an die Frist. Teams melden sich auf Wunsch über das mitgelieferte Formular „Team anmelden“ an (Entwurf, ohne Schülernamen)."),
    tags: ['Teams', trK("Altersklassen"), trK("Punkte"), trK("Jury"), trK("Formularentwurf")],
    color: '#ae3ec9',
    data: {
      columns: cols(trK("Angemeldet"), trK("Arbeitsphase"), { title: trK("Abgegeben"), entryRule: trK("Projektbeschreibung und Video liegen vor") }, trK("In Bewertung"), trK("Bewertet")),
      labels: [
        { name: trK("Unterstufe"), color: 'yellow' },
        { name: trK("Mittelstufe"), color: 'orange' },
        { name: trK("Oberstufe"), color: 'red' },
        { name: trK("Nachfrage"), color: 'sky' },
      ],
      fields: [
        { name: trK("Schule"), type: 'text', showOnCard: true },
        { name: trK("Punkte"), type: 'number', showOnCard: true },
        { name: trK("Betreuende Lehrkraft"), type: 'text' },
      ],
      automations: [{ name: trK("Arbeitsphase: Abgabe in 30 Tagen"), trigger: { type: 'moved', columnId: 'col:1' }, actions: [{ type: 'setDue', days: 30 }] }, done(4)],
      forms: [{ template: 'wettbewerb', column: 0, title: trK("Team anmelden") }],
      cards: [
        c(0, trK("Team „Solarflitzer“"), [1]),
        c(0, trK("Team „Bienenretter“"), [0, 3]),
        c(1, trK("Team „Smart Garden“"), [2], { dueInDays: 30 }),
        c(1, trK("Team „Plastikfrei“"), [1]),
        c(2, trK("Team „Wasserfilter 2.0“"), [2]),
        c(3, trK("Team „Leuchtende Pflanzen“"), [1]),
        c(4, trK("Team „RoboSort“"), [2]),
      ],
    },
  },
  {
    id: 'builtin:projectweek',
    name: trK("Projektwoche / AG"),
    category: 'bildung',
    summary: trK("Angebote, Leitungen, Räume und Ergebnisse einer Projektwoche"),
    description:
      trK("Koordiniert Projektwochen und Arbeitsgemeinschaften: Angebote werden gesammelt, bekommen Leitung, Raum und Plätze und stellen am Ende ihre Ergebnisse vor. Eine Spalte für die Präsentation sorgt für einen sichtbaren Abschluss."),
    tags: [trK("Leitung & Raum"), trK("Plätze"), trK("Präsentation")],
    color: '#2b8a3e',
    data: {
      columns: cols(trK("Vorschläge"), trK("Bestätigt"), trK("Läuft"), trK("Präsentation"), trK("Fertig")),
      labels: [
        { name: trK("Naturwissenschaft"), color: 'green' },
        { name: trK("Technik"), color: 'blue' },
        { name: trK("Kunst"), color: 'pink' },
        { name: 'Sport', color: 'orange' },
      ],
      fields: [
        { name: trK("Leitung"), type: 'text', showOnCard: true },
        { name: trK("Raum"), type: 'text', showOnCard: true },
        { name: trK("Plätze"), type: 'number' },
      ],
      automations: [done(4)],
      cards: [
        c(0, trK("Insektenhotel bauen"), [0]),
        c(0, trK("Trickfilm-Werkstatt"), [2]),
        c(1, trK("Roboter programmieren"), [1]),
        c(1, trK("Schulgarten"), [0]),
        c(2, trK("Zirkus-AG"), [3]),
        c(3, trK("Schülerzeitung"), [2]),
      ],
    },
  },
  {
    id: 'builtin:course',
    name: trK("Kurs entwickeln"),
    category: 'bildung',
    summary: trK("Module eines Kurses oder Lernangebots planen und erstellen"),
    description:
      trK("Für Online-Kurse, Fortbildungen oder Lernpfade: Module laufen vom Entwurf über Erstellung und Review bis zur Veröffentlichung. Die Kartenvorlage hält Lernziel, Dauer und Material fest, ein Review-Schritt sichert die Qualität."),
    tags: [trK("Module"), 'Review', trK("Lernziele")],
    color: '#5c7cfa',
    data: {
      columns: cols(trK("Entwurf"), trK("In Erstellung"), { title: 'Review', exitRule: trK("Fachlich und didaktisch geprüft") }, trK("Bereit"), trK("Veröffentlicht")),
      labels: [
        { name: 'Video', color: 'red' },
        { name: trK("Text"), color: 'blue' },
        { name: trK("Übung"), color: 'green' },
        { name: 'Quiz', color: 'purple' },
      ],
      fields: [{ name: trK("Dauer (Min.)"), type: 'number', showOnCard: true }],
      cardTemplates: [{ name: trK("Modul"), title: (trK("Modul:") + " "), description: '<p><strong>Lernziel:</strong> </p><p><strong>Inhalte:</strong> </p>', checklist: [trK("Skript"), 'Material', trK("Übung"), 'Review'] }],
      automations: [done(4)],
      cards: [
        c(0, trK("Modul: Einführung"), [1]),
        c(1, trK("Modul: Erste Schritte"), [0, 2], { checklist: [trK("Skript"), 'Material', trK("Übung"), 'Review'] }),
        c(1, trK("Modul: Praxisbeispiele"), [0]),
        c(2, trK("Abschlussquiz"), [3]),
        c(4, trK("Kursbeschreibung"), [1]),
      ],
    },
  },
  {
    id: 'builtin:thesis',
    name: trK("Abschlussarbeit"),
    category: 'bildung',
    summary: trK("Kapitel, Recherche und Abgabe einer Bachelor- oder Masterarbeit"),
    description:
      trK("Teilt eine große Arbeit in überschaubare Schritte: Recherche, Kapitel schreiben, Korrektur, fertig. Die Kapitel stehen als Beispielkarten bereit; Labels zeigen, was noch Quellen oder Rückmeldung braucht."),
    tags: [trK("Kapitel"), trK("Korrektur"), trK("Persönlich")],
    color: '#495057',
    cardsDefault: true,
    data: {
      columns: cols(trK("Recherche"), trK("Schreiben"), trK("Korrektur"), trK("Fertig")),
      labels: [
        { name: trK("Quellen fehlen"), color: 'yellow' },
        { name: trK("Rückmeldung Betreuung"), color: 'sky' },
        { name: trK("Grafik"), color: 'purple' },
      ],
      automations: [done(3)],
      cards: [
        c(0, trK("Forschungsfrage schärfen"), [1]),
        c(0, trK("Literaturliste"), [0]),
        c(1, trK("Kapitel 1: Einleitung"), []),
        c(1, trK("Kapitel 2: Grundlagen"), [0]),
        c(1, trK("Kapitel 3: Methode"), [2]),
        c(1, trK("Kapitel 4: Ergebnisse"), [2]),
        c(1, trK("Kapitel 5: Diskussion und Fazit"), []),
        c(2, 'Abstract', [1]),
      ],
    },
  },

  /* ---------- Marketing & Kommunikation ---------- */
  {
    id: 'builtin:editorial',
    version: 4,
    name: trK("Redaktionsplan"),
    category: 'marketing',
    summary: trK("Beiträge von der Idee bis zur Veröffentlichung – Frist = Erscheinungstag"),
    description:
      trK("Für Website, Social Media, Newsletter und Presse: Beiträge laufen von der Idee über Entwurf und Freigabe bis zur Veröffentlichung. Die Frist einer Karte ist der Tag der Veröffentlichung – so steht jeder Beitrag im Kalender. Das Feld „Entwurf fertig bis“ ist die interne Abgabe. KaBa veröffentlicht nichts selbst: „Veröffentlicht“ hält fest, dass ihr es getan habt. Mitglieder und Kolleg*innen schlagen Themen auf Wunsch über das mitgelieferte Formular „Thema vorschlagen“ vor (Entwurf)."),
    tags: [trK("Kanäle"), trK("Freigabe"), 'Kalender = Erscheinungstag', trK("Formularentwurf")],
    color: '#c2255c',
    data: {
      views: [
        view(trK("Redaktionskalender"), { view: 'calendar' }),
        view(trK("Nach Kanal"), { lanes: 'label' }),
        view(trK("Meine Beiträge"), { filter: { assignees: ['me'], completed: 'hide' }, sort: 'due' }),
      ],
      columns: cols(trK("Ideen"), trK("Entwurf"), { title: trK("Freigabe"), exitRule: trK("Freigegeben durch Verantwortliche") }, trK("Geplant"), trK("Veröffentlicht")),
      labels: [
        { name: 'Website', color: 'blue' },
        { name: 'Instagram', color: 'purple' },
        { name: 'Newsletter', color: 'yellow' },
        { name: trK("Presse"), color: 'orange' },
      ],
      fields: [{ name: trK("Entwurf fertig bis"), type: 'date', showOnCard: true }],
      cardTemplates: [
        {
          name: trK("Beitrag"),
          title: trK("Neuer Beitrag"),
          description: '<p><strong>Frist</strong> = Tag der Veröffentlichung. <strong>Entwurf fertig bis</strong> = interne Abgabe für Text und Bild.</p><p><strong>Kernaussage:</strong> </p>',
          checklist: [trK("Text"), trK("Bild / Grafik"), trK("Freigabe"), trK("Planen")],
          assignCreator: true,
        },
      ],
      automations: [
        { name: trK("Veröffentlicht hakt ab"), trigger: { type: 'moved', columnId: 'col:4' }, actions: [{ type: 'complete' }] },
        {
          name: trK("Zur Freigabe: Verantwortliche informieren"),
          trigger: { type: 'moved', columnId: 'col:2' },
          actions: [{ type: 'notify', text: trK("Ein Beitrag wartet auf Freigabe."), recipients: { owner: true, assignees: true, users: [], groups: [] } }],
        },
      ],
      forms: [{ template: 'themenvorschlag', column: 0, title: trK("Thema vorschlagen") }],
      cards: [
        c(0, trK("Blick hinter die Kulissen"), [1]),
        c(0, trK("Interview mit einer Ehrenamtlichen"), [0, 2]),
        c(1, trK("Rückblick Sommerakademie"), [0], { dueInDays: 10, checklist: [trK("Text"), trK("Bild / Grafik"), trK("Freigabe"), trK("Planen")] }),
        c(2, trK("Pressemitteilung Jubiläum"), [3], { dueInDays: 5 }),
        c(3, trK("Gewinnspiel Herbst"), [1], { dueInDays: 3 }),
        c(4, 'Newsletter September', [2]),
      ],
    },
  },
  {
    id: 'builtin:campaign',
    name: trK("Kampagne"),
    category: 'marketing',
    summary: trK("Botschaften, Maßnahmen und Kanäle einer Kampagne steuern"),
    description:
      trK("Bündelt alle Maßnahmen einer Kampagne: von Strategie und Gestaltung über Produktion bis zum Ausspielen und Auswerten. Felder für Kanal und Budget halten den Überblick, eine Auswertungsspalte sichert das Lernen für das nächste Mal."),
    tags: ['Budget', trK("Kanäle"), trK("Auswertung")],
    color: '#f76707',
    data: {
      columns: cols(trK("Strategie"), trK("Gestaltung"), trK("Produktion"), trK("Läuft"), trK("Ausgewertet")),
      labels: [
        { name: 'Online', color: 'blue' },
        { name: trK("Print"), color: 'gray' },
        { name: 'Social', color: 'purple' },
        { name: 'Event', color: 'green' },
      ],
      fields: [{ name: 'Budget', type: 'currency', showOnCard: true }],
      automations: [{ name: trK("Läuft: Auswertung in 30 Tagen"), trigger: { type: 'moved', columnId: 'col:3' }, actions: [{ type: 'setDue', days: 30 }] }, done(4)],
      cards: [
        c(0, trK("Zielgruppe und Kernbotschaft"), []),
        c(1, trK("Plakatmotiv"), [1]),
        c(1, trK("Social-Media-Kacheln"), [2]),
        c(2, trK("Anzeige Lokalzeitung"), [1]),
        c(3, trK("Instagram-Reihe „Wir sind dabei“"), [2]),
        c(4, trK("Infostand Wochenmarkt"), [3]),
      ],
    },
  },
  {
    id: 'builtin:gotomarket',
    version: 2,
    name: trK("Produktstart / Go-to-Market"),
    category: 'marketing',
    summary: trK("Vom Ziel bis zur Erfolgskontrolle – alle Termine ab dem Launchdatum"),
    description:
      trK("Für einen Produkt- oder Angebotsstart: Beim Einrichten nennst du das Launchdatum, alle Beispielkarten bekommen ihre Frist relativ dazu. Abhängigkeiten verbinden Botschaft, Gestaltung, Landingpage, Kommunikation und Erfolgskontrolle – du siehst sofort, was den Start aufhält. KaBa versendet und veröffentlicht nichts selbst."),
    tags: [trK("Launchdatum"), trK("Abhängigkeiten"), trK("Erfolgskriterium"), trK("Launch-Checkliste")],
    color: '#e8590c',
    cardsDefault: true,
    data: {
      views: [view(trK("Zeitplan bis zum Launch"), { view: 'timeline' }), view(trK("Kalender"), { view: 'calendar' }), view(trK("Was hält den Start auf?"), { view: 'list', filter: { completed: 'hide' }, sort: 'due' })],
      overview: { widgets: [wg('deadlines', 12), wg('ready', 6, ROWS, trK("Startbereit")), wg('blocked', 6, ROWS), wg('agenda', 12, { days: 30, rows: 10 }, trK("Nächste 30 Tage"))] },
      setup: { label: trK("Launchdatum"), help: trK("Alle Termine des Plans rechnen ab diesem Tag (z. B. Landingpage zwei Wochen vorher).") },
      columns: cols(trK("Strategie"), trK("Vorbereitung"), trK("Gestaltung"), { title: 'Launch', exitRule: trK("Launch-Checkliste vollständig") }, trK("Erfolgskontrolle"), trK("Erledigt")),
      labels: [
        { name: 'Online', color: 'blue' },
        { name: trK("Presse"), color: 'orange' },
        { name: 'Social', color: 'purple' },
        { name: trK("Vertrieb"), color: 'green' },
      ],
      fields: [
        { name: trK("Zielgruppe"), type: 'text', showOnCard: true },
        { name: trK("Botschaft"), type: 'text' },
        { name: trK("Kanal"), type: 'select', options: opts(['web', 'Website', 'blue'], ['social', trK("Social Media"), 'purple'], ['mail', 'Newsletter', 'yellow'], ['presse', trK("Presse"), 'orange'], ['event', trK("Veranstaltung"), 'green']) },
        { name: 'Budget', type: 'currency', showOnCard: true },
        { name: trK("Erfolgskriterium"), type: 'text' },
      ],
      cardTemplates: [
        {
          name: trK("Maßnahme"),
          title: trK("Neue Maßnahme"),
          description: '<p><strong>Zielgruppe und Botschaft:</strong> </p><p><strong>Erfolgskriterium:</strong> Woran merken wir, dass es gewirkt hat?</p>',
          assignCreator: true,
        },
      ],
      automations: [
        done(5),
        {
          name: trK("Erfolgskontrolle: Frist in 30 Tagen"),
          trigger: { type: 'moved', columnId: 'col:4' },
          when: { op: 'all', items: [{ type: 'dates', which: 'due', op: 'missing' }] },
          actions: [{ type: 'setDue', days: 30 }],
        },
      ],
      cards: [
        c(0, trK("Zielgruppe und Kernbotschaft festlegen"), [], { dueFromSetup: -42 }),
        c(0, trK("Budget und Erfolgskriterien"), [], { dueFromSetup: -35 }),
        c(2, trK("Kampagnenmotive gestalten"), [2], { dueFromSetup: -21, after: [0] }),
        c(1, trK("Landingpage"), [0], { dueFromSetup: -14, after: [0, 2] }),
        c(1, trK("Pressemitteilung"), [1], { dueFromSetup: -10, after: [0] }),
        c(1, trK("Newsletter zum Launch"), [0], { dueFromSetup: -7, after: [2, 3] }),
        c(1, trK("Social-Media-Plan"), [2], { dueFromSetup: -7, after: [2] }),
        c(3, 'Launch', [], { dueFromSetup: 0, after: [3, 4, 5, 6], checklist: [trK("Landingpage online"), trK("Pressemitteilung verschickt"), trK("Newsletter verschickt"), trK("Social-Media-Beiträge geplant"), trK("Team informiert")] }),
        c(4, trK("Erfolgskontrolle nach 30 Tagen"), [3], { dueFromSetup: 30, after: [7], checklist: [trK("Zahlen gegen Erfolgskriterien"), trK("Was lief gut?"), trK("Was ändern wir?")] }),
      ],
    },
  },
  {
    id: 'builtin:newsletter',
    version: 3,
    name: trK("Newsletter-Ausgaben"),
    category: 'marketing',
    summary: 'Themen sammeln, Ausgaben planen – Frist = Versandtag, Versandstatus im Feld',
    description:
      trK("Themen werden gesammelt, einer Ausgabe zugeordnet, geschrieben und verschickt. Die Frist einer Ausgabe ist der Versandtag (so steht sie im Kalender), das Feld „Versand“ zeigt den Stand vom Entwurf bis „Verschickt“. KaBa verschickt selbst nichts – die Spalte „Verschickt“ hält fest, dass ihr verschickt habt. Themen für den Themenspeicher kommen auf Wunsch über das mitgelieferte Formular „Thema vorschlagen“ (Entwurf)."),
    tags: [trK("Themenspeicher"), trK("Versand-Checkliste"), 'Frist = Versandtag', trK("Formularentwurf")],
    color: '#fab005',
    data: {
      columns: cols(trK("Themenspeicher"), trK("Nächste Ausgabe"), trK("Geschrieben"), trK("Verschickt")),
      labels: [
        { name: trK("Aufmacher"), color: 'red' },
        { name: trK("Termin"), color: 'blue' },
        { name: trK("Kurz notiert"), color: 'gray' },
        { name: trK("Ausgabe"), color: 'yellow' },
      ],
      fields: [
        {
          name: trK("Versand"),
          type: 'select',
          showOnCard: true,
          options: opts(['entwurf', trK("Entwurf"), 'gray'], ['test', trK("Testversand geprüft"), 'yellow'], ['geplant', trK("Eingeplant"), 'blue'], ['verschickt', trK("Verschickt"), 'green']),
        },
      ],
      cardTemplates: [
        {
          name: trK("Ausgabe"),
          title: 'Newsletter ',
          labelIds: ['label:3'],
          description: '<p><strong>Frist</strong> = Versandtag. Den Stand trägst du im Feld „Versand“ ein.</p>',
          checklist: [trK("Themen festlegen"), trK("Texte"), trK("Bilder"), trK("Testversand"), trK("Versand")],
          custom: { 'field:0': 'entwurf' },
        },
      ],
      automations: [
        {
          name: trK("Verschickt: Versand vermerken und abhaken"),
          trigger: { type: 'moved', columnId: 'col:3' },
          actions: [{ type: 'setField', fieldId: 'field:0', value: 'verschickt' }, { type: 'complete' }],
        },
      ],
      forms: [{ template: 'themenvorschlag', column: 0, title: trK("Thema vorschlagen") }],
      cards: [
        c(0, trK("Neue Kursreihe ab Januar"), [1]),
        c(0, trK("Danke an die Helfenden"), [2]),
        c(1, trK("Aufmacher: Preisverleihung"), [0]),
        c(1, trK("Termine November"), [1]),
        c(2, 'Newsletter November', [3], { dueInDays: 7, custom: { 'field:0': 'test' }, checklist: [trK("Themen festlegen"), trK("Texte"), trK("Bilder"), trK("Testversand"), trK("Versand")] }),
        c(3, trK("Newsletter Oktober"), [3], { custom: { 'field:0': 'verschickt' } }),
      ],
    },
  },
  {
    id: 'builtin:press',
    name: trK("Presse & Medien"),
    category: 'marketing',
    summary: trK("Pressemitteilungen, Anfragen und Berichterstattung im Blick"),
    description:
      trK("Für Pressearbeit: Mitteilungen laufen vom Entwurf über Abstimmung bis zum Versand, Medienanfragen bekommen eine Frist. Eine Spalte „Erschienen“ sammelt die Berichterstattung."),
    tags: [trK("Mitteilungen"), trK("Anfragen mit Frist"), trK("Pressespiegel")],
    color: '#343a40',
    data: {
      columns: cols(trK("Themen"), trK("Entwurf"), { title: trK("Abstimmung"), exitRule: trK("Zitate freigegeben") }, trK("Verschickt"), trK("Erschienen")),
      labels: [
        { name: trK("Mitteilung"), color: 'blue' },
        { name: trK("Anfrage"), color: 'orange' },
        { name: 'Interview', color: 'purple' },
      ],
      fields: [{ name: 'Medium', type: 'text', showOnCard: true }],
      automations: [{ name: trK("Neue Anfrage: Antwort in 2 Tagen"), trigger: { type: 'created', columnId: 'col:0' }, actions: [{ type: 'setDue', days: 2 }] }],
      cards: [
        c(0, trK("Anfrage Lokalradio"), [1], { dueInDays: 2 }),
        c(1, trK("PM: Neue Förderung"), [0]),
        c(2, 'Interview Regionalzeitung', [2]),
        c(3, trK("PM: Preisverleihung"), [0]),
        c(4, trK("Artikel Stadtanzeiger"), [0]),
      ],
    },
  },

  /* ---------- Design & Medien (0.67) ---------- */
  {
    id: 'builtin:graphic',
    version: 2,
    name: trK("Grafik- und Designaufträge"),
    category: 'design',
    summary: trK("Von der Anfrage über Briefing und Prüfung bis zur Kundenfreigabe"),
    description:
      trK("Für Flyer, Plakate, Social-Media-Grafiken und Präsentationen: Aufträge kommen als Anfrage (auf Wunsch über das mitgelieferte Formular), bekommen ein Briefing, werden gestaltet, intern geprüft und von der Auftraggeberin freigegeben. Sind Briefing-Checkliste und eine Datei da, markiert eine Regel die Karte als „Prüfbereit“ – die Freigabe selbst ist immer eine ausdrückliche Entscheidung im Feld „Freigabe“."),
    tags: ['Briefing', trK("Interne Prüfung"), trK("Kundenfreigabe"), trK("Formularentwurf")],
    color: '#d6336c',
    data: {
      views: [
        view(trK("Meine Aufträge"), { filter: { assignees: ['me'], completed: 'hide' }, sort: 'due' }),
        view(trK("Dringend"), { filter: { labels: labelsOf(2), completed: 'hide' }, sort: 'due' }),
        view(trK("Prüfbereit"), { view: 'list', filter: { labels: labelsOf(4), completed: 'hide' } }),
      ],
      overview: { widgets: [wg('deadlines', 12), wg('tasks', 6, { rows: 10, sort: 'due' }, trK("Ohne Zuständige"), { assignees: ['none'] }), wg('blocked', 6, ROWS), wg('flow', 12)] },
      columns: cols(
        trK("Anfrage"),
        { title: 'Briefing', exitRule: trK("Ziel, Format, Inhalte und Termin sind geklärt") },
        { title: trK("Gestaltung"), wipLimit: 4 },
        { title: trK("Interne Prüfung"), exitRule: trK("Eine zweite Person hat geprüft") },
        { title: trK("Kundenfreigabe"), exitRule: trK("Freigabe ausdrücklich im Feld „Freigabe“ erteilt") },
        { title: trK("Fertig"), color: 'green' },
      ),
      labels: [
        { name: trK("Druck"), color: 'orange' },
        { name: 'Digital', color: 'blue' },
        { name: trK("Dringend"), color: 'red' },
        { name: trK("Korrektur"), color: 'yellow' },
        { name: trK("Prüfbereit"), color: 'green' },
      ],
      fields: [
        { name: trK("Format / Abmessungen"), type: 'text', showOnCard: true },
        { name: 'Medium', type: 'select', options: opts(['print', trK("Print"), 'orange'], ['web', 'Web', 'blue'], ['social', trK("Social Media"), 'purple'], ['praesentation', trK("Präsentation"), 'gray']) },
        { name: trK("Auftraggeber"), type: 'text' },
        { name: trK("Freigabe durch"), type: 'person' },
        { name: trK("Freigabe"), type: 'select', showOnCard: true, options: opts(['offen', trK("Offen"), 'gray'], ['freigegeben', trK("Freigegeben"), 'green'], ['aenderungen', trK("Änderungen gewünscht"), 'orange']) },
        { name: trK("Ausgabelink"), type: 'url' },
        { name: trK("Wunschtermin"), type: 'date' },
      ],
      cardTemplates: [
        {
          name: trK("Gestaltungsauftrag"),
          title: trK("Neuer Auftrag"),
          description:
            '<p><strong>Ziel und Zielgruppe:</strong> </p><p><strong>Inhalte (Texte, Logos, Bilder):</strong> </p><p><strong>Vorgaben (Farben, Schriften):</strong> </p><p><strong>Frist</strong> = verbindlicher Abgabetermin. Der Wunsch der Auftraggeberin steht im Feld „Wunschtermin“.</p>',
          checklist: [trK("Briefing vollständig"), trK("Bildrechte geklärt"), trK("Varianten erstellt"), trK("Finale Dateien abgelegt")],
          custom: { 'field:4': 'offen' },
        },
      ],
      automations: [
        {
          name: trK("Checkliste und Datei da → Prüfbereit"),
          trigger: { type: 'stateMet' },
          when: {
            op: 'all',
            items: [
              { type: 'column', mode: 'in', columnIds: ['col:2'] },
              { type: 'checklist', op: 'complete' },
              { type: 'files', kind: 'any', includeComments: false, min: 1 },
            ],
          },
          actions: [{ type: 'addLabel', labelId: 'label:4' }],
        },
        { name: trK("Freigegeben → Fertig"), trigger: fieldBecomes(4, 'freigegeben'), actions: [{ type: 'move', columnId: 'col:5', placement: 'top' }, { type: 'complete' }] },
        { name: trK("Änderungen gewünscht → zurück in Gestaltung"), trigger: fieldBecomes(4, 'aenderungen'), actions: [{ type: 'move', columnId: 'col:2', placement: 'top' }, { type: 'addLabel', labelId: 'label:3' }] },
      ],
      forms: [{ template: 'gestaltung', column: 0, title: trK("Gestaltungsauftrag") }],
      cards: [
        c(0, trK("Plakat Sommerfest"), [0], { custom: { 'field:0': 'A3', 'field:1': 'print' } }),
        c(1, trK("Social-Media-Kacheln Herbstprogramm"), [1], { custom: { 'field:0': '1080 × 1350 px', 'field:1': 'social' }, checklist: [trK("Briefing vollständig"), trK("Bildrechte geklärt"), trK("Varianten erstellt"), trK("Finale Dateien abgelegt")] }),
        c(2, trK("Flyer Kursangebot"), [0, 2], { dueInDays: 7, custom: { 'field:0': 'DIN lang', 'field:1': 'print', 'field:4': 'offen' } }),
        c(4, trK("Präsentation Jahresversammlung"), [1], { custom: { 'field:1': 'praesentation', 'field:4': 'offen' } }),
      ],
    },
  },
  {
    id: 'builtin:print',
    version: 3,
    name: trK("Druckproduktion"),
    category: 'design',
    summary: 'Briefing, Layout, Korrektur, Druckfreigabe, Produktion – Frist = Liefertermin',
    description:
      trK("Für Flyer, Plakate und Broschüren, die in die Druckerei gehen: Jede Karte ist ein Druckauftrag mit Auflage, Endformat, Material und Druckerei. Die Frist ist der Liefertermin. Die Kartenvorlage bringt die Druckvorstufen-Checkliste mit (Beschnitt, Farbprofil, Schriften und Bilder, Freigabe, Lieferadresse); vor der Druckfreigabe bekommen die Verantwortlichen eine Nachricht. Aufträge kommen auf Wunsch über das mitgelieferte Formular „Druckauftrag“ (Entwurf) – Liefertermin wird zur Frist."),
    tags: [trK("Druckvorstufe"), trK("Druckfreigabe"), 'Frist = Liefertermin', trK("Formularentwurf")],
    color: '#495057',
    data: {
      views: [view(trK("Liefertermine"), { view: 'calendar' }), view(trK("Eilaufträge"), { filter: { labels: labelsOf(3), completed: 'hide' }, sort: 'due' })],
      columns: cols(
        'Briefing',
        'Layout',
        { title: trK("Korrektur"), exitRule: trK("Alle Korrekturen eingearbeitet") },
        { title: trK("Druckfreigabe"), exitRule: trK("Druckfreigabe schriftlich erteilt") },
        trK("Produktion"),
        { title: trK("Geliefert"), color: 'green' },
      ),
      labels: [
        { name: trK("Flyer"), color: 'blue' },
        { name: trK("Plakat"), color: 'orange' },
        { name: trK("Broschüre"), color: 'purple' },
        { name: trK("Eilauftrag"), color: 'red' },
        { name: trK("Nachdruck"), color: 'gray' },
      ],
      fields: [
        { name: trK("Auflage"), type: 'number', showOnCard: true },
        { name: trK("Endformat"), type: 'text', showOnCard: true },
        { name: trK("Material / Papier"), type: 'text' },
        { name: trK("Druckerei"), type: 'text' },
      ],
      cardTemplates: [
        {
          name: trK("Druckauftrag"),
          title: trK("Neuer Druckauftrag"),
          description: '<p><strong>Frist</strong> = Liefertermin.</p><p><strong>Lieferadresse:</strong> </p><p><strong>Ansprechperson Druckerei:</strong> </p>',
          checklist: [trK("Beschnitt (3 mm) angelegt"), trK("Farbprofil geprüft (CMYK)"), trK("Schriften eingebettet, Bilder ≥ 300 dpi"), trK("Druckfreigabe erteilt"), trK("Lieferadresse bestätigt")],
          assignCreator: true,
        },
      ],
      automations: [
        {
          name: trK("Druckfreigabe: Verantwortliche informieren"),
          trigger: { type: 'moved', columnId: 'col:3' },
          actions: [{ type: 'notify', text: trK("Ein Druckauftrag wartet auf die Druckfreigabe."), recipients: { owner: true, assignees: true, users: [], groups: [] } }],
        },
        done(5),
      ],
      forms: [{ template: 'druckauftrag', column: 0, title: trK("Druckauftrag") }],
      cards: [
        c(0, trK("Jahresbericht"), [2], { custom: { 'field:0': 300, 'field:1': trK("A4, 32 Seiten") } }),
        c(1, trK("Flyer Herbstkurse"), [0], { dueInDays: 14, custom: { 'field:0': 2000, 'field:1': 'DIN lang', 'field:2': trK("135 g Bilderdruck matt") } }),
        c(2, trK("Plakat Tag der offenen Tür"), [1, 3], { dueInDays: 6, custom: { 'field:0': 50, 'field:1': 'A2' } }),
        c(5, trK("Visitenkarten Team"), [4], { custom: { 'field:0': 250, 'field:1': '85 × 55 mm' } }),
      ],
    },
  },
  {
    id: 'builtin:video',
    name: trK("Video- und Medienproduktion"),
    category: 'design',
    summary: trK("Idee, Konzept, Dreh, Schnitt, Freigabe – mit Format und Drehtermin"),
    description:
      trK("Für Clips, Reels und Erklärvideos: Karten laufen von der Idee über Konzept und Produktion in den Schnitt und zur Freigabe. Felder halten Seitenverhältnis, Länge, Drehtermin, Schnittversion und die finale Adresse fest; Labels zeigen den Kanal. Die Frist ist der geplante Veröffentlichungstag."),
    tags: [trK("Seitenverhältnis"), trK("Drehtermin"), trK("Schnittversion"), trK("Freigabe")],
    color: '#7048e8',
    data: {
      columns: cols(trK("Idee"), trK("Konzept"), trK("Produktion"), trK("Schnitt"), { title: trK("Freigabe"), exitRule: trK("Rechte geklärt, Untertitel geprüft") }, { title: trK("Veröffentlicht"), color: 'green' }),
      labels: [
        { name: 'Instagram', color: 'purple' },
        { name: 'YouTube', color: 'red' },
        { name: 'Website', color: 'blue' },
        { name: trK("Intern"), color: 'gray' },
      ],
      fields: [
        { name: trK("Seitenverhältnis"), type: 'select', showOnCard: true, options: opts(['16-9', '16:9', 'blue'], ['9-16', '9:16', 'purple'], ['1-1', '1:1', 'gray'], ['4-5', '4:5', 'yellow']) },
        { name: trK("Länge"), type: 'text' },
        { name: trK("Drehtermin"), type: 'date', showOnCard: true },
        { name: trK("Schnittversion"), type: 'number' },
        { name: trK("Finale Adresse"), type: 'url' },
      ],
      cardTemplates: [
        {
          name: 'Video',
          title: trK("Neues Video"),
          description: '<p><strong>Botschaft in einem Satz:</strong> </p><p><strong>Frist</strong> = geplanter Veröffentlichungstag, <strong>Drehtermin</strong> im Feld.</p>',
          checklist: [trK("Skript"), trK("Ton geprüft"), trK("Rechte (Musik, Personen)"), trK("Untertitel"), trK("Export in allen Formaten")],
          assignCreator: true,
        },
      ],
      automations: [
        {
          name: trK("Zur Freigabe: Verantwortliche informieren"),
          trigger: { type: 'moved', columnId: 'col:4' },
          actions: [{ type: 'notify', text: trK("Ein Video wartet auf Freigabe."), recipients: { owner: true, assignees: true, users: [], groups: [] } }],
        },
        done(5),
      ],
      cards: [
        c(0, trK("Reel: Ein Tag im Labor"), [0], { custom: { 'field:0': '9-16' } }),
        c(1, trK("Erklärvideo Anmeldung"), [2], { custom: { 'field:0': '16-9', 'field:1': '90 s' } }),
        c(3, trK("Rückblick Sommerakademie"), [1], { dueInDays: 5, custom: { 'field:0': '16-9', 'field:3': 2 } }),
      ],
    },
  },
  {
    id: 'builtin:huddle',
    name: trK("Designfeedback"),
    category: 'design',
    summary: trK("Entwürfe besprechen, Feedback sammeln und Entscheidungen festhalten"),
    description:
      trK("Für Feedbackrunden zu Entwürfen: Jede Karte trennt Kontext, gewünschtes Feedback und Entscheidung. Wer entscheidet, steht im Feld „Entscheidung durch“; das Feld „Entscheidung“ hält fest, was gilt – „Überarbeiten“ schickt die Karte zurück, „Angenommen“ schließt sie ab."),
    tags: [trK("Feedbackrunde"), trK("Entscheidung"), trK("Kartenvorlage")],
    color: '#0ca678',
    data: {
      columns: cols(trK("Zur Besprechung"), trK("Feedback sammeln"), trK("Entscheidung"), trK("Überarbeiten"), { title: trK("Abgeschlossen"), color: 'green' }),
      labels: [
        { name: trK("Grafik"), color: 'blue' },
        { name: 'Web / App', color: 'purple' },
        { name: trK("Text"), color: 'yellow' },
        { name: trK("Dringend"), color: 'red' },
      ],
      fields: [
        { name: trK("Designlink"), type: 'url', showOnCard: true },
        { name: trK("Fragestellung"), type: 'text', showOnCard: true },
        { name: trK("Entscheidung durch"), type: 'person' },
        { name: trK("Entscheidung"), type: 'select', options: opts(['offen', trK("Offen"), 'gray'], ['angenommen', trK("Angenommen"), 'green'], ['ueberarbeiten', trK("Überarbeiten"), 'orange'], ['verworfen', trK("Verworfen"), 'red']) },
      ],
      cardTemplates: [
        {
          name: trK("Feedbackrunde"),
          title: 'Feedback: ',
          description:
            '<h3>Kontext</h3><p>Worum geht es, für wen, was ist schon entschieden?</p><h3>Gewünschtes Feedback</h3><p>Wozu genau brauchst du Rückmeldung – und wozu nicht?</p><h3>Entscheidung</h3><p>Was gilt jetzt? (Feld „Entscheidung“ setzen)</p>',
          custom: { 'field:3': 'offen' },
        },
      ],
      automations: [
        { name: trK("Überarbeiten → zurückschicken"), trigger: fieldBecomes(3, 'ueberarbeiten'), actions: [{ type: 'move', columnId: 'col:3', placement: 'top' }] },
        { name: trK("Angenommen → abgeschlossen"), trigger: fieldBecomes(3, 'angenommen'), actions: [{ type: 'move', columnId: 'col:4', placement: 'top' }, { type: 'complete' }] },
      ],
      cards: [
        c(0, trK("Feedback: Startseite neu"), [1], { custom: { 'field:1': trK("Ist die Navigation verständlich?"), 'field:3': 'offen' } }),
        c(1, trK("Feedback: Logo-Varianten"), [0], { custom: { 'field:1': trK("Welche Variante passt zu uns?"), 'field:3': 'offen' } }),
      ],
    },
  },
  {
    id: 'builtin:research',
    name: trK("Research-Projekt"),
    category: 'design',
    summary: trK("Fragen, Durchführung, Auswertung – Erkenntnisse werden zu Maßnahmen"),
    description:
      trK("Für Umfragen, Interviews und Nutzertests: Forschungsfragen laufen über Vorbereitung und Durchführung in die Auswertung; Erkenntnisse werden zu Maßnahmen, und jede Maßnahme bekommt eine zuständige Person. Rohdaten und Aufzeichnungen mit personenbezogenen Daten gehören nicht als Anhang ins Board – verlinke sie im Feld „Erkenntnislink“ auf einen geschützten Ablageort und markiere solche Karten mit „Sensibel“."),
    tags: [trK("Methode"), trK("Hypothese"), trK("Maßnahmen mit Zuständigkeit")],
    color: '#1c7ed6',
    data: {
      columns: cols(trK("Fragen"), trK("Vorbereitung"), trK("Durchführung"), trK("Auswertung"), trK("Erkenntnisse"), trK("Maßnahmen"), trK("Erledigt")),
      labels: [
        { name: 'Interview', color: 'blue' },
        { name: trK("Umfrage"), color: 'green' },
        { name: trK("Nutzertest"), color: 'purple' },
        { name: trK("Sensibel"), color: 'red' },
      ],
      fields: [
        { name: trK("Methode"), type: 'select', showOnCard: true, options: opts(['interview', 'Interview', 'blue'], ['umfrage', trK("Umfrage"), 'green'], ['test', trK("Nutzertest"), 'purple'], ['desk', trK("Desk Research"), 'gray']) },
        { name: trK("Zielgruppe"), type: 'text' },
        { name: trK("Hypothese"), type: 'text' },
        { name: trK("Erkenntnislink"), type: 'url' },
      ],
      cardTemplates: [
        {
          name: trK("Forschungsfrage"),
          title: (trK("Frage:") + " "),
          description: '<p><strong>Was wollen wir wissen?</strong> </p><p><strong>Hypothese:</strong> </p><p><strong>Wen fragen wir?</strong> </p>',
          checklist: [trK("Methode festlegen"), trK("Leitfaden / Fragebogen"), trK("Teilnehmende gewinnen"), trK("Einwilligung einholen"), trK("Durchführen"), trK("Auswerten")],
        },
        { name: trK("Maßnahme"), title: (trK("Maßnahme:") + " "), description: '<p><strong>Aus welcher Erkenntnis?</strong> </p><p><strong>Fertig, wenn:</strong> </p>', assignCreator: true },
      ],
      automations: [
        {
          name: trK("Maßnahme ohne Zuständige: mir zuweisen"),
          trigger: { type: 'moved', columnId: 'col:5' },
          when: { op: 'all', items: [{ type: 'assignees', mode: 'none' }] },
          actions: [{ type: 'assign', userId: 'actor' }],
        },
        done(6),
      ],
      cards: [
        c(0, trK("Frage: Warum brechen Anmeldungen ab?"), [2], { custom: { 'field:0': 'test', 'field:2': trK("Das Formular ist auf dem Handy zu lang.") } }),
        c(2, trK("Interviews mit Lehrkräften"), [0, 3], { custom: { 'field:0': 'interview' } }),
        c(4, trK("Erkenntnis: Termine werden zu spät bekannt"), []),
        c(5, trK("Maßnahme: Terminübersicht im Frühjahr verschicken"), []),
      ],
    },
  },

  /* ---------- Verein & Ehrenamt ---------- */
  {
    id: 'builtin:board',
    name: trK("Vorstandsarbeit"),
    category: 'verein',
    summary: trK("Aufgaben, Beschlüsse und Fristen des Vorstands"),
    description:
      trK("Hält die Vorstandsarbeit eines Vereins zusammen: Laufende Aufgaben, offene Beschlüsse und wiederkehrende Fristen wie Mitgliederversammlung, Steuererklärung oder Versicherung. Labels zeigen das Ressort."),
    tags: [trK("Ressorts"), trK("Fristen"), trK("Beschlüsse")],
    color: '#364fc7',
    data: {
      columns: cols(trK("Offen"), trK("In Arbeit"), trK("Wartet auf Beschluss"), trK("Erledigt")),
      labels: [
        { name: trK("Finanzen"), color: 'green' },
        { name: trK("Mitglieder"), color: 'blue' },
        { name: trK("Recht"), color: 'red' },
        { name: trK("Öffentlichkeit"), color: 'purple' },
      ],
      automations: [done(3)],
      cards: [
        c(0, trK("Einladung Mitgliederversammlung"), [1], { dueInDays: 21 }),
        c(0, trK("Versicherungen prüfen"), [2]),
        c(1, trK("Kassenprüfung vorbereiten"), [0], { checklist: [trK("Belege sortieren"), trK("Kassenbuch"), trK("Termin Kassenprüfer")] }),
        c(1, trK("Website aktualisieren"), [3]),
        c(2, trK("Beitragsordnung anpassen"), [0, 2]),
        c(3, trK("Freistellungsbescheid abgeheftet"), [0]),
      ],
    },
  },
  {
    id: 'builtin:volunteers',
    version: 2,
    name: trK("Ehrenamt & Helfende"),
    category: 'verein',
    summary: trK("Einsätze, Schichten und Ansprechpersonen für Ehrenamtliche"),
    description:
      trK("Organisiert Helfende für Veranstaltungen und Dauerangebote: Einsätze werden ausgeschrieben, besetzt und bestätigt. Felder für Einsatztag und Anzahl der benötigten Personen machen Lücken sichtbar."),
    tags: [trK("Schichten"), trK("Besetzung"), trK("Bestätigung")],
    color: '#37b24d',
    data: {
      columns: cols(trK("Gesucht"), trK("Teilweise besetzt"), trK("Besetzt"), trK("Erledigt")),
      labels: [
        { name: trK("Aufbau"), color: 'orange' },
        { name: trK("Kasse"), color: 'yellow' },
        { name: trK("Betreuung"), color: 'green' },
        { name: trK("Abbau"), color: 'gray' },
      ],
      fields: [
        { name: trK("Einsatztag"), type: 'date', showOnCard: true },
        { name: trK("Benötigt"), type: 'number', showOnCard: true },
      ],
      automations: [done(3)],
      cards: [
        c(0, trK("Aufbau Sommerfest Freitag"), [0]),
        c(0, trK("Kuchenverkauf"), [1]),
        c(1, trK("Kinderbetreuung Samstag"), [2]),
        c(2, trK("Kasse Samstag Vormittag"), [1]),
        c(2, trK("Abbau Sonntag"), [3]),
        c(3, trK("Flyer verteilen"), []),
      ],
    },
  },
  {
    id: 'builtin:funding',
    name: trK("Förderanträge"),
    category: 'verein',
    summary: trK("Von der Recherche bis zur Abrechnung jedes Förderprogramms"),
    description:
      trK("Behält alle Förderungen im Blick: Programme werden recherchiert, Anträge geschrieben und eingereicht, bewilligte Projekte bis zum Verwendungsnachweis begleitet. Felder für Fördersumme und Frist stehen auf der Karte."),
    tags: [trK("Fördersumme"), trK("Antragsfrist"), trK("Verwendungsnachweis")],
    color: '#7048e8',
    data: {
      columns: cols(trK("Recherche"), trK("Antrag in Arbeit"), trK("Eingereicht"), trK("Bewilligt"), { title: trK("Abgerechnet"), entryRule: trK("Verwendungsnachweis eingereicht") }),
      labels: [
        { name: trK("Stiftung"), color: 'purple' },
        { name: trK("Land"), color: 'blue' },
        { name: trK("Kommune"), color: 'green' },
        { name: trK("Abgelehnt"), color: 'gray' },
      ],
      fields: [{ name: trK("Fördersumme"), type: 'currency', showOnCard: true }],
      cardTemplates: [
        {
          name: trK("Antrag"),
          title: (trK("Antrag:") + " "),
          checklist: [trK("Förderrichtlinie lesen"), trK("Projektbeschreibung"), trK("Finanzplan"), trK("Unterschriften"), trK("Einreichen")],
        },
      ],
      automations: [{ name: trK("Bewilligt: Nachweis-Erinnerung"), trigger: { type: 'moved', columnId: 'col:3' }, actions: [{ type: 'addChecklist', items: [trK("Mittelabruf"), trK("Belege sammeln"), trK("Verwendungsnachweis")] }] }],
      cards: [
        c(0, trK("Programm „Digital lernen“ prüfen"), [1]),
        c(1, trK("Antrag: Werkstattausstattung"), [0], { dueInDays: 18, checklist: [trK("Förderrichtlinie lesen"), trK("Projektbeschreibung"), trK("Finanzplan")] }),
        c(2, trK("Antrag: Ferienakademie"), [2]),
        c(3, trK("Antrag: Lehrkräftefortbildung"), [1], { checklist: [trK("Mittelabruf"), trK("Belege sammeln"), trK("Verwendungsnachweis")] }),
        c(4, trK("Antrag: Robotik-Sets 2025"), [0]),
      ],
    },
  },
  {
    id: 'builtin:members',
    version: 2,
    name: trK("Mitgliederbetreuung"),
    category: 'verein',
    summary: trK("Neue Mitglieder aufnehmen, begrüßen und einbinden"),
    description:
      trK("Damit sich neue Mitglieder willkommen fühlen: Jede Aufnahme läuft vom Antrag über die Begrüßung bis zur ersten Beteiligung. Die Kartenvorlage denkt an Beitragseinzug, Willkommenspaket und Patenschaft. Anträge kommen auf Wunsch über das mitgelieferte Formular „Mitglied werden“ (Entwurf, ohne Bankdaten)."),
    tags: [trK("Aufnahme"), trK("Willkommen"), trK("Kartenvorlage"), trK("Formularentwurf")],
    color: '#20c997',
    data: {
      columns: cols(trK("Antrag eingegangen"), trK("Aufgenommen"), trK("Begrüßt"), trK("Aktiv dabei")),
      labels: [
        { name: trK("Familie"), color: 'green' },
        { name: trK("Jugend"), color: 'yellow' },
        { name: trK("Förderer"), color: 'purple' },
      ],
      cardTemplates: [{ name: trK("Neues Mitglied"), title: (trK("Neues Mitglied:") + " "), checklist: [trK("Daten erfasst"), trK("Beitrag eingerichtet"), trK("Willkommensmail"), trK("Pate / Patin"), trK("Erstes Treffen")] }],
      automations: [done(3)],
      forms: [{ template: 'mitgliedsantrag', column: 0, title: trK("Mitglied werden") }],
      cards: [
        c(0, trK("Neues Mitglied: Familie Berger"), [0]),
        c(1, trK("Neues Mitglied: Jonas K."), [1], { checklist: [trK("Daten erfasst"), trK("Beitrag eingerichtet"), trK("Willkommensmail")] }),
        c(2, trK("Neues Mitglied: Firma Holzbau"), [2]),
        c(3, trK("Neues Mitglied: Anna S."), []),
      ],
    },
  },

  /* ---------- Finanzen & Verwaltung (0.83, templateCatalogFinanz.ts) ---------- */
  ...FINANCE_TEMPLATES,

  /* ---------- Personal & Organisation ---------- */
  {
    id: 'builtin:onboarding',
    name: 'Onboarding',
    category: 'personal',
    summary: trK("Neue Kolleg*innen gut ankommen lassen – vor, am und nach Tag 1"),
    description:
      trK("Eine Checkliste, die mitdenkt: Vor dem ersten Tag, am ersten Tag, in der ersten Woche und nach dem ersten Monat. Die Beispielkarten enthalten die üblichen Schritte und werden standardmäßig mit angelegt – einfach anpassen."),
    tags: [trK("Checkliste"), trK("Erster Tag"), trK("Ein Board je Person")],
    color: '#0ca678',
    cardsDefault: true,
    data: {
      columns: cols(trK("Vor dem ersten Tag"), trK("Erster Tag"), trK("Erste Woche"), trK("Erster Monat"), trK("Erledigt")),
      labels: [
        { name: 'IT', color: 'blue' },
        { name: trK("Verwaltung"), color: 'gray' },
        { name: 'Team', color: 'green' },
      ],
      automations: [done(4)],
      cards: [
        c(0, trK("Arbeitsplatz und Schlüssel"), [1]),
        c(0, trK("Konten anlegen (E-Mail, KaBa, Ablage)"), [0]),
        c(0, trK("Begrüßungsmail ans Team"), [2]),
        c(1, trK("Rundgang und Vorstellung"), [2]),
        c(1, trK("Laptop und Telefon einrichten"), [0]),
        c(2, trK("Einarbeitungsplan besprechen"), [2]),
        c(2, trK("Datenschutz- und Sicherheitsunterweisung"), [1]),
        c(3, trK("Feedbackgespräch nach 4 Wochen"), [2]),
      ],
    },
  },
  {
    id: 'builtin:recruiting',
    name: trK("Bewerbungen"),
    category: 'personal',
    summary: trK("Bewerbungen sichten, Gespräche führen, entscheiden"),
    description:
      trK("Ein ruhiger Überblick über ein Bewerbungsverfahren: Jede Bewerbung läuft von „Eingegangen“ über Gespräch bis zur Zusage oder Absage. Neue Bewerbungen bekommen automatisch eine Frist für die Rückmeldung. Tipp: Gebt das Board nur direkt an Personen frei."),
    tags: [trK("Rückmeldefrist"), trK("Gespräch"), trK("Vertraulich")],
    color: '#e64980',
    data: {
      columns: cols(trK("Eingegangen"), trK("In Prüfung"), trK("Gespräch"), trK("Zusage"), trK("Absage")),
      labels: [
        { name: trK("Vollzeit"), color: 'blue' },
        { name: trK("Teilzeit"), color: 'green' },
        { name: trK("Praktikum"), color: 'yellow' },
        { name: trK("Engere Wahl"), color: 'purple' },
      ],
      fields: [{ name: trK("Gesprächstermin"), type: 'date', showOnCard: true }],
      automations: [{ name: trK("Eingang: Rückmeldung in 5 Tagen"), trigger: { type: 'created', columnId: 'col:0' }, actions: [{ type: 'setDue', days: 5 }] }],
      cards: [
        c(0, trK("Bewerbung Projektreferent*in (M. L.)"), [0], { dueInDays: 5 }),
        c(1, trK("Bewerbung Projektreferent*in (S. A.)"), [0, 3]),
        c(1, trK("Bewerbung Praktikum (T. R.)"), [2]),
        c(2, trK("Bewerbung Verwaltung (K. M.)"), [1, 3]),
        c(3, trK("Bewerbung Werkstudent*in (F. N.)"), [1]),
      ],
    },
  },
  {
    id: 'builtin:office',
    name: trK("Büro & Verwaltung"),
    category: 'personal',
    summary: trK("Laufende und wiederkehrende Aufgaben im Büro"),
    description:
      trK("Für Geschäftsstelle und Verwaltung: Laufende Aufgaben, Wartendes und Wiederkehrendes wie Monatsabschluss oder Post. Wiederkehrende Karten legen nach dem Erledigen von selbst die nächste an."),
    tags: [trK("Wiederkehrend"), trK("Wartet auf"), trK("Verwaltung")],
    color: '#868e96',
    data: {
      columns: cols(trK("Eingang"), trK("Diese Woche"), trK("Wartet auf andere"), trK("Erledigt")),
      labels: [
        { name: trK("Buchhaltung"), color: 'green' },
        { name: trK("Personal"), color: 'blue' },
        { name: trK("Einkauf"), color: 'yellow' },
        { name: trK("Dringend"), color: 'red' },
      ],
      automations: [done(3)],
      cards: [
        c(0, trK("Druckerpapier bestellen"), [2]),
        c(1, trK("Monatsabschluss"), [0], { dueInDays: 3, checklist: [trK("Belege"), trK("Kontoabgleich"), trK("Ablage")], recurrence: { freq: 'monthly', interval: 1, basis: 'due' } }),
        c(1, trK("Urlaubsplanung Dezember"), [1]),
        c(2, trK("Rückmeldung Steuerbüro"), [0]),
        c(2, trK("Angebot Reinigung"), [2]),
        c(3, trK("Reisekosten abgerechnet"), [0]),
      ],
    },
  },

  /* ---------- Software & IT ---------- */
  {
    id: 'builtin:sprint',
    version: 2,
    name: 'Sprint / Scrum',
    category: 'it',
    summary: trK("Backlog, Sprint, Review – mit Schätzung und Definition of Done"),
    description:
      trK("Für Entwicklungsteams, die in Sprints arbeiten: Backlog, Sprint-Backlog, In Arbeit mit Begrenzung, Review mit Definition of Done. Ein Feld für Story Points und Labels für Feature, Fehler und Technik helfen bei der Planung."),
    tags: ['Story Points', 'Definition of Done', trK("WIP-Limit")],
    color: '#1c7ed6',
    data: {
      views: [view(trK("Meine Aufgaben"), { filter: { assignees: ['me'], completed: 'hide' }, sort: 'due' }), view(trK("Fehler"), { filter: { labels: labelsOf(1), completed: 'hide' }, sort: 'priority' })],
      overview: { widgets: [wg('tasks', 6, { rows: 10, sort: 'priority' }), wg('blocked', 6, ROWS), wg('flow', 12), wg('activity', 6, ROWS)] },
      columns: cols('Backlog', 'Sprint', { title: trK("In Arbeit"), wipLimit: 4 }, { title: 'Review', exitRule: trK("Definition of Done erfüllt") }, trK("Fertig")),
      labels: [
        { name: 'Feature', color: 'green' },
        { name: trK("Fehler"), color: 'red' },
        { name: trK("Technik"), color: 'gray' },
        { name: 'UX', color: 'purple' },
      ],
      fields: [{ name: 'Story Points', type: 'number', showOnCard: true }],
      automations: [meOn(2), done(4)],
      cards: [
        c(0, trK("Export als CSV"), [0]),
        c(0, trK("Dunkler Modus für Einstellungen"), [3]),
        c(1, trK("Anmeldung mit Passkey"), [0]),
        c(1, trK("Fehler: Datum springt bei Zeitumstellung"), [1]),
        c(2, trK("Suche beschleunigen"), [2]),
        c(3, trK("Neues Onboarding"), [0, 3]),
        c(4, trK("Abhängigkeiten aktualisiert"), [2]),
      ],
    },
  },
  {
    id: 'builtin:bugs',
    version: 2,
    name: trK("Fehler & Wünsche"),
    category: 'it',
    summary: trK("Rückmeldungen sammeln, bewerten, beheben und ausliefern"),
    description:
      trK("Ein Eingangskorb für Fehlermeldungen und Ideen: Alles wird zuerst bewertet, dann priorisiert umgesetzt und mit der nächsten Version ausgeliefert. Überfällige Fehler werden automatisch als dringend markiert. Fehler und Ideen lassen sich über das mitgelieferte Formular „Rückmeldung geben“ einreichen (Entwurf)."),
    tags: ['Triage', trK("Priorität"), trK("Überfällig → dringend"), trK("Formularentwurf")],
    color: '#c92a2a',
    data: {
      columns: cols(trK("Neu"), trK("Bewertet"), trK("In Arbeit"), trK("Im Test"), trK("Ausgeliefert")),
      labels: [
        { name: trK("Fehler"), color: 'red' },
        { name: trK("Wunsch"), color: 'sky' },
        { name: trK("Dringend"), color: 'orange' },
        { name: trK("Doppelt"), color: 'gray' },
      ],
      fields: [{ name: 'Version', type: 'text', showOnCard: true }],
      automations: [
        { name: trK("Überfällig → dringend"), trigger: { type: 'overdue' }, actions: [{ type: 'addLabel', labelId: 'label:2' }] },
        meOn(2),
        done(4),
      ],
      forms: [{ template: 'rueckmeldung', column: 0, title: trK("Rückmeldung geben") }],
      cards: [
        c(0, trK("Knopf am Handy zu klein"), [0]),
        c(0, trK("Wunsch: Vorlagen teilen"), [1]),
        c(1, trK("Export bricht bei Umlauten ab"), [0], { priority: 3 }),
        c(2, trK("Benachrichtigung doppelt"), [0, 2]),
        c(3, trK("Wunsch: Filter speichern"), [1]),
        c(4, trK("Absturz beim Hochladen großer Bilder"), [0]),
      ],
    },
  },
  {
    id: 'builtin:itsupport',
    version: 2,
    name: trK("IT-Support"),
    category: 'it',
    summary: trK("Tickets für Geräte, Konten und Software im Haus"),
    description:
      trK("Für die interne IT: Tickets kommen herein, werden bearbeitet und warten wenn nötig auf Rückmeldung oder Teile. Neue Tickets bekommen eine Frist, und wer ein Ticket anfasst, wird zuständig. Mitarbeitende melden Probleme über das mitgelieferte Formular „IT-Problem melden“ (Entwurf)."),
    tags: ['Tickets', trK("Frist"), trK("Wartet auf Teile"), trK("Formularentwurf")],
    color: '#3bc9db',
    data: {
      columns: cols(trK("Neu"), { title: trK("In Bearbeitung"), wipLimit: 5 }, trK("Wartet"), trK("Gelöst")),
      labels: [
        { name: 'Hardware', color: 'gray' },
        { name: trK("Konto"), color: 'blue' },
        { name: 'Software', color: 'green' },
        { name: trK("Dringend"), color: 'red' },
      ],
      automations: [
        { name: trK("Neues Ticket: Frist 2 Tage"), trigger: { type: 'created', columnId: 'col:0' }, actions: [{ type: 'setDue', days: 2 }] },
        meOn(1, trK("Bearbeitung: mir zuweisen")),
        done(3),
      ],
      forms: [{ template: 'itticket', column: 0, title: trK("IT-Problem melden") }],
      cards: [
        c(0, trK("Drucker im 2. OG druckt nicht"), [0], { dueInDays: 2 }),
        c(1, trK("Neue Mitarbeiterin: Konten"), [1]),
        c(1, trK("Laptop sehr langsam"), [0, 2]),
        c(2, trK("Ersatzakku bestellt"), [0]),
        c(3, trK("Passwort zurückgesetzt"), [1]),
      ],
    },
  },

  /* ---------- Anfragen & Service ---------- */
  {
    id: 'builtin:requests',
    version: 2,
    name: trK("Anfragen & Support"),
    category: 'service',
    summary: trK("Eingang, Bearbeitung, Warten auf Rückmeldung – mit Erinnerung bei Frist"),
    description:
      trK("Für alles, was von außen kommt: Anfragen per Telefon oder E-Mail landen im Eingang, bekommen automatisch eine Frist und wandern bis zur Erledigung. Wartet ihr auf Rückmeldung, setzt KaBa eine Nachfassfrist; Überfälliges wird als dringend markiert. Anfragen von außen kommen auf Wunsch über das mitgelieferte Formular „Anfrage“ (Entwurf)."),
    tags: [trK("5 Automationen"), trK("WIP-Limit"), trK("Nachfassen"), trK("Formularentwurf")],
    color: '#1864ab',
    data: {
      columns: cols(trK("Eingang"), { title: trK("In Bearbeitung"), wipLimit: 6 }, trK("Wartet auf Rückmeldung"), trK("Erledigt")),
      labels: [
        { name: trK("Telefon"), color: 'blue' },
        { name: trK("E-Mail"), color: 'green' },
        { name: trK("Dringend"), color: 'red' },
      ],
      automations: [
        { name: trK("Neue Anfrage: Frist 3 Tage"), trigger: { type: 'created', columnId: 'col:0' }, actions: [{ type: 'setDue', days: 3 }] },
        { name: trK("Bearbeitung: mir zuweisen"), trigger: { type: 'moved', columnId: 'col:1' }, actions: [{ type: 'assign', userId: 'actor' }] },
        { name: trK("Wartet: Nachfassen in 5 Tagen"), trigger: { type: 'moved', columnId: 'col:2' }, actions: [{ type: 'setDue', days: 5 }] },
        {
          name: trK("Überfällig → dringend"),
          trigger: { type: 'overdue' },
          actions: [
            { type: 'addLabel', labelId: 'label:2' },
            { type: 'notify', text: trK("Frist überschritten.") },
          ],
        },
        { name: trK("Erledigt hakt ab"), trigger: { type: 'moved', columnId: 'col:3' }, actions: [{ type: 'complete' }] },
      ],
      forms: [{ template: 'anfrage', column: 0, title: trK("Anfrage") }],
      cards: [
        c(0, trK("Anfrage Schulkooperation"), [1], { dueInDays: 3 }),
        c(0, trK("Rückruf Frau Weber"), [0], { dueInDays: 1 }),
        c(1, trK("Fehlende Teilnahmebescheinigung"), [1]),
        c(2, trK("Angebot für Gruppenbuchung"), [1], { dueInDays: 5 }),
        c(3, trK("Adressänderung"), [0]),
      ],
    },
  },
  {
    id: 'builtin:orders',
    version: 2,
    name: trK("Bestellungen & Aufträge"),
    category: 'service',
    summary: trK("Von der Bestellung über Fertigung bis zur Auslieferung"),
    description:
      trK("Für Werkstatt, Shop oder Druckerei: Jede Bestellung läuft von „Eingegangen“ über „In Fertigung“ bis „Ausgeliefert“. Felder für Kunde, Menge und Liefertermin stehen auf der Karte. Bestellungen kommen auf Wunsch über das mitgelieferte Formular „Bestellung aufgeben“ (Entwurf)."),
    tags: [trK("Liefertermin"), trK("Menge"), trK("Kunde"), trK("Formularentwurf")],
    color: '#a61e4d',
    data: {
      columns: cols(trK("Eingegangen"), trK("Bestätigt"), { title: trK("In Fertigung"), wipLimit: 8 }, trK("Versandbereit"), trK("Ausgeliefert")),
      labels: [
        { name: 'Express', color: 'red' },
        { name: trK("Abholung"), color: 'blue' },
        { name: trK("Versand"), color: 'green' },
      ],
      fields: [
        { name: trK("Kunde"), type: 'text', showOnCard: true },
        { name: trK("Menge"), type: 'number', showOnCard: true },
        { name: trK("Liefertermin"), type: 'date', showOnCard: true },
      ],
      automations: [done(4)],
      forms: [{ template: 'bestellung', column: 0, title: trK("Bestellung aufgeben") }],
      cards: [
        c(0, trK("Auftrag 1042 – Vereinsshirts"), [2]),
        c(1, trK("Auftrag 1039 – Schilder"), [1]),
        c(2, trK("Auftrag 1035 – Banner"), [0]),
        c(3, trK("Auftrag 1031 – Flyer"), [2]),
        c(4, trK("Auftrag 1027 – Visitenkarten"), [1]),
      ],
    },
  },

  /* ---------- Vertrieb & Kunden ---------- */
  {
    id: 'builtin:sales',
    name: trK("Vertriebspipeline"),
    category: 'vertrieb',
    summary: trK("Kontakte, Angebote und Abschlüsse mit Volumen und Wahrscheinlichkeit"),
    description:
      trK("Von der ersten Kontaktaufnahme bis zum Abschluss: Jede Chance ist eine Karte mit Volumen und Wahrscheinlichkeit. Nach dem Angebot setzt KaBa eine Nachfassfrist, damit nichts liegen bleibt."),
    tags: [trK("Volumen"), trK("Wahrscheinlichkeit"), trK("Nachfassen")],
    color: '#087f5b',
    data: {
      columns: cols(trK("Kontakt"), trK("Bedarf geklärt"), trK("Angebot"), trK("Verhandlung"), trK("Gewonnen"), trK("Verloren")),
      labels: [
        { name: trK("Neukunde"), color: 'green' },
        { name: trK("Bestandskunde"), color: 'blue' },
        { name: trK("Groß"), color: 'purple' },
      ],
      fields: [
        { name: trK("Volumen"), type: 'currency', showOnCard: true },
        { name: trK("Wahrscheinlichkeit (%)"), type: 'number', showOnCard: true },
      ],
      automations: [{ name: trK("Angebot: Nachfassen in 7 Tagen"), trigger: { type: 'moved', columnId: 'col:2' }, actions: [{ type: 'setDue', days: 7 }] }, done(4)],
      cards: [
        c(0, trK("Stadtwerke – Schulung"), [0]),
        c(1, trK("Gymnasium Nord – Workshopreihe"), [0, 2]),
        c(2, trK("Landkreis – Ferienprogramm"), [1], { dueInDays: 7 }),
        c(3, trK("Firma Technik GmbH – Sponsoring"), [2]),
        c(4, trK("Realschule Süd – Projekttag"), [1]),
        c(5, trK("Kita-Verbund – Forscherkiste"), [0]),
      ],
    },
  },
  {
    id: 'builtin:clients',
    version: 4,
    name: trK("Kundenprojekte"),
    category: 'vertrieb',
    summary: trK("Aufträge vom Briefing bis zur Rechnung – Rechnung erst nach interner Freigabe"),
    description:
      trK("Für Agenturen, Büros und Selbstständige: Jedes Projekt läuft von Briefing über Umsetzung und Abnahme bis zur Rechnung. Die Budgets stehen summiert im Spaltenkopf. Bevor eine Rechnung rausgeht, gibt jemand frei, der nicht selbst am Projekt gearbeitet hat; ändert sich danach das Budget, verfällt die Freigabe. Ein kleiner Kundenauftrag lässt sich in Briefing, Vorbereitung, Ergebnis und Übergabe aufteilen – Zusammenhänge zeigen, was worauf aufbaut, und offene Rollenplätze halten fest, wer ohne Kaba-Konto etwas beiträgt."),
    tags: [trK("Budget mit Summe"), trK("Abnahme"), trK("Rechnungsfreigabe"), trK("Zusammenhänge"), trK("Beteiligte ohne Konto")],
    adjust: [trK("Rollenplätze „Ansprechperson“ und „liefert“ beim Beispielauftrag einer Person zuordnen oder entfernen")],
    color: '#5c940d',
    data: {
      columns: cols(
        'Briefing',
        trK("In Umsetzung"),
        { title: trK("Abnahme"), exitRule: trK("Kunde hat abgenommen") },
        {
          title: trK("Rechnung"),
          entryGate: {
            when: { op: 'all', items: [{ type: 'field', fieldId: 'field:1', test: { op: 'approved' } }] },
            message: trK("Die Rechnung braucht eine interne Freigabe (nicht durch Zuständige)."),
            ownerOverride: true,
          },
        },
        trK("Abgeschlossen"),
      ),
      labels: [
        { name: 'Design', color: 'purple' },
        { name: 'Web', color: 'blue' },
        { name: trK("Beratung"), color: 'green' },
      ],
      fields: [
        { name: 'Budget', pinned: true, type: 'currency', showOnCard: true, config: { aggregate: 'sum' } },
        { name: trK("Rechnungsfreigabe"), pinned: true, type: 'approval', showOnCard: true, config: { approval: { ...DEFAULT_APPROVAL, notCreator: false, notAssignee: true, resetFields: ['field:0'], resetFiles: false } } },
      ],
      automations: [
        { name: trK("Abnahme: Verantwortliche um Rechnungsfreigabe bitten"), trigger: { type: 'moved', columnId: 'col:2' }, actions: [{ type: 'notify', text: trK("Ein Projekt ist in der Abnahme – bitte die Rechnung freigeben."), recipients: { owner: true, assignees: false, watchers: true, users: [], groups: [] } }] },
        { name: trK("Freigegeben → Rechnung"), trigger: { type: 'fieldChanged', fieldId: 'field:1', to: { op: 'approved' } }, when: { op: 'all', items: [{ type: 'column', mode: 'in', columnIds: ['col:2'] }] }, actions: [{ type: 'move', columnId: 'col:3', placement: 'bottom' }] },
        { name: trK("Rechnung: Zahlungsziel 14 Tage"), trigger: { type: 'moved', columnId: 'col:3' }, actions: [{ type: 'setDue', days: 14 }] },
        // 0.90 (K5): klare Zuständigkeit – wer mit der Umsetzung beginnt, ist zuständig (vorhandene Zuständige bleiben)
        meOn(1, trK("Umsetzung beginnt: mir zuweisen")),
        done(4),
      ],
      // 0.90 (K5, Pilot „Kleiner Kundenauftrag“): Ziel, maßgebliches Briefing, Zusammenhänge, offene Rollenplätze
      context: {
        description:
          trK("Kundenaufträge vom Briefing bis zur Rechnung. Das Briefing einer Karte ist maßgeblich; Unterlagen an der Karte als „Briefing“ einordnen. In „Rechnung“ geht ein Auftrag erst mit interner Rechnungsfreigabe durch jemanden, der nicht zuständig war – ändert sich danach das Budget, verfällt die Freigabe."),
        outcome: trK("Jeder Auftrag ist abgenommen, übergeben und abgerechnet"),
        refs: [{ kind: 'card', card: 0, purpose: trK("Beispiel: maßgebliches Briefing eines kleinen Auftrags") }],
      },
      cards: [
        c(0, trK("Sonnenkorn – Briefing Herbstflyer"), [0], {
          custom: { 'field:0': 800 },
          description: '<p><strong>Ziel:</strong> Herbstangebote bekannt machen.</p><p><strong>Format:</strong> Flyer DIN lang, 2-seitig.</p><p><strong>Termin:</strong> Druckdaten bis Monatsende.</p>',
          roles: [{ role: 'Ansprechperson', contribution: trK("Inhalte und Abnahme auf Kundenseite") }],
          relations: [{ kind: 'basis', to: 1 }],
        }),
        c(1, trK("Sonnenkorn – Texte und Fotos vorbereiten"), [0], { roles: [{ role: 'liefert', contribution: trK("Fotos der Backwaren und Preisliste") }], relations: [{ kind: 'delivers', to: 2 }] }),
        c(1, trK("Sonnenkorn – Flyer gestalten"), [0], { checklist: [trK("Entwurf"), trK("Korrektur Kunde"), trK("Druckdaten (PDF/X)")], relations: [{ kind: 'delivers', to: 3 }] }),
        c(2, trK("Sonnenkorn – Druckdaten übergeben"), [0], { roles: [{ role: 'Ansprechperson', contribution: trK("Druckerei: nimmt die Druckdaten an") }] }),
        c(1, trK("Stadtbibliothek – Website"), [1], { custom: { 'field:0': 6500 } }),
        c(1, trK("Sportverein – Logo"), [0], { custom: { 'field:0': 1200 } }),
        c(2, trK("Musikschule – Plakat"), [0], { custom: { 'field:0': 450 } }),
        c(3, trK("Weingut – Beratung"), [2], { dueInDays: 14, custom: { 'field:0': 980 } }),
      ],
    },
  },

  /* ---------- Persönlich & Alltag ---------- */
  {
    id: 'builtin:week',
    name: trK("Meine Woche"),
    category: 'persoenlich',
    summary: trK("Diese Woche, Heute, Erledigt – persönliche Aufgaben ordnen"),
    description:
      trK("Ein schlankes persönliches Board: Alles Anstehende landet in „Diese Woche“, morgens zieht ihr die Aufgaben für heute herüber. Begrenzt „Heute“ auf wenige Karten – so bleibt der Tag machbar."),
    tags: [trK("Persönlich"), trK("Tagesfokus"), trK("WIP-Limit")],
    color: '#748ffc',
    data: {
      columns: cols(trK("Irgendwann"), trK("Diese Woche"), { title: trK("Heute"), wipLimit: 5 }, trK("Erledigt")),
      labels: [
        { name: trK("Arbeit"), color: 'blue' },
        { name: trK("Privat"), color: 'green' },
        { name: trK("Anrufen"), color: 'yellow' },
      ],
      automations: [done(3)],
      cards: [
        c(0, trK("Fotobuch Urlaub"), [1]),
        c(1, trK("Steuerunterlagen sortieren"), [1]),
        c(1, trK("Präsentation vorbereiten"), [0]),
        c(2, trK("Zahnarzt anrufen"), [1, 2]),
        c(2, trK("Bericht abschicken"), [0]),
        c(3, trK("Geschenk für Lena"), [1]),
      ],
    },
  },
  {
    id: 'builtin:moving',
    name: trK("Umzug"),
    category: 'persoenlich',
    summary: trK("Alles für den Umzug – von der Kündigung bis zur Ummeldung"),
    description:
      trK("Die Umzugs-Checkliste als Board: Was Wochen vorher, in der letzten Woche, am Umzugstag und danach zu tun ist. Die üblichen Aufgaben sind schon da und werden standardmäßig mit angelegt."),
    tags: [trK("Checkliste"), trK("Zeitplan"), trK("Mit Beispielkarten")],
    color: '#e67700',
    cardsDefault: true,
    data: {
      columns: cols(trK("6–4 Wochen vorher"), trK("3–1 Wochen vorher"), trK("Umzugstag"), trK("Danach"), trK("Erledigt")),
      labels: [
        { name: trK("Behörde"), color: 'blue' },
        { name: trK("Verträge"), color: 'purple' },
        { name: trK("Packen"), color: 'orange' },
      ],
      automations: [done(4)],
      cards: [
        c(0, trK("Alte Wohnung kündigen"), [1]),
        c(0, trK("Umzugsunternehmen oder Transporter"), [1]),
        c(0, trK("Urlaubstag beantragen"), []),
        c(1, trK("Kartons besorgen und packen"), [2]),
        c(1, trK("Halteverbot beantragen"), [0]),
        c(1, trK("Strom, Internet und Versicherungen ummelden"), [1]),
        c(2, trK("Zählerstände notieren"), [1]),
        c(3, trK("Wohnsitz ummelden (2 Wochen)"), [0]),
        c(3, trK("Nachsendeauftrag"), [0]),
      ],
    },
  },
  {
    id: 'builtin:trip',
    name: trK("Reise planen"),
    category: 'persoenlich',
    summary: trK("Ziele, Buchungen, Packliste und Programm einer Reise"),
    description:
      trK("Für Urlaub, Klassenfahrt oder Teamreise: Ideen sammeln, Buchungen festhalten, Packliste abhaken und ein Programm für unterwegs. Ein Feld für Kosten hilft beim Budget."),
    tags: [trK("Buchungen"), trK("Packliste"), trK("Kosten")],
    color: '#15aabf',
    data: {
      columns: cols(trK("Ideen"), trK("Zu buchen"), trK("Gebucht"), trK("Unterwegs"), trK("Erledigt")),
      labels: [
        { name: trK("Unterkunft"), color: 'blue' },
        { name: trK("Anreise"), color: 'green' },
        { name: trK("Ausflug"), color: 'orange' },
      ],
      fields: [{ name: trK("Kosten"), type: 'currency', showOnCard: true }],
      automations: [done(4)],
      cards: [
        c(0, trK("Wanderung zum Wasserfall"), [2]),
        c(1, trK("Zugtickets"), [1]),
        c(1, trK("Mietwagen"), [1]),
        c(2, trK("Ferienwohnung"), [0]),
        c(3, trK("Packliste"), [], { checklist: [trK("Ausweis"), trK("Ladegeräte"), trK("Regenjacke"), trK("Reiseapotheke"), 'Snacks'] }),
      ],
    },
  },
  {
    id: 'builtin:household',
    name: trK("Haushalt & Familie"),
    category: 'persoenlich',
    summary: trK("Wer macht was zu Hause – mit wiederkehrenden Aufgaben"),
    description:
      trK("Verteilt Aufgaben fair in Familie oder WG: Diese Woche, In Arbeit, Erledigt. Labels für Bereiche und wiederkehrende Karten für Müll, Einkauf oder Rasenmähen machen den Alltag leichter."),
    tags: [trK("Familie & WG"), trK("Wiederkehrend")],
    color: '#40c057',
    data: {
      columns: cols(trK("Diese Woche"), trK("In Arbeit"), trK("Erledigt")),
      labels: [
        { name: trK("Küche"), color: 'orange' },
        { name: trK("Garten"), color: 'green' },
        { name: trK("Einkauf"), color: 'yellow' },
        { name: trK("Termine"), color: 'blue' },
      ],
      automations: [done(2)],
      cards: [
        c(0, trK("Müll rausbringen"), [0], { recurrence: { freq: 'weekly', interval: 1, basis: 'completion' } }),
        c(0, trK("Wocheneinkauf"), [2], { checklist: [trK("Milch"), trK("Brot"), trK("Obst"), trK("Gemüse")], recurrence: { freq: 'weekly', interval: 1, basis: 'completion' } }),
        c(0, trK("Elternabend Donnerstag"), [3]),
        c(1, trK("Rasen mähen"), [1]),
        c(2, trK("Fahrrad reparieren"), []),
      ],
    },
  },
  TAX_RETURN_TEMPLATE,
];

/** „Leer starten“: drei Spalten, keine Labels, keine Regeln */
export const EMPTY_TEMPLATE: BuiltinTemplate = {
  id: 'builtin:empty',
  name: trK("Leeres Board"),
  category: 'projekte',
  summary: trK("Drei Spalten, keine Regeln – alles Weitere legst du selbst fest"),
  description: trK("Ein ruhiger Start ohne Vorgaben: drei Spalten zum Umbenennen, keine Labels und keine Automationen."),
  tags: [trK("3 Spalten")],
  color: '#868e96',
  data: { columns: cols(trK("Zu erledigen"), trK("In Arbeit"), trK("Erledigt")), labels: [] },
};
