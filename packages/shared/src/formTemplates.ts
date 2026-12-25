import { trK } from './locale.js';
/*
 * Formularvorlagen (U01). Verweise auf Boardinhalte als Namen: „label:Druck“, „field:Wunschtermin“.
 * Der Server löst sie beim Anlegen auf und legt fehlende Labels/Felder an (im Dialog angekündigt).
 * Die Zielspalte wählt die Person beim Anlegen.
 */
import type { FieldType, LabelColor } from './types.js';
import type { FormDefinition } from './forms.js';

export interface FormTemplate {
  key: string;
  name: string;
  summary: string;
  needs: { labels: { name: string; color: LabelColor }[]; fields: { name: string; type: FieldType }[] };
  definition: Omit<FormDefinition, 'mapping'> & { mapping: Omit<FormDefinition['mapping'], 'columnId' | 'columnConfirmed'> };
}

const yes = (id: string) => ({ mode: 'all' as const, items: [{ q: id, op: 'eq' as const, value: true }] });
const is = (q: string, value: string) => ({ mode: 'all' as const, items: [{ q, op: 'eq' as const, value }] });
/** Beide Bedingungen (Zuordnungsregeln greifen nur einzeln – die erste passende zählt, darum Kombinationen zuerst) */
type Atoms = { mode: 'all'; items: { q: string; op: 'eq'; value: string | boolean }[] };
const both = (a: Atoms, b: Atoms) => ({ mode: 'all' as const, items: [...a.items, ...b.items] });
const add = (...names: string[]) => ({ mode: 'add' as const, ids: names.map((n) => `label:${n}`) });

const baseMapping = {
  placement: 'bottom' as const,
  description: { mode: 'summary' as const, questionIds: null },
  fields: [],
  start: null,
  due: null,
  labelIds: [],
  priority: 0,
  assigneeIds: [],
  coverQ: null,
  cardTemplateId: null,
  contactQ: 'email' as string | null,
};

const contact = [
  { kind: 'question' as const, id: 'name', type: 'text' as const, label: trK("Dein Name"), required: true, maxLength: 120 },
  { kind: 'question' as const, id: 'email', type: 'email' as const, label: trK("E-Mail-Adresse für Rückfragen"), required: true },
];

export const FORM_TEMPLATES: FormTemplate[] = [
  {
    key: 'anfrage',
    name: trK("Allgemeine Anfrage"),
    summary: trK("Anliegen, Beschreibung und Kontakt – für jede Art von Anfrage"),
    needs: { labels: [], fields: [] },
    definition: {
      schemaVersion: 1,
      title: trK("Anfrage"),
      intro: trK("Schreib uns kurz, worum es geht. Wir melden uns so bald wie möglich."),
      pages: [
        {
          id: 'p1',
          title: trK("Dein Anliegen"),
          items: [
            { kind: 'question', id: 'betreff', type: 'text', label: trK("Worum geht es?"), required: true, maxLength: 150, placeholder: trK("z. B. Frage zur Anmeldung") },
            { kind: 'question', id: 'text', type: 'longtext', label: trK("Beschreibung"), required: true, maxLength: 5000 },
            {
              kind: 'question',
              id: 'dringend',
              type: 'yesno',
              label: trK("Ist es dringend?"),
              help: trK("Dringend heißt: Es muss in den nächsten zwei Tagen erledigt sein."),
            },
            ...contact,
          ],
        },
      ],
      mapping: { ...baseMapping, title: '{{q:betreff}}', due: { days: 7 } },
      routes: [{ id: 'r1', name: trK("Dringend"), when: yes('dringend'), priority: 3, dueDays: 2 }],
      confirmation: { text: trK("Danke, deine Anfrage ist bei uns eingegangen."), expectation: trK("Wir antworten in der Regel innerhalb einer Woche.") },
      tests: [{ id: 't1', name: trK("Normale Anfrage"), answers: { betreff: trK("Frage zum Kurs"), text: trK("Wann beginnt der Kurs?"), dringend: false, name: trK("Alex Beispiel"), email: 'alex@example.org' } }],
    },
  },
  {
    key: 'gestaltung',
    name: trK("Gestaltungsauftrag"),
    summary: trK("Flyer, Plakat, Social Media – mit Auflage nur bei Druck und Motivdateien"),
    needs: { labels: [{ name: trK("Druck"), color: 'orange' }, { name: 'Digital', color: 'blue' }], fields: [{ name: trK("Wunschtermin"), type: 'date' }] },
    definition: {
      schemaVersion: 1,
      title: trK("Neuer Gestaltungsauftrag"),
      intro: trK("Beschreib, was gestaltet werden soll. Je genauer, desto schneller geht es."),
      pages: [
        {
          id: 'p1',
          title: trK("Auftrag"),
          items: [
            { kind: 'question', id: 'titel', type: 'text', label: trK("Titel des Auftrags"), required: true, maxLength: 120, placeholder: trK("z. B. Flyer Sommerfest") },
            {
              kind: 'question',
              id: 'leistung',
              type: 'choice',
              label: trK("Welche Leistung wird benötigt?"),
              required: true,
              display: 'radio',
              options: [
                { id: 'druck', label: trK("Druckprodukt") },
                { id: 'digital', label: 'Digital' },
                { id: 'beratung', label: trK("Beratung") },
              ],
            },
            {
              kind: 'question',
              id: 'format',
              type: 'choice',
              label: 'Format',
              visibleIf: is('leistung', 'druck'),
              requiredIf: is('leistung', 'druck'),
              options: [
                { id: 'a4', label: 'A4' },
                { id: 'a5', label: 'A5' },
                { id: 'a3', label: trK("A3 (Plakat)") },
                { id: 'din-lang', label: 'DIN lang' },
              ],
            },
            { kind: 'question', id: 'auflage', type: 'number', label: trK("Auflage"), unit: trK("Stück"), decimals: 0, min: 1, max: 100000, visibleIf: is('leistung', 'druck'), requiredIf: is('leistung', 'druck') },
            {
              kind: 'question',
              id: 'kanal',
              type: 'multichoice',
              label: trK("Kanäle"),
              visibleIf: is('leistung', 'digital'),
              requiredIf: is('leistung', 'digital'),
              options: [
                { id: 'web', label: 'Website' },
                { id: 'insta', label: 'Instagram' },
                { id: 'mail', label: 'Newsletter' },
              ],
            },
            { kind: 'question', id: 'beschreibung', type: 'longtext', label: trK("Inhalt und Wünsche"), required: true },
            { kind: 'question', id: 'termin', type: 'date', label: trK("Wunschtermin"), help: trK("Bis wann brauchst du das Ergebnis? Das ist ein Wunsch, keine feste Zusage.") },
            { kind: 'question', id: 'dateien', type: 'file', label: trK("Texte, Logos oder Bilder"), maxFiles: 5, maxSizeMb: 10, accept: ['image', 'pdf', 'text'] },
            ...contact,
          ],
        },
      ],
      mapping: { ...baseMapping, title: '{{q:titel}}', fields: [{ fieldId: 'field:Wunschtermin', q: 'termin' }], coverQ: 'dateien' },
      routes: [
        { id: 'r1', name: trK("Druck"), when: is('leistung', 'druck'), labels: { mode: 'add', ids: ['label:Druck'] } },
        { id: 'r2', name: 'Digital', when: is('leistung', 'digital'), labels: { mode: 'add', ids: ['label:Digital'] } },
      ],
      confirmation: { text: trK("Danke, dein Auftrag ist eingegangen."), expectation: trK("Wir melden uns mit einer ersten Einschätzung.") },
      tests: [
        {
          id: 't1',
          name: trK("Flyer"),
          answers: { titel: trK("Flyer Sommerfest"), leistung: 'druck', format: 'a5', auflage: 500, beschreibung: trK("Bunt und fröhlich"), name: trK("Alex Beispiel"), email: 'alex@example.org' },
        },
      ],
    },
  },
  {
    key: 'veranstaltung',
    name: trK("Veranstaltungsbedarf"),
    summary: trK("Druck, Technik mit mehreren Positionen und Summe, oder Sonstiges"),
    needs: { labels: [{ name: trK("Druck"), color: 'orange' }, { name: trK("Technik"), color: 'sky' }], fields: [{ name: trK("Gesamtbetrag"), type: 'currency' }] },
    definition: {
      schemaVersion: 1,
      title: trK("Bedarf für eine Veranstaltung"),
      intro: trK("Was braucht ihr für eure Veranstaltung? Je nach Bedarf fragen wir die passenden Angaben ab."),
      pages: [
        {
          id: 'p1',
          title: trK("Veranstaltung"),
          items: [
            { kind: 'question', id: 'veranstaltung', type: 'text', label: trK("Veranstaltung"), required: true, maxLength: 120 },
            { kind: 'question', id: 'datum', type: 'date', label: trK("Datum der Veranstaltung"), required: true },
            {
              kind: 'question',
              id: 'bedarf',
              type: 'choice',
              label: trK("Bedarf"),
              required: true,
              display: 'radio',
              options: [
                { id: 'druck', label: trK("Druck") },
                { id: 'technik', label: trK("Technik") },
                { id: 'sonst', label: trK("Sonstiges") },
              ],
            },
          ],
        },
        {
          id: 'p2',
          title: trK("Druck"),
          visibleIf: is('bedarf', 'druck'),
          items: [
            {
              kind: 'question',
              id: 'format',
              type: 'choice',
              label: 'Format',
              required: true,
              options: [
                { id: 'a4', label: 'A4' },
                { id: 'a3', label: 'A3' },
                { id: 'banner', label: trK("Banner") },
              ],
            },
            { kind: 'question', id: 'auflage', type: 'number', label: trK("Auflage"), unit: trK("Stück"), decimals: 0, min: 1, required: true },
            { kind: 'question', id: 'motiv', type: 'file', label: trK("Motivdatei"), required: true, maxFiles: 3, maxSizeMb: 10, accept: ['image', 'pdf'] },
          ],
        },
        {
          id: 'p3',
          title: trK("Technik"),
          visibleIf: is('bedarf', 'technik'),
          items: [
            {
              kind: 'section',
              id: 'positionen',
              title: trK("Positionen"),
              help: trK("Eine Zeile je Gerät oder Leistung."),
              repeat: { min: 1, max: 20, itemLabel: 'Position' },
              items: [
                { kind: 'question', id: 'bez', type: 'text', label: trK("Bezeichnung"), required: true, maxLength: 120 },
                { kind: 'question', id: 'menge', type: 'number', label: trK("Menge"), decimals: 0, min: 1, required: true },
                { kind: 'question', id: 'preis', type: 'currency', label: trK("Einzelpreis"), min: 0 },
                {
                  kind: 'question',
                  id: 'zeile',
                  type: 'calc',
                  label: trK("Zeilensumme"),
                  decimals: 2,
                  unit: '€',
                  formula: { k: 'op', op: '*', a: { k: 'ref', q: 'menge' }, b: { k: 'ref', q: 'preis' } },
                },
              ],
            },
            { kind: 'question', id: 'summe', type: 'calc', label: trK("Gesamtsumme"), decimals: 2, unit: '€', formula: { k: 'sum', q: 'zeile' } },
          ],
        },
        {
          id: 'p4',
          title: trK("Sonstiges"),
          visibleIf: is('bedarf', 'sonst'),
          items: [{ kind: 'question', id: 'sonstiges', type: 'longtext', label: trK("Was wird benötigt?"), required: true }],
        },
        { id: 'p5', title: trK("Kontakt"), items: [...contact] },
      ],
      mapping: { ...baseMapping, title: trK("{{q:veranstaltung}} · Bedarf"), start: null, fields: [{ fieldId: 'field:Gesamtbetrag', q: 'summe' }] },
      routes: [
        { id: 'r1', name: trK("Druck"), when: is('bedarf', 'druck'), labels: { mode: 'add', ids: ['label:Druck'] } },
        { id: 'r2', name: trK("Technik"), when: is('bedarf', 'technik'), labels: { mode: 'add', ids: ['label:Technik'] } },
      ],
      confirmation: { text: trK("Danke, euer Bedarf ist eingegangen."), expectation: trK("Wir melden uns, sobald alles geklärt ist.") },
      tests: [
        { id: 't1', name: trK("Sonstiges"), answers: { veranstaltung: trK("Sommerfest"), datum: '2030-07-01', bedarf: 'sonst', sonstiges: trK("Bierbänke"), name: trK("Alex Beispiel"), email: 'alex@example.org' } },
      ],
    },
  },
  {
    key: 'fehler',
    name: trK("Fehlermeldung"),
    summary: trK("Was ist passiert, wie dringend, mit Bildschirmfoto"),
    needs: { labels: [{ name: trK("Fehler"), color: 'red' }], fields: [] },
    definition: {
      schemaVersion: 1,
      title: trK("Fehler melden"),
      intro: trK("Etwas funktioniert nicht? Beschreib kurz, was passiert ist."),
      pages: [
        {
          id: 'p1',
          title: trK("Fehler"),
          items: [
            { kind: 'question', id: 'was', type: 'text', label: trK("Was funktioniert nicht?"), required: true, maxLength: 150 },
            { kind: 'question', id: 'schritte', type: 'longtext', label: trK("Was hast du gemacht, bevor der Fehler auftrat?") },
            {
              kind: 'question',
              id: 'schwere',
              type: 'choice',
              label: trK("Wie stark behindert dich der Fehler?"),
              required: true,
              display: 'radio',
              options: [
                { id: 'gering', label: trK("Kaum – es gibt einen Umweg") },
                { id: 'mittel', label: trK("Spürbar") },
                { id: 'stark', label: trK("Ich kann nicht weiterarbeiten") },
              ],
            },
            { kind: 'question', id: 'foto', type: 'file', label: trK("Bildschirmfoto"), maxFiles: 3, maxSizeMb: 10, accept: ['image'] },
            ...contact,
          ],
        },
      ],
      mapping: { ...baseMapping, title: '{{q:was}}', labelIds: ['label:Fehler'], coverQ: 'foto' },
      routes: [{ id: 'r1', name: trK("Blockiert die Arbeit"), when: is('schwere', 'stark'), priority: 4, dueDays: 1 }],
      confirmation: { text: trK("Danke für deine Meldung."), expectation: trK("Wir kümmern uns darum.") },
      tests: [{ id: 't1', name: trK("Kleiner Fehler"), answers: { was: trK("Knopf reagiert nicht"), schwere: 'gering', name: trK("Alex Beispiel"), email: 'alex@example.org' } }],
    },
  },

  /* ---------- 0.77: Formulare, die mit Board-Vorlagen als Entwurf kommen ---------- */
  {
    key: 'itticket',
    name: trK("IT-Ticket"),
    summary: trK("Hardware, Konto oder Software – Gerät, Beschreibung, Bildschirmfoto, „ich kann nicht arbeiten“"),
    needs: {
      labels: [
        { name: 'Hardware', color: 'gray' },
        { name: trK("Konto"), color: 'blue' },
        { name: 'Software', color: 'green' },
        { name: trK("Dringend"), color: 'red' },
      ],
      fields: [],
    },
    definition: {
      schemaVersion: 1,
      title: trK("IT-Problem melden"),
      intro: trK("Beschreib kurz, was nicht funktioniert. Wir melden uns, sobald jemand das Ticket übernimmt."),
      pages: [
        {
          id: 'p1',
          title: trK("Dein Ticket"),
          items: [
            {
              kind: 'question',
              id: 'art',
              type: 'choice',
              label: trK("Worum geht es?"),
              required: true,
              display: 'radio',
              options: [
                { id: 'hardware', label: trK("Gerät (Laptop, Drucker, Telefon …)") },
                { id: 'konto', label: trK("Konto, Passwort oder Zugang") },
                { id: 'software', label: trK("Programm oder App") },
                { id: 'sonst', label: trK("Etwas anderes") },
              ],
            },
            { kind: 'question', id: 'was', type: 'text', label: trK("Was ist das Problem?"), required: true, maxLength: 150, placeholder: trK("z. B. Drucker im 2. OG druckt nicht") },
            { kind: 'question', id: 'geraet', type: 'text', label: trK("Welches Gerät bzw. welcher Raum?"), maxLength: 120, placeholder: trK("z. B. Laptop Empfang, Raum 2.14") },
            { kind: 'question', id: 'details', type: 'longtext', label: trK("Was ist passiert? Gibt es eine Fehlermeldung?"), maxLength: 5000 },
            {
              kind: 'question',
              id: 'folge',
              type: 'choice',
              label: trK("Wie stark behindert dich das?"),
              required: true,
              display: 'radio',
              options: [
                { id: 'kaum', label: trK("Kaum – es gibt einen Umweg") },
                { id: 'spuerbar', label: trK("Spürbar") },
                { id: 'stopp', label: trK("Ich kann nicht arbeiten") },
              ],
            },
            { kind: 'question', id: 'foto', type: 'file', label: trK("Bildschirmfoto oder Foto"), maxFiles: 3, maxSizeMb: 10, accept: ['image'] },
            ...contact,
          ],
        },
      ],
      mapping: { ...baseMapping, title: '{{q:was}}' },
      routes: [
        // Erst „kann nicht arbeiten“ je Art (dringend + Art), dann die Art allein
        { id: 'r1', name: trK("Gerät – kann nicht arbeiten"), when: both(is('art', 'hardware'), is('folge', 'stopp')), labels: add('Hardware', trK("Dringend")), priority: 4, dueDays: 1 },
        { id: 'r2', name: trK("Konto – kann nicht arbeiten"), when: both(is('art', 'konto'), is('folge', 'stopp')), labels: add(trK("Konto"), trK("Dringend")), priority: 4, dueDays: 1 },
        { id: 'r3', name: trK("Programm – kann nicht arbeiten"), when: both(is('art', 'software'), is('folge', 'stopp')), labels: add('Software', trK("Dringend")), priority: 4, dueDays: 1 },
        { id: 'r4', name: trK("Kann nicht arbeiten"), when: is('folge', 'stopp'), labels: add(trK("Dringend")), priority: 4, dueDays: 1 },
        { id: 'r5', name: trK("Gerät"), when: is('art', 'hardware'), labels: add('Hardware') },
        { id: 'r6', name: trK("Konto"), when: is('art', 'konto'), labels: add(trK("Konto")) },
        { id: 'r7', name: trK("Programm"), when: is('art', 'software'), labels: add('Software') },
      ],
      confirmation: { text: trK("Danke, dein Ticket ist eingegangen."), expectation: trK("Wir melden uns, sobald jemand es übernimmt.") },
      tests: [
        { id: 't1', name: trK("Drucker"), answers: { art: 'hardware', was: trK("Drucker druckt nicht"), geraet: trK("Raum 2.14"), folge: 'spuerbar', name: trK("Alex Beispiel"), email: 'alex@example.org' } },
        { id: 't2', name: trK("Gesperrt"), answers: { art: 'konto', was: trK("Konto gesperrt"), folge: 'stopp', name: trK("Alex Beispiel"), email: 'alex@example.org' } },
      ],
    },
  },
  {
    key: 'rueckmeldung',
    name: trK("Fehler oder Wunsch"),
    summary: trK("Fehler melden oder etwas vorschlagen – mit Version und Bildschirmfoto"),
    needs: { labels: [{ name: trK("Fehler"), color: 'red' }, { name: trK("Wunsch"), color: 'sky' }], fields: [{ name: 'Version', type: 'text' }] },
    definition: {
      schemaVersion: 1,
      title: trK("Rückmeldung geben"),
      intro: trK("Etwas funktioniert nicht oder du hast eine Idee? Wir lesen jede Rückmeldung."),
      pages: [
        {
          id: 'p1',
          title: trK("Rückmeldung"),
          items: [
            {
              kind: 'question',
              id: 'art',
              type: 'choice',
              label: trK("Was möchtest du uns sagen?"),
              required: true,
              display: 'radio',
              options: [
                { id: 'fehler', label: trK("Etwas funktioniert nicht") },
                { id: 'wunsch', label: trK("Ich habe einen Wunsch oder eine Idee") },
              ],
            },
            { kind: 'question', id: 'was', type: 'text', label: trK("In einem Satz"), required: true, maxLength: 150 },
            { kind: 'question', id: 'schritte', type: 'longtext', label: trK("Was hast du gemacht, bevor der Fehler auftrat?"), visibleIf: is('art', 'fehler') },
            {
              kind: 'question',
              id: 'schwere',
              type: 'choice',
              label: trK("Wie stark behindert dich der Fehler?"),
              display: 'radio',
              visibleIf: is('art', 'fehler'),
              requiredIf: is('art', 'fehler'),
              options: [
                { id: 'gering', label: trK("Kaum – es gibt einen Umweg") },
                { id: 'mittel', label: trK("Spürbar") },
                { id: 'stark', label: trK("Ich kann nicht weiterarbeiten") },
              ],
            },
            { kind: 'question', id: 'nutzen', type: 'longtext', label: trK("Wobei würde dir das helfen?"), visibleIf: is('art', 'wunsch') },
            { kind: 'question', id: 'version', type: 'text', label: trK("Version oder Seite (falls bekannt)"), maxLength: 60 },
            { kind: 'question', id: 'foto', type: 'file', label: trK("Bildschirmfoto"), maxFiles: 3, maxSizeMb: 10, accept: ['image'] },
            ...contact,
          ],
        },
      ],
      mapping: { ...baseMapping, title: '{{q:was}}', fields: [{ fieldId: 'field:Version', q: 'version' }] },
      routes: [
        { id: 'r1', name: trK("Fehler, blockiert die Arbeit"), when: both(is('art', 'fehler'), is('schwere', 'stark')), labels: add(trK("Fehler")), priority: 4, dueDays: 1 },
        { id: 'r2', name: trK("Fehler"), when: is('art', 'fehler'), labels: add(trK("Fehler")) },
        { id: 'r3', name: trK("Wunsch"), when: is('art', 'wunsch'), labels: add(trK("Wunsch")) },
      ],
      confirmation: { text: trK("Danke für deine Rückmeldung."), expectation: trK("Wir bewerten sie und melden uns bei Rückfragen.") },
      tests: [
        { id: 't1', name: trK("Fehler"), answers: { art: 'fehler', was: trK("Speichern geht nicht"), schwere: 'stark', version: '2.1', name: trK("Alex Beispiel"), email: 'alex@example.org' } },
        { id: 't2', name: trK("Wunsch"), answers: { art: 'wunsch', was: trK("Dunkler Modus"), nutzen: trK("Abends angenehmer"), name: trK("Alex Beispiel"), email: 'alex@example.org' } },
      ],
    },
  },
  {
    key: 'mitgliedsantrag',
    name: trK("Mitgliedsantrag"),
    summary: trK("Mitgliedsart, Anschrift, Einverständnis – ohne Bankdaten"),
    needs: { labels: [{ name: trK("Familie"), color: 'green' }, { name: trK("Jugend"), color: 'yellow' }, { name: trK("Förderer"), color: 'purple' }], fields: [] },
    definition: {
      schemaVersion: 1,
      title: trK("Mitglied werden"),
      intro: trK("Schön, dass du dabei sein möchtest! Beitrag und Zahlungsweise klären wir nach der Aufnahme mit dir."),
      pages: [
        {
          id: 'p1',
          title: trK("Mitgliedschaft"),
          items: [
            {
              kind: 'question',
              id: 'art',
              type: 'choice',
              label: trK("Art der Mitgliedschaft"),
              required: true,
              display: 'radio',
              options: [
                { id: 'einzel', label: trK("Einzelmitglied") },
                { id: 'familie', label: trK("Familie") },
                { id: 'jugend', label: trK("Jugendliche (unter 18)") },
                { id: 'foerderer', label: trK("Fördermitglied") },
              ],
            },
            { kind: 'question', id: 'name', type: 'text', label: trK("Vor- und Nachname"), required: true, maxLength: 120 },
            { kind: 'question', id: 'strasse', type: 'text', label: trK("Straße und Hausnummer"), required: true, maxLength: 120 },
            { kind: 'question', id: 'ort', type: 'text', label: trK("PLZ und Ort"), required: true, maxLength: 80 },
            { kind: 'question', id: 'email', type: 'email', label: trK("E-Mail-Adresse"), required: true },
            { kind: 'question', id: 'telefon', type: 'phone', label: trK("Telefon (freiwillig)") },
            { kind: 'question', id: 'familie', type: 'longtext', label: trK("Weitere Familienmitglieder (Vornamen)"), maxLength: 500, visibleIf: is('art', 'familie') },
            {
              kind: 'question',
              id: 'erziehung',
              type: 'text',
              label: trK("Name einer erziehungsberechtigten Person"),
              maxLength: 120,
              visibleIf: is('art', 'jugend'),
              requiredIf: is('art', 'jugend'),
              help: trK("Bei Jugendlichen unter 18 muss eine erziehungsberechtigte Person zustimmen."),
            },
            { kind: 'question', id: 'interesse', type: 'longtext', label: trK("Wobei möchtest du mitmachen? (freiwillig)"), maxLength: 1000 },
            { kind: 'question', id: 'satzung', type: 'confirm', label: trK("Ich erkenne die Satzung des Vereins an."), required: true },
            { kind: 'question', id: 'datenschutz', type: 'confirm', label: trK("Ich bin einverstanden, dass meine Angaben für die Mitgliederverwaltung gespeichert werden."), required: true },
          ],
        },
      ],
      mapping: { ...baseMapping, title: trK("Neues Mitglied: {{q:name}}") },
      routes: [
        { id: 'r1', name: trK("Familie"), when: is('art', 'familie'), labels: { mode: 'add', ids: ['label:Familie'] } },
        { id: 'r2', name: trK("Jugend"), when: is('art', 'jugend'), labels: { mode: 'add', ids: ['label:Jugend'] } },
        { id: 'r3', name: trK("Förderer"), when: is('art', 'foerderer'), labels: { mode: 'add', ids: ['label:Förderer'] } },
      ],
      confirmation: { text: trK("Danke, dein Antrag ist eingegangen."), expectation: trK("Wir melden uns, sobald wir über die Aufnahme entschieden haben.") },
      tests: [
        {
          id: 't1',
          name: trK("Familie"),
          answers: { art: 'familie', name: trK("Alex Beispiel"), strasse: trK("Hauptstraße 1"), ort: trK("12345 Musterstadt"), email: 'alex@example.org', familie: 'Kim, Jo', satzung: true, datenschutz: true },
        },
      ],
    },
  },
  {
    key: 'beitrag',
    name: trK("Beitrag einreichen (Call for Papers)"),
    summary: trK("Vortrag oder Workshop mit Kurzbeschreibung, Dauer und Technikbedarf"),
    needs: { labels: [{ name: trK("Vortrag"), color: 'blue' }, { name: 'Workshop', color: 'green' }], fields: [{ name: trK("Referent*in"), type: 'text' }] },
    definition: {
      schemaVersion: 1,
      title: trK("Beitrag einreichen"),
      intro: trK("Du möchtest auf unserer Tagung einen Vortrag halten oder einen Workshop anbieten? Wir freuen uns auf deinen Vorschlag."),
      pages: [
        {
          id: 'p1',
          title: trK("Dein Beitrag"),
          items: [
            { kind: 'question', id: 'titel', type: 'text', label: trK("Titel des Beitrags"), required: true, maxLength: 150 },
            {
              kind: 'question',
              id: 'format',
              type: 'choice',
              label: 'Format',
              required: true,
              display: 'radio',
              options: [
                { id: 'vortrag', label: trK("Vortrag") },
                { id: 'workshop', label: 'Workshop' },
                { id: 'sonst', label: trK("Anderes Format") },
              ],
            },
            { kind: 'question', id: 'kurz', type: 'longtext', label: trK("Kurzbeschreibung (für das Programm)"), required: true, maxLength: 1500 },
            {
              kind: 'question',
              id: 'dauer',
              type: 'choice',
              label: trK("Gewünschte Dauer"),
              required: true,
              options: [
                { id: '30', label: trK("30 Minuten") },
                { id: '45', label: trK("45 Minuten") },
                { id: '60', label: trK("60 Minuten") },
                { id: '90', label: trK("90 Minuten") },
              ],
            },
            {
              kind: 'question',
              id: 'technik',
              type: 'multichoice',
              label: trK("Was brauchst du an Technik?"),
              required: true,
              options: [
                { id: 'beamer', label: trK("Beamer / Bildschirm") },
                { id: 'mikro', label: trK("Mikrofon") },
                { id: 'internet', label: 'Internet' },
                { id: 'keine', label: trK("Nichts davon") },
              ],
            },
            { kind: 'question', id: 'technik_sonst', type: 'text', label: trK("Sonstiger Bedarf (Raum, Material …)"), maxLength: 300 },
            { kind: 'question', id: 'organisation', type: 'text', label: trK("Organisation (freiwillig)"), maxLength: 120 },
            ...contact,
          ],
        },
      ],
      mapping: { ...baseMapping, title: '{{q:titel}}', fields: [{ fieldId: 'field:Referent*in', q: 'name' }] },
      routes: [
        { id: 'r1', name: trK("Vortrag"), when: is('format', 'vortrag'), labels: { mode: 'add', ids: ['label:Vortrag'] } },
        { id: 'r2', name: 'Workshop', when: is('format', 'workshop'), labels: { mode: 'add', ids: ['label:Workshop'] } },
      ],
      confirmation: { text: trK("Danke, dein Beitrag ist eingegangen."), expectation: trK("Wir melden uns, sobald das Programm steht.") },
      tests: [
        { id: 't1', name: 'Workshop', answers: { titel: trK("Roboter bauen"), format: 'workshop', kurz: trK("Wir bauen kleine Roboter."), dauer: '90', technik: ['beamer'], name: trK("Alex Beispiel"), email: 'alex@example.org' } },
      ],
    },
  },
  {
    key: 'wettbewerb',
    name: trK("Anmeldung zum Wettbewerb"),
    summary: trK("Team, Schule, Altersstufe und betreuende Lehrkraft – ohne Schülernamen"),
    needs: {
      labels: [
        { name: trK("Unterstufe"), color: 'yellow' },
        { name: trK("Mittelstufe"), color: 'orange' },
        { name: trK("Oberstufe"), color: 'red' },
      ],
      fields: [
        { name: trK("Schule"), type: 'text' },
        { name: trK("Betreuende Lehrkraft"), type: 'text' },
      ],
    },
    definition: {
      schemaVersion: 1,
      title: trK("Team anmelden"),
      intro: trK("Meldet euer Team hier an. Die Anmeldung übernimmt die betreuende Lehrkraft; Namen der Schülerinnen und Schüler brauchen wir jetzt noch nicht."),
      pages: [
        {
          id: 'p1',
          title: trK("Anmeldung"),
          items: [
            { kind: 'question', id: 'team', type: 'text', label: trK("Teamname"), required: true, maxLength: 80 },
            { kind: 'question', id: 'schule', type: 'text', label: trK("Schule und Ort"), required: true, maxLength: 150 },
            {
              kind: 'question',
              id: 'stufe',
              type: 'choice',
              label: trK("Altersstufe"),
              required: true,
              display: 'radio',
              options: [
                { id: 'unter', label: trK("Unterstufe (Klasse 5–7)") },
                { id: 'mittel', label: trK("Mittelstufe (Klasse 8–10)") },
                { id: 'ober', label: trK("Oberstufe (ab Klasse 11)") },
              ],
            },
            { kind: 'question', id: 'anzahl', type: 'number', label: trK("Wie viele sind im Team?"), required: true, decimals: 0, min: 1, max: 10, unit: trK("Personen") },
            { kind: 'question', id: 'idee', type: 'longtext', label: trK("Eure Projektidee (falls schon bekannt)"), maxLength: 2000 },
            { kind: 'question', id: 'name', type: 'text', label: trK("Name der betreuenden Lehrkraft"), required: true, maxLength: 120 },
            { kind: 'question', id: 'email', type: 'email', label: trK("E-Mail-Adresse für Rückfragen"), required: true },
            { kind: 'question', id: 'bedingungen', type: 'confirm', label: trK("Wir haben die Teilnahmebedingungen gelesen."), required: true },
          ],
        },
      ],
      mapping: {
        ...baseMapping,
        title: '{{q:team}}',
        fields: [
          { fieldId: 'field:Schule', q: 'schule' },
          { fieldId: 'field:Betreuende Lehrkraft', q: 'name' },
        ],
      },
      routes: [
        { id: 'r1', name: trK("Unterstufe"), when: is('stufe', 'unter'), labels: { mode: 'add', ids: ['label:Unterstufe'] } },
        { id: 'r2', name: trK("Mittelstufe"), when: is('stufe', 'mittel'), labels: { mode: 'add', ids: ['label:Mittelstufe'] } },
        { id: 'r3', name: trK("Oberstufe"), when: is('stufe', 'ober'), labels: { mode: 'add', ids: ['label:Oberstufe'] } },
      ],
      confirmation: { text: trK("Danke, euer Team ist angemeldet."), expectation: trK("Ihr bekommt die nächsten Schritte per E-Mail.") },
      tests: [
        { id: 't1', name: trK("Mittelstufe"), answers: { team: trK("Die Tüftler"), schule: 'Realschule Musterstadt', stufe: 'mittel', anzahl: 3, name: trK("Frau Beispiel"), email: 'lehrkraft@example.org', bedingungen: true } },
      ],
    },
  },
  {
    key: 'bestellung',
    name: trK("Bestellung"),
    summary: trK("Was, wie viel, bis wann – Abholung oder Versand, Eilt-Kennzeichen"),
    needs: {
      labels: [
        { name: 'Express', color: 'red' },
        { name: trK("Abholung"), color: 'blue' },
        { name: trK("Versand"), color: 'green' },
      ],
      fields: [
        { name: trK("Kunde"), type: 'text' },
        { name: trK("Menge"), type: 'number' },
        { name: trK("Liefertermin"), type: 'date' },
      ],
    },
    definition: {
      schemaVersion: 1,
      title: trK("Bestellung aufgeben"),
      intro: trK("Sag uns, was du brauchst. Wir bestätigen die Bestellung, bevor wir loslegen."),
      pages: [
        {
          id: 'p1',
          title: trK("Bestellung"),
          items: [
            { kind: 'question', id: 'artikel', type: 'text', label: trK("Was möchtest du bestellen?"), required: true, maxLength: 150 },
            { kind: 'question', id: 'menge', type: 'number', label: trK("Menge"), required: true, decimals: 0, min: 1, max: 100000, unit: trK("Stück") },
            { kind: 'question', id: 'details', type: 'longtext', label: trK("Details (Farbe, Größe, Ausführung …)"), maxLength: 3000 },
            { kind: 'question', id: 'termin', type: 'date', label: trK("Wunschtermin"), help: trK("Den verbindlichen Liefertermin bestätigen wir dir.") },
            {
              kind: 'question',
              id: 'lieferung',
              type: 'choice',
              label: trK("Abholung oder Versand?"),
              required: true,
              display: 'radio',
              options: [
                { id: 'abholung', label: trK("Ich hole ab") },
                { id: 'versand', label: trK("Bitte schicken") },
              ],
            },
            { kind: 'question', id: 'adresse', type: 'longtext', label: trK("Lieferadresse"), maxLength: 500, visibleIf: is('lieferung', 'versand'), requiredIf: is('lieferung', 'versand') },
            { kind: 'question', id: 'eilt', type: 'yesno', label: trK("Eilt es?") },
            { kind: 'question', id: 'kunde', type: 'text', label: trK("Name oder Organisation"), required: true, maxLength: 120 },
            { kind: 'question', id: 'email', type: 'email', label: trK("E-Mail-Adresse für Rückfragen"), required: true },
            { kind: 'question', id: 'telefon', type: 'phone', label: trK("Telefon (freiwillig)") },
          ],
        },
      ],
      mapping: {
        ...baseMapping,
        title: '{{q:artikel}}',
        fields: [
          { fieldId: 'field:Kunde', q: 'kunde' },
          { fieldId: 'field:Menge', q: 'menge' },
          { fieldId: 'field:Liefertermin', q: 'termin' },
        ],
      },
      routes: [
        { id: 'r1', name: trK("Eilt, Abholung"), when: both(yes('eilt'), is('lieferung', 'abholung')), labels: add('Express', trK("Abholung")), priority: 3 },
        { id: 'r2', name: trK("Eilt, Versand"), when: both(yes('eilt'), is('lieferung', 'versand')), labels: add('Express', trK("Versand")), priority: 3 },
        { id: 'r3', name: trK("Abholung"), when: is('lieferung', 'abholung'), labels: add(trK("Abholung")) },
        { id: 'r4', name: trK("Versand"), when: is('lieferung', 'versand'), labels: add(trK("Versand")) },
      ],
      confirmation: { text: trK("Danke, deine Bestellung ist eingegangen."), expectation: trK("Wir bestätigen sie dir mit Liefertermin.") },
      tests: [
        { id: 't1', name: trK("Versand"), answers: { artikel: trK("Vereins-T-Shirt"), menge: 20, lieferung: 'versand', adresse: trK("Hauptstraße 1, 12345 Musterstadt"), eilt: true, kunde: trK("Sportverein"), email: 'alex@example.org' } },
      ],
    },
  },
  {
    key: 'druckauftrag',
    name: trK("Druckauftrag"),
    summary: trK("Produkt, Endformat, Auflage, Papier, Liefertermin und Druckdaten"),
    needs: {
      labels: [
        { name: trK("Flyer"), color: 'blue' },
        { name: trK("Plakat"), color: 'orange' },
        { name: trK("Broschüre"), color: 'purple' },
        { name: trK("Eilauftrag"), color: 'red' },
      ],
      fields: [
        { name: trK("Auflage"), type: 'number' },
        { name: trK("Endformat"), type: 'text' },
        { name: trK("Material / Papier"), type: 'text' },
      ],
    },
    definition: {
      schemaVersion: 1,
      title: trK("Druckauftrag"),
      intro: trK("Was soll gedruckt werden? Druckfertige Dateien kannst du gleich mitschicken."),
      pages: [
        {
          id: 'p1',
          title: trK("Auftrag"),
          items: [
            { kind: 'question', id: 'titel', type: 'text', label: trK("Titel"), required: true, maxLength: 120, placeholder: trK("z. B. Flyer Herbstprogramm") },
            {
              kind: 'question',
              id: 'produkt',
              type: 'choice',
              label: trK("Produkt"),
              required: true,
              display: 'radio',
              options: [
                { id: 'flyer', label: trK("Flyer") },
                { id: 'plakat', label: trK("Plakat") },
                { id: 'broschuere', label: trK("Broschüre") },
                { id: 'sonst', label: trK("Etwas anderes") },
              ],
            },
            { kind: 'question', id: 'endformat', type: 'text', label: trK("Endformat"), required: true, maxLength: 60, placeholder: 'z. B. A5, DIN lang, 50 × 70 cm' },
            { kind: 'question', id: 'seiten', type: 'number', label: trK("Seitenzahl"), decimals: 0, min: 4, max: 500, visibleIf: is('produkt', 'broschuere'), requiredIf: is('produkt', 'broschuere') },
            { kind: 'question', id: 'auflage', type: 'number', label: trK("Auflage"), required: true, decimals: 0, min: 1, max: 1000000, unit: trK("Stück") },
            { kind: 'question', id: 'papier', type: 'text', label: trK("Papier (falls bekannt)"), maxLength: 100, placeholder: trK("z. B. 135 g Bilderdruck matt") },
            { kind: 'question', id: 'termin', type: 'date', label: trK("Liefertermin"), required: true },
            { kind: 'question', id: 'adresse', type: 'longtext', label: trK("Lieferadresse"), maxLength: 500 },
            { kind: 'question', id: 'eilt', type: 'yesno', label: trK("Ist es ein Eilauftrag?") },
            { kind: 'question', id: 'dateien', type: 'file', label: trK("Druckdaten (PDF) oder Entwürfe"), maxFiles: 5, maxSizeMb: 10, accept: ['pdf', 'image'] },
            ...contact,
          ],
        },
      ],
      mapping: {
        ...baseMapping,
        title: '{{q:titel}}',
        due: { q: 'termin' },
        fields: [
          { fieldId: 'field:Auflage', q: 'auflage' },
          { fieldId: 'field:Endformat', q: 'endformat' },
          { fieldId: 'field:Material / Papier', q: 'papier' },
        ],
      },
      routes: [
        { id: 'r1', name: trK("Flyer, Eilauftrag"), when: both(is('produkt', 'flyer'), yes('eilt')), labels: add(trK("Flyer"), trK("Eilauftrag")), priority: 3 },
        { id: 'r2', name: trK("Plakat, Eilauftrag"), when: both(is('produkt', 'plakat'), yes('eilt')), labels: add(trK("Plakat"), trK("Eilauftrag")), priority: 3 },
        { id: 'r3', name: trK("Broschüre, Eilauftrag"), when: both(is('produkt', 'broschuere'), yes('eilt')), labels: add(trK("Broschüre"), trK("Eilauftrag")), priority: 3 },
        { id: 'r4', name: trK("Eilauftrag"), when: yes('eilt'), labels: add(trK("Eilauftrag")), priority: 3 },
        { id: 'r5', name: trK("Flyer"), when: is('produkt', 'flyer'), labels: add(trK("Flyer")) },
        { id: 'r6', name: trK("Plakat"), when: is('produkt', 'plakat'), labels: add(trK("Plakat")) },
        { id: 'r7', name: trK("Broschüre"), when: is('produkt', 'broschuere'), labels: add(trK("Broschüre")) },
      ],
      confirmation: { text: trK("Danke, dein Druckauftrag ist eingegangen."), expectation: trK("Wir prüfen die Daten und melden uns vor der Druckfreigabe.") },
      tests: [
        { id: 't1', name: trK("Flyer"), answers: { titel: trK("Flyer Herbst"), produkt: 'flyer', endformat: 'A5', auflage: 1000, termin: '2030-10-01', name: trK("Alex Beispiel"), email: 'alex@example.org' } },
      ],
    },
  },
  {
    key: 'themenvorschlag',
    name: trK("Thema oder Beitrag vorschlagen"),
    summary: trK("Für Redaktion und Newsletter – Thema, Inhalt, Anlass, Bilder"),
    needs: { labels: [], fields: [] },
    definition: {
      schemaVersion: 1,
      title: trK("Thema vorschlagen"),
      intro: trK("Ihr habt etwas zu berichten – eine Veranstaltung, ein Projekt, eine Neuigkeit? Schickt uns euren Vorschlag."),
      pages: [
        {
          id: 'p1',
          title: trK("Dein Vorschlag"),
          items: [
            { kind: 'question', id: 'thema', type: 'text', label: trK("Thema"), required: true, maxLength: 150 },
            { kind: 'question', id: 'inhalt', type: 'longtext', label: trK("Worum geht es? (gern auch ein fertiger Text)"), required: true, maxLength: 8000 },
            { kind: 'question', id: 'anlass', type: 'date', label: trK("Gibt es einen Termin oder Anlass?"), help: trK("z. B. das Datum der Veranstaltung") },
            { kind: 'question', id: 'link', type: 'url', label: trK("Weiterführender Link (freiwillig)") },
            { kind: 'question', id: 'bilder', type: 'file', label: trK("Bilder"), maxFiles: 5, maxSizeMb: 10, accept: ['image'], help: trK("Bitte nur Bilder, an denen ihr die Rechte habt.") },
            { kind: 'question', id: 'rechte', type: 'confirm', label: trK("Wir dürfen Text und Bilder veröffentlichen."), requiredIf: { mode: 'all', items: [{ q: 'bilder', op: 'answered' as const }] } },
            ...contact,
          ],
        },
      ],
      mapping: { ...baseMapping, title: '{{q:thema}}', coverQ: 'bilder' },
      routes: [],
      confirmation: { text: trK("Danke für deinen Vorschlag."), expectation: trK("Wir melden uns, wenn wir ihn einplanen.") },
      tests: [{ id: 't1', name: trK("Ohne Bilder"), answers: { thema: trK("Sommerfest war toll"), inhalt: trK("200 Gäste kamen."), name: trK("Alex Beispiel"), email: 'alex@example.org' } }],
    },
  },
  {
    key: 'rechnung',
    name: trK("Rechnung einreichen"),
    summary: trK("Eingangsrechnung mit Lieferant, Betrag, Fälligkeit, Skonto und Datei"),
    needs: {
      labels: [{ name: trK("Dringend"), color: 'red' }],
      fields: [
        { name: trK("Rechnungsnr."), type: 'text' },
        { name: trK("Lieferant"), type: 'text' },
        { name: trK("Betrag"), type: 'currency' },
        { name: trK("Skonto bis"), type: 'date' },
        { name: trK("Kostenstelle"), type: 'text' },
      ],
    },
    definition: {
      schemaVersion: 1,
      title: trK("Rechnung einreichen"),
      intro: trK("Reich hier Rechnungen ein, die bezahlt werden sollen. Bitte die Rechnung als PDF oder Foto anhängen."),
      pages: [
        {
          id: 'p1',
          title: trK("Rechnung"),
          items: [
            { kind: 'question', id: 'lieferant', type: 'text', label: trK("Lieferant oder Firma"), required: true, maxLength: 120 },
            { kind: 'question', id: 'rechnungsnr', type: 'text', label: trK("Rechnungsnummer"), maxLength: 60 },
            { kind: 'question', id: 'betrag', type: 'currency', label: trK("Betrag (brutto)"), required: true, min: 0, max: 1000000 },
            { kind: 'question', id: 'faellig', type: 'date', label: trK("Zahlbar bis"), help: trK("Steht meist unten auf der Rechnung („zahlbar bis“ oder „Zahlungsziel“).") },
            { kind: 'question', id: 'skonto', type: 'date', label: trK("Skonto bis (falls angeboten)") },
            { kind: 'question', id: 'kostenstelle', type: 'text', label: trK("Wofür? (Projekt, Bereich oder Kostenstelle)"), maxLength: 80 },
            { kind: 'question', id: 'datei', type: 'file', label: trK("Rechnung"), required: true, maxFiles: 3, maxSizeMb: 10, accept: ['pdf', 'image'] },
            { kind: 'question', id: 'hinweis', type: 'longtext', label: trK("Hinweis für die Buchhaltung"), maxLength: 2000 },
            { kind: 'question', id: 'eilt', type: 'yesno', label: trK("Eilt die Zahlung (z. B. Mahnung, Sperre droht)?") },
            ...contact,
          ],
        },
      ],
      mapping: {
        ...baseMapping,
        title: '{{q:lieferant}}',
        due: { q: 'faellig' },
        fields: [
          { fieldId: 'field:Rechnungsnr.', q: 'rechnungsnr' },
          { fieldId: 'field:Lieferant', q: 'lieferant' },
          { fieldId: 'field:Betrag', q: 'betrag' },
          { fieldId: 'field:Skonto bis', q: 'skonto' },
          { fieldId: 'field:Kostenstelle', q: 'kostenstelle' },
        ],
      },
      routes: [{ id: 'r1', name: trK("Eilt"), when: yes('eilt'), labels: add(trK("Dringend")), priority: 3 }],
      confirmation: { text: trK("Danke, die Rechnung ist eingegangen."), expectation: trK("Sie wird sachlich geprüft und freigegeben, bevor sie bezahlt wird.") },
      tests: [{ id: 't1', name: trK("Rechnung mit Skonto"), answers: { lieferant: trK("Druckerei Müller"), rechnungsnr: '2026-1187', betrag: 1450, skonto: '2030-03-10', eilt: false, name: trK("Alex Beispiel"), email: 'alex@example.org' } }],
    },
  },
  {
    key: 'auslage',
    name: trK("Auslage einreichen"),
    summary: trK("Auslagen und Fahrtkosten erstatten lassen – mit Beleg oder Kilometern"),
    needs: {
      labels: [
        { name: trK("Reisekosten"), color: 'blue' },
        { name: trK("Bewirtung"), color: 'orange' },
        { name: 'Material', color: 'green' },
      ],
      fields: [
        { name: trK("Betrag"), type: 'currency' },
        { name: trK("Kilometer"), type: 'number' },
        { name: trK("Anlass"), type: 'text' },
        { name: trK("Kostenstelle"), type: 'text' },
      ],
    },
    definition: {
      schemaVersion: 1,
      title: trK("Auslage einreichen"),
      intro: trK("Du hast etwas vorgestreckt oder bist für uns gefahren? Reich es hier ein – mit Beleg, bei Fahrten mit den Kilometern."),
      pages: [
        {
          id: 'p1',
          title: trK("Auslage"),
          items: [
            { kind: 'question', id: 'anlass', type: 'text', label: trK("Wofür?"), required: true, maxLength: 120, placeholder: trK("z. B. Material für die Kindergruppe") },
            {
              kind: 'question',
              id: 'art',
              type: 'choice',
              label: trK("Art"),
              required: true,
              display: 'radio',
              options: [
                { id: 'fahrt', label: trK("Fahrt mit dem eigenen Auto") },
                { id: 'bewirtung', label: trK("Bewirtung") },
                { id: 'material', label: trK("Material oder Einkauf") },
                { id: 'sonst', label: trK("Etwas anderes") },
              ],
            },
            { kind: 'question', id: 'km', type: 'number', label: trK("Gefahrene Kilometer (hin und zurück)"), decimals: 0, min: 1, max: 5000, unit: 'km', visibleIf: is('art', 'fahrt'), requiredIf: is('art', 'fahrt') },
            { kind: 'question', id: 'strecke', type: 'text', label: trK("Strecke"), maxLength: 150, placeholder: trK("z. B. Musterstadt – Landeshauptstadt"), visibleIf: is('art', 'fahrt') },
            { kind: 'question', id: 'betrag', type: 'currency', label: trK("Betrag laut Beleg"), min: 0, max: 100000, requiredIf: { mode: 'all', items: [{ q: 'art', op: 'neq', value: 'fahrt' }] } },
            { kind: 'question', id: 'beleg', type: 'file', label: trK("Beleg (Foto oder PDF)"), maxFiles: 5, maxSizeMb: 10, accept: ['image', 'pdf'], requiredIf: { mode: 'all', items: [{ q: 'art', op: 'neq', value: 'fahrt' }] } },
            { kind: 'question', id: 'kostenstelle', type: 'text', label: trK("Projekt oder Bereich (falls bekannt)"), maxLength: 80 },
            ...contact,
          ],
        },
      ],
      mapping: {
        ...baseMapping,
        title: '{{q:anlass}} – {{q:name}}',
        fields: [
          { fieldId: 'field:Betrag', q: 'betrag' },
          { fieldId: 'field:Kilometer', q: 'km' },
          { fieldId: 'field:Anlass', q: 'anlass' },
          { fieldId: 'field:Kostenstelle', q: 'kostenstelle' },
        ],
      },
      routes: [
        { id: 'r1', name: trK("Fahrt"), when: is('art', 'fahrt'), labels: add(trK("Reisekosten")) },
        { id: 'r2', name: trK("Bewirtung"), when: is('art', 'bewirtung'), labels: add(trK("Bewirtung")) },
        { id: 'r3', name: 'Material', when: is('art', 'material'), labels: add('Material') },
      ],
      confirmation: { text: trK("Danke, deine Auslage ist eingegangen."), expectation: trK("Nach der Freigabe überweisen wir den Betrag auf dein bekanntes Konto.") },
      tests: [
        { id: 't1', name: trK("Fahrt"), answers: { anlass: trK("Landesverbandstreffen"), art: 'fahrt', km: 148, name: trK("Alex Beispiel"), email: 'alex@example.org' } },
        { id: 't2', name: 'Material', answers: { anlass: trK("Bastelmaterial"), art: 'material', betrag: 23.5, name: trK("Alex Beispiel"), email: 'alex@example.org' } },
      ],
    },
  },
];

/** Leeres Formular: eine Seite, eine Frage, Titel aus der Frage */
export function blankFormDefinition(): FormTemplate['definition'] {
  return {
    schemaVersion: 1,
    title: trK("Neues Formular"),
    intro: '',
    pages: [{ id: 'p1', title: trK("Seite 1"), items: [{ kind: 'question', id: 'titel', type: 'text', label: trK("Worum geht es?"), required: true, maxLength: 150 }] }],
    mapping: { ...baseMapping, title: '{{q:titel}}', contactQ: null },
    routes: [],
    confirmation: { text: trK("Danke, deine Angaben sind eingegangen.") },
    tests: [],
  };
}
