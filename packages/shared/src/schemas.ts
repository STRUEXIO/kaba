import { trK } from './locale.js';
import { z } from 'zod';
import { SYMBOL_IDS } from './symbols.js';
import { DATE_RANGE_TEXT, plausibleDate } from './dates.js';
import { HOLIDAY_REGIONS, type HolidayRegion } from './holidays.js';
import { isEmptyCommentBody, MAX_COMMENT_ATTACHMENTS } from './commentContent.js';
import { FIELD_TYPES, LABEL_COLORS, ROLES } from './types.js';
import { DASH_DAYS, DIST_BY, MAX_ROWS, MAX_WIDGETS, safeLink, WIDGET_SIZES } from './dashboard.js';
import { CAL_COLORS, CAL_DATES, CAL_LOOKS, CAL_RANGES, CAL_SHOW } from './dashCalendar.js';
import {
  ATTACHMENT_RELEVANCE,
  CONTEXT_MAX_REFS,
  CONTEXT_OUTCOME_MAX,
  CONTEXT_PURPOSE_MAX,
  PARTICIPANT_NAME_MAX,
  PARTICIPANT_ORG_MAX,
  PARTICIPATION_CONTRIBUTION_MAX,
  PARTICIPATION_ROLE_MAX,
  RELATION_KINDS,
} from './context.js';

/**
 * Schema für PATCH: alle Felder optional und OHNE Vorgabewerte. zod 4 wendet Defaults auch in
 * `.partial()` an – ein PATCH mit nur `{ enabled: false }` würde sonst z. B. Bedingungen leeren.
 */
export function patchOf<T extends z.ZodRawShape>(s: z.ZodObject<T>): ReturnType<z.ZodObject<T>['partial']> {
  const shape: Record<string, z.ZodType> = {};
  for (const [k, t] of Object.entries(s.shape)) shape[k] = (t instanceof z.ZodDefault ? (t.unwrap() as z.ZodType) : (t as z.ZodType)).optional();
  return z.object(shape) as unknown as ReturnType<z.ZodObject<T>['partial']>;
}

const holidayRegionSchema = z.enum(HOLIDAY_REGIONS.map(([k]) => k) as [HolidayRegion, ...HolidayRegion[]]);

/** Zeitpunkt mit Jahr 1900–2999 (0.55, siehe `plausibleDate`) */
const isoDateTime = () => z.string().datetime({ offset: true }).refine(plausibleDate, DATE_RANGE_TEXT);
const isoDate = isoDateTime().nullable();

export const createBoardSchema = z.object({
  title: z.string().trim().min(1).max(120),
  /** Team des Boards; leer = ohne Team (Bestand, nur für die anlegende Person sichtbar) */
  teamId: z.string().uuid().nullable().optional(),
  /** Ablage: Bereich und optional Ordner (beides leer = Nicht einsortiert) */
  areaId: z.string().uuid().nullable().optional(),
  folderId: z.string().uuid().nullable().optional(),
  /** „builtin:…“ oder ID einer gespeicherten Vorlage; leer = Einfaches Kanban */
  templateId: z.string().max(64).optional(),
  /** Beispielkarten der Vorlage mit anlegen */
  withCards: z.boolean().optional(),
  /** 0.67: Stichtag der Vorlage (z. B. Launchdatum), JJJJ-MM-TT */
  setupDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(plausibleDate, DATE_RANGE_TEXT).optional(),
});

export const updateBoardSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(5000).nullable().optional(),
  background: z.string().max(40).nullable().optional(),
});

/* ---------- 0.89: Board-Kontext, Beziehungen, Relevanz ---------- */

const purpose = z.string().trim().max(CONTEXT_PURPOSE_MAX).nullable().transform((v) => v || null);
export const contextRefInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('card'), cardId: z.string().uuid(), purpose }).strict(),
  z.object({ kind: z.literal('file'), libraryFileId: z.string().uuid(), purpose }).strict(),
  z
    .object({
      kind: z.literal('link'),
      url: z.string().trim().max(500).refine((u) => /^https:\/\/[^\s/]+[^\s]*$/i.test(u), trK("Nur sichere Adressen mit https://")),
      title: z.string().trim().min(1, trK("Bitte einen Titel angeben")).max(80),
      purpose,
    })
    .strict(),
]);
export const boardContextSchema = z.object({
  description: z.string().max(5000).nullable(),
  outcome: z.string().trim().max(CONTEXT_OUTCOME_MAX).nullable().transform((v) => v || null),
  refs: z
    .array(contextRefInputSchema)
    .max(CONTEXT_MAX_REFS, trK("Höchstens {0} wichtige Bezüge", CONTEXT_MAX_REFS))
    .refine((r) => new Set(r.map((x) => (x.kind === 'card' ? `c${x.cardId}` : x.kind === 'file' ? `f${x.libraryFileId}` : `l${x.url}`))).size === r.length, trK("Jeder Bezug nur einmal")),
  /** Unverfügbare Bezüge, die bleiben sollen (IDs) – ohne Inhalte */
  keepUnavailable: z.array(z.string().uuid()).max(CONTEXT_MAX_REFS).default([]),
  expectedVersion: z.number().int().min(0),
});
export const createRelationSchema = z
  .object({ kind: z.enum(RELATION_KINDS), fromId: z.string().uuid(), toId: z.string().uuid() })
  .refine((r) => r.fromId !== r.toId, trK("Eine Karte kann nicht mit sich selbst verbunden werden."));
export const attachmentRelevanceSchema = z.object({ relevance: z.enum(ATTACHMENT_RELEVANCE).nullable() });

/* 0.90 (K3): Beteiligte ohne Konto – nur Name/Bezeichnung und Organisation, keine Kontaktdaten */
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));
export const participantsEnabledSchema = z.object({ enabled: z.boolean(), confirm: z.boolean().optional() });
export const participantSchema = z.object({ name: z.string().trim().min(1).max(PARTICIPANT_NAME_MAX), organization: optText(PARTICIPANT_ORG_MAX) }).strict();
export const updateParticipantSchema = participantSchema.extend({ expectedVersion: z.number().int().min(0) }).strict();
export const participationSchema = z
  .object({
    participantId: z.string().uuid().nullable(),
    role: z.string().trim().min(1).max(PARTICIPATION_ROLE_MAX),
    contribution: optText(PARTICIPATION_CONTRIBUTION_MAX),
  })
  .strict();
export const updateParticipationSchema = participationSchema.extend({ expectedVersion: z.number().int().min(0) }).strict();

/** 0.51: Spaltenfarbe – Labelfarbe, `brand` oder `#rrggbb` (klein geschrieben gespeichert) */
export const columnColorSchema = z.union([
  z.enum(LABEL_COLORS),
  z.literal('brand'),
  z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, trK("Farbe als HEX-Wert, z. B. #3b5bdb"))
    .transform((v) => v.toLowerCase() as `#${string}`),
]);

export const createColumnSchema = z.object({
  title: z.string().trim().min(1).max(80),
});

export const updateColumnSchema = z.object({
  icon: z.enum(SYMBOL_IDS).nullable().optional(),
  title: z.string().trim().min(1).max(80).optional(),
  wipLimit: z.number().int().min(1).max(999).nullable().optional(),
  entryRule: z.string().trim().max(300).nullable().optional(),
  exitRule: z.string().trim().max(300).nullable().optional(),
  flowStage: z.enum(['backlog', 'active']).nullable().optional(),
  /** Farbe der Spalte: Labelfarbe, `brand` oder eigener HEX-Wert (0.51); null = keine */
  color: columnColorSchema.nullable().optional(),
  /** 0.79: verbindliche Spaltenregeln (null = nur Hinweistext) */
  entryGate: z.lazy(() => columnGateSchema).nullable().optional(),
  exitGate: z.lazy(() => columnGateSchema).nullable().optional(),
  /** 0.81: beim Hineinziehen nach Feldern fragen; Schreibschutz */
  entryAsk: z.lazy(() => entryAskSchema).nullable().optional(),
  locked: z.boolean().optional(),
  /** 0.82: Summenlimit */
  sumLimit: z.object({ fieldId: z.string().min(1).max(64), max: z.number().finite().min(0).max(1e12) }).nullable().optional(),
});
export const entryAskSchema = z.object({
  fieldIds: z.array(z.string().min(1).max(64)).min(1).max(8),
  required: z.array(z.string().min(1).max(64)).max(8),
});

/** Neue Position zwischen zwei Nachbarn. null = Anfang bzw. Ende. */
export const moveSchema = z.object({
  beforeId: z.string().uuid().nullable(),
  afterId: z.string().uuid().nullable(),
  opId: z.string().min(8).max(64).optional(),
});

export const moveCardSchema = moveSchema.extend({
  columnId: z.string().uuid(),
  /** 0.79: Besitzer*in übergeht eine verbindliche Spaltenregel – mit Begründung */
  override: z.object({ reason: z.string().trim().min(3).max(300) }).optional(),
});

export const createCardSchema = z.object({
  columnId: z.string().uuid(),
  title: z.string().trim().min(1).max(500),
  placement: z.enum(['top', 'bottom']).default('bottom'),
  opId: z.string().min(8).max(64).optional(),
  /** Kartenvorlage des Boards */
  templateId: z.string().uuid().optional(),
  /** 0.106: Frist gleich beim Anlegen („… bis Freitag“ im Titel); geht vor der Frist der Vorlage */
  dueAt: isoDateTime().optional(),
  dueHasTime: z.boolean().optional(),
  /** Im Browser vergebene ID (offline angelegte Karten, 0.44) */
  id: z.string().uuid().optional(),
});

/** 0.105: Felder neben der Datei (`file`) bei „Karte aus Datei“ – der Titel kommt sonst aus dem Dateinamen */
export const createCardFromFileSchema = createCardSchema.omit({ title: true, templateId: true, dueAt: true, dueHasTime: true }).extend({
  title: createCardSchema.shape.title.optional(),
});

export const coverSchema = z
  .object({
    type: z.enum(['image', 'color']),
    attachmentId: z.string().uuid().nullable().optional(),
    color: z.enum(LABEL_COLORS).nullable().optional(),
    size: z.enum(['half', 'full']).default('half'),
    focusX: z.number().min(0).max(1).default(0.5),
    focusY: z.number().min(0).max(1).default(0.5),
    alt: z.string().max(300).nullable().optional(),
  })
  .nullable();

export const updateCardSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().max(100_000).nullable().optional(),
  startAt: isoDate.optional(),
  dueAt: isoDate.optional(),
  dueHasTime: z.boolean().optional(),
  startHasTime: z.boolean().optional(),
  priority: z.number().int().min(0).max(4).optional(),
  blocked: z.boolean().optional(),
  blockedReason: z.string().max(500).nullable().optional(),
  completed: z.boolean().optional(),
  /** Hauptverantwortlich; wird automatisch auch zuständig. null = niemand */
  ownerId: z.string().min(1).max(64).nullable().optional(),
  cover: coverSchema.optional(),
  recurrence: z
    .object({
      freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
      interval: z.number().int().min(1).max(365),
      basis: z.enum(['due', 'completion']),
      /** Prüfbericht 0.63, R01: ursprünglicher Kalendertag (Monat/Jahr), bleibt über gekürzte Monate erhalten */
      anchorDay: z.number().int().min(1).max(31).optional(),
    })
    .nullable()
    .optional(),
  estimateMinutes: z.number().int().min(0).max(100_000).nullable().optional(),
  /** Für Versionsprüfung bei kritischen Feldern */
  expectedVersion: z.number().int().optional(),
  /**
   * 0.48: Stand der Beschreibung, auf dem die neue Fassung beruht (`CardDetail.descriptionRev`).
   * Gemeinsames Bearbeiten ändert die Beschreibung, ohne `version` zu erhöhen – wer eine ganze
   * Beschreibung schreibt, sollte das mitschicken, sonst kann er gemeinsam Geschriebenes überschreiben.
   */
  expectedDescriptionRev: z.number().int().min(0).optional(),
  opId: z.string().min(8).max(64).optional(),
});
export type UpdateCardInput = z.infer<typeof updateCardSchema>;

/** Felder, bei denen eine abweichende Version zum Konflikt führt */
export const VERSIONED_FIELDS = ['title', 'description', 'dueAt', 'startAt', 'completed'] as const;

export const setIdsSchema = z.object({
  ids: z.array(z.string()).max(100),
});

export const labelSchema = z.object({
  name: z.string().trim().max(40).default(''),
  color: z.enum(LABEL_COLORS),
});

export const checklistCreateSchema = z.object({
  text: z.string().trim().min(1).max(500),
  /** Im Browser vergebene ID (offline, 0.45) – Wiederholung liefert den vorhandenen Punkt */
  id: z.string().uuid().optional(),
});

/** Labels/Zuständige als Änderung statt als ganze Liste – gleichzeitige Änderungen gehen nicht verloren (0.45) */
export const changeIdsSchema = z.object({
  add: z.array(z.string()).max(100).default([]),
  remove: z.array(z.string()).max(100).default([]),
});

export const checklistUpdateSchema = z.object({
  text: z.string().trim().min(1).max(500).optional(),
  done: z.boolean().optional(),
  expectedText: z.string().max(500).optional(),
}).refine((v) => v.text !== undefined || v.done !== undefined, trK("Keine Änderung angegeben."));

export const checklistMoveSchema = z.object({
  beforeId: z.string().uuid().nullable(),
  afterId: z.string().uuid().nullable(),
});

export const favoriteSchema = z.object({ favorite: z.boolean() });

export const addMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(ROLES).default('editor'),
});

export const updateMemberSchema = z.object({
  role: z.enum(ROLES),
});

/**
 * Neuer Kommentar. `format` 1 = reiner Text (alte Clients), 2 = HTML aus dem Editor (siehe
 * commentContent.ts). Ohne Text reicht mindestens ein Anhang. `clientId` verhindert Doppelte beim
 * erneuten Senden (gleiche ID → derselbe Kommentar).
 */
export const commentSchema = z
  .object({
    body: z.string().max(20_000).default(''),
    format: z.union([z.literal(1), z.literal(2)]).default(1),
    mentionIds: z.array(z.string()).max(50).default([]),
    attachmentIds: z.array(z.string().uuid()).max(MAX_COMMENT_ATTACHMENTS).default([]),
    clientId: z.string().min(8).max(64).optional(),
  })
  .refine((v) => !isEmptyCommentBody(v.body, v.format) || v.attachmentIds.length > 0, {
    message: trK("Kommentar ist leer"),
    path: ['body'],
  });

export const commentEditSchema = z.object({
  body: z.string().max(20_000),
  format: z.union([z.literal(1), z.literal(2)]).optional(),
});

export const fieldOptionSchema = z.object({
  id: z.string().min(1).max(40),
  label: z.string().trim().min(1).max(60),
  color: z.enum(LABEL_COLORS),
});

/** 0.80: Einstellungen einer Freigabe (Personen/Gruppen als IDs; in Vorlagen leer) */
const refId = z.string().min(1).max(64);
export const approvalConfigSchema = z.object({
  approvers: z.object({ users: z.array(refId).max(50), groups: z.array(refId).max(20) }),
  notCreator: z.boolean(),
  notAssignee: z.boolean(),
  second: z.object({ fieldId: refId, above: z.number().finite().min(0).max(1e12) }).nullable(),
  resetFields: z.array(refId).max(30),
  resetFiles: z.boolean(),
});
/** 0.81: Laufende Nummer – Präfix (mit {JJJJ} für das Jahr), Stellen, jährlich neu beginnen */
export const sequenceConfigSchema = z.object({
  prefix: z.string().max(20),
  digits: z.number().int().min(1).max(8),
  yearly: z.boolean(),
});
export const fieldConfigSchema = z.object({
  approval: approvalConfigSchema.nullable().optional(),
  sequence: sequenceConfigSchema.nullable().optional(),
  /** 0.82: Auswertung, Einheit, Währung, Formel */
  aggregate: z.enum(['sum', 'avg', 'min', 'max', 'count']).nullable().optional(),
  unit: z.string().trim().max(12).nullable().optional(),
  decimals: z.number().int().min(0).max(6).nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable().optional(),
  formula: z
    .object({ expr: z.lazy(() => fieldExprSchema), result: z.enum(['number', 'currency']), round: z.number().int().min(0).max(6).nullable().optional() })
    .nullable()
    .optional(),
  /** 0.81: beim Anlegen einer laufenden Nummer bestehende Karten nummerieren (nur Anfrage, wird nicht gespeichert) */
  backfill: z.boolean().optional(),
});

export const createFieldSchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z.enum(FIELD_TYPES),
  options: z.array(fieldOptionSchema).max(50).default([]),
  showOnCard: z.boolean().default(false),
  /** In den Kartendetails unter „Übersicht“ angeheftet (höchstens drei je Board) */
  pinned: z.boolean().default(false),
  config: fieldConfigSchema.nullable().optional(),
});

/** 0.80: Entscheidung an einem Freigabefeld */
export const approvalDecisionSchema = z.object({
  fieldId: z.string().uuid(),
  decision: z.enum(['approve', 'reject', 'withdraw', 'reset']),
  reason: z.string().trim().max(500).nullable().optional(),
  opId: z.string().min(8).max(64).optional(),
});

// Ohne Vorgabewerte: zod 4 setzt Defaults auch in partial() – ein Umbenennen würde sonst Anzeige und Anheften zurücksetzen
export const updateFieldSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  options: z.array(fieldOptionSchema).max(50).optional(),
  showOnCard: z.boolean().optional(),
  pinned: z.boolean().optional(),
  config: fieldConfigSchema.nullable().optional(),
});

/** Ein Feldwert wird einzeln gesetzt – nie das ganze Objekt (kein Überschreiben fremder Änderungen) */
export const setFieldValueSchema = z.object({
  fieldId: z.string().uuid(),
  value: z.unknown(),
  /** Offline (0.46): nur ändern, wenn der Wert noch dem gesehenen entspricht (sonst 409 mit `card`) */
  checkExpected: z.boolean().optional(),
  expected: z.unknown().optional(),
});

export const generalSettingsSchema = z.object({
  instanceName: z.string().trim().min(1).max(60),
  signup: z.enum(['open', 'invite']),
  webhooksAllowPrivate: z.boolean().default(false),
});

export const createApiTokenSchema = z.object({
  name: z.string().trim().min(1).max(60),
  scope: z.enum(['read', 'write']),
  /** Tage bis zum Ablauf; null = kein Ablauf */
  expiresInDays: z.number().int().min(1).max(3650).nullable(),
});

export const identityProviderSchema = z.object({
  id: z.string().regex(/^(oidc|oidc-[0-9a-f-]{36})$/),
  expectedVersion: z.number().int().nonnegative(),
  label: z.string().trim().min(1).max(60),
  issuer: z.string().trim().url().max(500).refine((value) => {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:' && u.hostname === 'localhost') && !u.username && !u.password && !u.search && !u.hash;
  }, trK("HTTPS-Adresse ohne Zugangsdaten, Abfrage oder Fragment erforderlich")),
  clientId: z.string().trim().min(1).max(300),
  clientSecret: z.string().max(2000).optional(),
  scopes: z.string().trim().max(300).default('openid profile email').refine((v) => v.split(/[\s,]+/).includes('openid'), trK("Der Scope openid ist erforderlich")),
  teamId: z.string().uuid().nullable(),
  enabled: z.boolean(),
  hidePassword: z.boolean().default(false),
});
export type IdentityProviderInput = z.infer<typeof identityProviderSchema>;

export const oidcSettingsSchema = z.object({
  enabled: z.boolean(),
  label: z.string().trim().max(60).default(''),
  issuer: z.string().trim().max(500).default(''),
  clientId: z.string().trim().max(300).default(''),
  /** leer = unverändert, null = löschen */
  clientSecret: z.string().max(2000).nullable().optional(),
  scopes: z.string().trim().max(300).default('openid profile email'),
  autoCreate: z.boolean().default(true),
  allowedDomains: z.string().trim().max(500).default(''),
  hidePassword: z.boolean().default(false),
});
export type OidcSettingsInput = z.infer<typeof oidcSettingsSchema>;

export const shareLinkInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  role: z.enum(['viewer', 'commenter', 'editor']),
  /** Tage bis zum Ablauf; null = unbegrenzt */
  expiresInDays: z.number().int().min(1).max(3650).nullable(),
});
export const shareLinkUpdateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  role: z.enum(['viewer', 'commenter', 'editor']).optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});
export const guestJoinSchema = z.object({ name: z.string().trim().max(60).default('') });

export const WEBHOOK_EVENT_GROUPS = ['card', 'column', 'comment', 'members', 'board'] as const;
export const webhookInputSchema = z.object({
  url: z.string().url().max(500).refine((u) => /^https?:\/\//.test(u), trK("Nur http(s)-Adressen")),
  events: z.array(z.enum(WEBHOOK_EVENT_GROUPS)).max(5).default([]),
  enabled: z.boolean().default(true),
});

export const smtpSettingsSchema = z.object({
  enabled: z.boolean(),
  host: z.string().trim().max(255),
  port: z.number().int().min(1).max(65535),
  security: z.enum(['none', 'starttls', 'tls']),
  username: z.string().trim().max(255).default(''),
  /** undefined = unverändert lassen, '' oder null = löschen, sonst neues Passwort */
  password: z.string().max(500).nullable().optional(),
  fromEmail: z.union([z.string().trim().toLowerCase().email(), z.literal('')]),
  fromName: z.string().trim().max(100).default(''),
  replyTo: z.union([z.string().trim().toLowerCase().email(), z.literal('')]).default(''),
  allowSelfSigned: z.boolean().default(false),
});
export type SmtpSettingsInput = z.infer<typeof smtpSettingsSchema>;

export const smtpTestSchema = smtpSettingsSchema.extend({
  to: z.string().trim().toLowerCase().email(),
});

export const emailPrefsSchema = z.object({
  mentioned: z.boolean(),
  assigned: z.boolean(),
  comment: z.boolean(),
  due: z.boolean(),
  invited: z.boolean(),
  automation: z.boolean().default(true),
  reminder: z.boolean().default(true),
  handover: z.boolean().default(true),
  form: z.boolean().default(true),
});

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, trK("Uhrzeit als HH:MM"));
export const notifyPrefsSchema = z.object({
  email: emailPrefsSchema,
  push: emailPrefsSchema,
  language: z.enum(['de', 'en']).optional(),
  emailMode: z.enum(['instant', 'bundle', 'daily']),
  quiet: z.object({ enabled: z.boolean(), from: hhmm, to: hhmm, weekend: z.boolean() }),
  timeZone: z.string().max(64).nullable(),
});

export const pushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
});

export const manualTimeSchema = z.object({
  minutes: z.number().int().min(1).max(24 * 60),
  note: z.string().trim().max(300).nullable().optional(),
  /** Tag der Arbeit (JJJJ-MM-TT), Standard heute */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(plausibleDate, DATE_RANGE_TEXT).optional(),
});

/* ---------- v0.5: gespeicherte Ansichten ---------- */

const idList = z.array(z.string().min(1).max(64)).max(100).optional();
export const viewConfigSchema = z.object({
  view: z.enum(['board', 'list', 'table', 'calendar', 'timeline', 'metrics']).optional(),
  filter: z
    .object({
      q: z.string().max(200).optional(),
      assignees: idList,
      labels: idList,
      due: z.array(z.enum(['overdue', 'today', 'week', 'later', 'none'])).max(5).optional(),
      priority: z.array(z.number().int().min(0).max(4)).max(5).optional(),
      blocked: z.boolean().optional(),
      completed: z.enum(['hide', 'only']).optional(),
    })
    .default({}),
  sort: z.enum(['manual', 'due', 'priority', 'updated', 'title']).default('manual'),
  density: z.enum(['compact', 'standard', 'visual']).default('standard'),
  boardStatus: z.enum(['icon','title','both']).optional(),
  listStatus: z.enum(['none','icon','title','both']).optional(),
  columnColorMode: z.enum(['column','icon','title','both']).optional(),
  lanes: z.enum(['owner', 'priority', 'label']).optional(),
  emptyLanes: z.boolean().optional(),
});

export const createViewSchema = z.object({
  name: z.string().trim().min(1).max(60),
  shared: z.boolean().default(false),
  config: viewConfigSchema,
});
export const updateViewSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  config: viewConfigSchema.optional(),
});

/* ---------- v0.8: Automationen ---------- */

const id = z.string().min(1).max(64);
const fileKind = z.enum(['any', 'image', 'pdf', 'other']);
const dateWhich = z.enum(['start', 'due']);
/** 0.59: typgerechter Feldvergleich (Typprüfung gegen das Feld beim Speichern über `ruleProblems`) */
export const fieldTestSchema = z.object({
  op: z.enum(['empty', 'filled', 'is', 'isNot', 'contains', 'startsWith', 'gt', 'gte', 'lt', 'lte', 'between', 'anyOf', 'allOf', 'noneOf', 'before', 'after', 'checked', 'unchecked', 'approved', 'notApproved', 'rejected']),
  value: z.union([z.string().max(500), z.number().finite()]).nullable().optional(),
  value2: z.union([z.string().max(500), z.number().finite()]).nullable().optional(),
  optionIds: z.array(id).max(50).optional(),
});
export const automationTriggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('moved'), columnId: id }),
  z.object({ type: z.literal('created'), columnId: id.nullable() }),
  z.object({ type: z.literal('completed') }),
  z.object({ type: z.literal('checklistDone') }),
  z.object({ type: z.literal('overdue') }),
  z.object({ type: z.literal('left'), columnId: id }),
  z.object({ type: z.literal('reopened') }),
  z.object({ type: z.literal('labelAdded'), labelIds: z.array(id).max(30) }),
  z.object({ type: z.literal('labelRemoved'), labelIds: z.array(id).max(30) }),
  z.object({ type: z.literal('fieldChanged'), fieldId: id, from: fieldTestSchema.nullable().optional(), to: fieldTestSchema.nullable().optional() }),
  z.object({ type: z.literal('fileAdded'), kind: fileKind, includeComments: z.boolean() }),
  z.object({ type: z.literal('fileRemoved'), kind: fileKind, includeComments: z.boolean() }),
  z.object({ type: z.literal('stateMet') }),
  z.object({ type: z.literal('dateChanged'), which: dateWhich, change: z.enum(['any', 'set', 'changed', 'removed']) }),
  z.object({
    type: z.literal('dateReached'),
    which: dateWhich,
    fieldId: id.nullable().optional(),
    offset: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('at') }),
      z.object({ mode: z.literal('duration'), minutes: z.number().int().min(-60 * 24 * 60).max(60 * 24 * 60) }),
      z.object({ mode: z.literal('calendar'), days: z.number().int().min(-60).max(60), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, trK("Uhrzeit als HH:MM")) }),
      /** 0.75: Arbeitstage (ohne Wochenende, optional ohne Feiertage einer Region) */
      z.object({
        mode: z.literal('workdays'),
        days: z.number().int().min(-60).max(60),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, trK("Uhrzeit als HH:MM")),
        holidays: holidayRegionSchema.nullable().optional(),
      }),
    ]),
    repeat: z.object({ every: z.number().int().min(1).max(30), unit: z.enum(['hours', 'days']), max: z.number().int().min(1).max(30) }).nullable().optional(),
    catchUpMinutes: z.number().int().min(0).max(24 * 60).optional(),
  }),
  z.object({ type: z.literal('effortChanged'), what: z.enum(['estimate', 'spent']) }),
  z.object({ type: z.literal('predecessorsDone') }),
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('manual'), label: z.string().trim().min(1).max(40) }),
]);
export const automationConditionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hasLabel'), labelId: id }),
  z.object({ type: z.literal('notLabel'), labelId: id }),
  z.object({ type: z.literal('priorityAtLeast'), value: z.number().int().min(0).max(4) }),
]);
/** 0.79: Bezug einer Personenbedingung */
export const actorRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('creator') }),
  z.object({ kind: z.literal('owner') }),
  z.object({ kind: z.literal('assignee') }),
  z.object({ kind: z.literal('boardOwner') }),
  z.object({ kind: z.literal('movedTo'), columnId: id }),
  z.object({ kind: z.literal('fieldSetBy'), fieldId: id }),
  z.object({ kind: z.literal('approvedBy'), fieldId: id }),
  z.object({ kind: z.literal('user'), userId: id }),
  z.object({ kind: z.literal('group'), groupId: id }),
]);
export const automationPredicateSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hasLabel'), labelId: id }),
  z.object({ type: z.literal('notLabel'), labelId: id }),
  z.object({ type: z.literal('priorityAtLeast'), value: z.number().int().min(0).max(4) }),
  z.object({ type: z.literal('labels'), mode: z.enum(['any', 'all', 'none']), labelIds: z.array(id).min(1).max(30) }),
  z.object({ type: z.literal('priority'), op: z.enum(['gte', 'lte', 'eq']), value: z.number().int().min(0).max(4) }),
  z.object({ type: z.literal('column'), mode: z.enum(['in', 'notIn']), columnIds: z.array(id).min(1).max(50) }),
  z.object({ type: z.literal('done'), value: z.boolean() }),
  z.object({ type: z.literal('files'), kind: fileKind, includeComments: z.boolean(), min: z.number().int().min(0).max(99) }),
  z.object({ type: z.literal('field'), fieldId: id, test: fieldTestSchema }),
  z.object({ type: z.literal('assignees'), mode: z.enum(['none', 'some', 'includes']), userId: id.optional() }),
  z.object({ type: z.literal('blocked'), value: z.boolean() }),
  z.object({ type: z.literal('dates'), which: z.enum(['start', 'due']), op: z.enum(['set', 'missing']) }),
  z.object({ type: z.literal('checklist'), op: z.enum(['complete', 'incomplete', 'none']) }),
  z.object({ type: z.literal('dateWindow'), which: dateWhich, op: z.enum(['reached', 'notReached', 'within', 'overBy']), minutes: z.number().int().min(0).max(60 * 24 * 365).optional() }),
  z.object({ type: z.literal('effort'), measure: z.enum(['percent', 'minutes']), op: z.enum(['gte', 'lt']), value: z.number().int().min(1).max(100_000), includeRunning: z.boolean() }),
  z.object({ type: z.literal('estimate'), op: z.enum(['set', 'missing']) }),
  z.object({ type: z.literal('predecessors'), op: z.enum(['allDone', 'open', 'none']) }),
  z.object({ type: z.literal('ready'), value: z.boolean() }),
  z.object({ type: z.literal('dwell'), op: z.enum(['atLeast', 'lessThan']), minutes: z.number().int().min(1).max(60 * 24 * 365) }),
  z.object({ type: z.literal('inactive'), op: z.enum(['atLeast', 'lessThan']), minutes: z.number().int().min(1).max(60 * 24 * 365) }),
  z.object({ type: z.literal('actor'), mode: z.enum(['is', 'isNot']), who: actorRefSchema }),
]);
/** Gruppe: eine Ebene Untergruppen (tiefer prüft `ruleProblems`), höchstens 20 Prädikate */
export const conditionGroupSchema = z.object({
  op: z.enum(['all', 'any']),
  items: z
    .array(z.union([automationPredicateSchema, z.object({ op: z.enum(['all', 'any']), items: z.array(automationPredicateSchema).max(20) })]))
    .max(20),
});
/**
 * 0.79: Verbindliche Spaltenregel – Hineinnehmen bzw. Weitergeben nur, wenn die Bedingungen erfüllt sind.
 * `ownerOverride`: Besitzer*innen dürfen mit Begründung übergehen (steht im Verlauf).
 */
export const columnGateSchema = z.object({
  when: conditionGroupSchema.refine((g) => g.items.length > 0, trK("Eine verbindliche Regel braucht mindestens eine Bedingung.")),
  message: z.string().trim().max(200).nullable().optional(),
  ownerOverride: z.boolean(),
});
export const automationActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), columnId: id, placement: z.enum(['top', 'bottom']) }),
  z.object({ type: z.literal('complete') }),
  z.object({ type: z.literal('reopen') }),
  z.object({ type: z.literal('assign'), userId: id }),
  z.object({ type: z.literal('unassignAll') }),
  z.object({ type: z.literal('addLabel'), labelId: id }),
  z.object({ type: z.literal('removeLabel'), labelId: id }),
  z.object({ type: z.literal('setDue'), days: z.number().int().min(0).max(365) }),
  z.object({ type: z.literal('clearDue') }),
  z.object({ type: z.literal('setPriority'), value: z.number().int().min(0).max(4) }),
  z.object({ type: z.literal('addChecklist'), items: z.array(z.string().trim().min(1).max(200)).min(1).max(30) }),
  z.object({
    type: z.literal('notify'),
    text: z.string().trim().min(1).max(200),
    /** 0.63: Empfänger (ohne Angabe: Zuständige wie bisher) */
    recipients: z
      .object({
        assignees: z.boolean().optional(),
        owner: z.boolean().optional(),
        watchers: z.boolean().optional(),
        users: z.array(z.string().min(1).max(100)).max(50).default([]),
        groups: z.array(z.string().uuid()).max(20).default([]),
      })
      .optional(),
  }),
  z.object({ type: z.literal('archive') }),
  z.object({ type: z.literal('labels'), add: z.array(id).max(30), remove: z.array(id).max(30) }),
  z.object({ type: z.literal('setField'), fieldId: id, value: z.union([z.string().max(10_000), z.number().finite(), z.boolean(), z.array(id).max(50)]) }),
  z.object({ type: z.literal('clearField'), fieldId: id }),
  z.object({ type: z.literal('fieldOptions'), fieldId: id, add: z.array(id).max(50), remove: z.array(id).max(50) }),
  z.object({
    type: z.literal('setDate'),
    which: z.enum(['start', 'due', 'field']),
    fieldId: id.optional(),
    base: z.enum(['now', 'event', 'start', 'due', 'fixed', 'field']),
    baseFieldId: id.optional(),
    baseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    baseTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
    amount: z.number().int().min(-100_000).max(100_000),
    unit: z.enum(['minutes', 'hours', 'days', 'weeks', 'workdays']),
    holidays: holidayRegionSchema.nullable().optional(),
    time: z.union([z.literal('base'), z.literal('allDay'), z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, trK("Uhrzeit als HH:MM"))]),
    onlyIfEmpty: z.boolean(),
  }),
  z.object({ type: z.literal('shiftDate'), which: dateWhich, amount: z.number().int().min(-100_000).max(100_000), unit: z.enum(['minutes', 'hours', 'days', 'weeks', 'workdays']), holidays: holidayRegionSchema.nullable().optional() }),
  z.object({ type: z.literal('clearDate'), which: dateWhich }),
  z.object({ type: z.literal('setEstimate'), minutes: z.number().int().min(0).max(100_000).nullable() }),
  z.object({ type: z.literal('calcField'), fieldId: id, op: z.enum(['add', 'sub', 'mul', 'set']), value: z.number().finite().min(-1e12).max(1e12).nullable(), fromFieldId: id.nullable().optional() }),
  z.object({
    type: z.literal('createCard'),
    boardId: z.string().uuid().nullable(),
    columnId: id,
    title: z.string().trim().min(1).max(200),
    copy: z.object({ fields: z.boolean(), labels: z.boolean(), description: z.boolean(), assignees: z.boolean() }),
  }),
]);
/**
 * Regel speichern. Version 1 (ältere Clients): `conditions`-Liste. Version 2 (0.59): `schemaVersion: 2`
 * und `when`. `expectedRevision` schützt vor gleichzeitigem Bearbeiten.
 */
export const automationInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  trigger: automationTriggerSchema,
  conditions: z.array(automationConditionSchema).max(5).default([]),
  when: conditionGroupSchema.optional(),
  mode: z.enum(['event', 'state']).optional(),
  /** 0.60: Zustandsregel nur einmal je Karte */
  once: z.boolean().optional(),
  schemaVersion: z.number().int().min(1).max(2).optional(),
  expectedRevision: z.number().int().min(1).optional(),
  actions: z.array(automationActionSchema).min(1).max(8),
});
/** 0.59: „An Karte prüfen“ – Regel (auch ungespeichert) gegen eine Karte auswerten, ohne zu schreiben */
export const automationPreviewSchema = z.object({
  cardId: z.string().uuid(),
  rule: automationInputSchema.omit({ expectedRevision: true }),
});
export type AutomationInput = z.infer<typeof automationInputSchema>;

/* ---------- v0.8: Vorlagen ---------- */

export const cardTemplateDataSchema = z.object({
  title: z.string().trim().min(1).max(500),
  description: z.string().max(100_000).nullable().optional(),
  labelIds: z.array(z.string().max(64)).max(30).optional(),
  checklist: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  priority: z.number().int().min(0).max(4).optional(),
  dueInDays: z.number().int().min(0).max(365).nullable().optional(),
  custom: z.record(z.string(), z.unknown()).optional(),
  assignCreator: z.boolean().optional(),
  recurrence: z
    .object({
      freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
      interval: z.number().int().min(1).max(365),
      basis: z.enum(['due', 'completion']),
      anchorDay: z.number().int().min(1).max(31).optional(),
    })
    .nullable()
    .optional(),
});
export const cardTemplateInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  data: cardTemplateDataSchema,
});
export const saveBoardTemplateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(''),
  includeCards: z.boolean().default(false),
  /** Für alle auf der Instanz (nur Admins) */
  shared: z.boolean().default(false),
});

/* ---------- v0.13: Import ---------- */

export const trelloImportOptionsSchema = z.object({
  title: z.string().trim().min(1).max(200),
  includeArchived: z.boolean().default(false),
  includeComments: z.boolean().default(true),
  /** Trello-Mitglied → KaBa-Person (null = nicht zuordnen) */
  memberMap: z.record(z.string().max(64), z.string().max(64).nullable()).default({}),
  /** Ziel wie bei „Neues Board“ (A03) */
  teamId: z.string().uuid().nullable().optional(),
  areaId: z.string().uuid().nullable().optional(),
  folderId: z.string().uuid().nullable().optional(),
});
export type TrelloImportOptions = z.infer<typeof trelloImportOptionsSchema>;

/* ---------- v0.29: Text, CSV und KaBa-Datei ---------- */

const importTarget = {
  teamId: z.string().uuid().nullable().optional(),
  areaId: z.string().uuid().nullable().optional(),
  folderId: z.string().uuid().nullable().optional(),
};
const iso = isoDateTime().nullable();
const key = z.string().min(1).max(64);

/** Im Browser berechneter Plan (Text/CSV) – der Server prüft Größe und Verweise */
export const importPlanSchema = z.object({
  title: z.string().max(200),
  description: z.string().max(5000).default(''),
  columns: z.array(z.object({ key, title: z.string().trim().min(1).max(200) })).min(1).max(50),
  labels: z.array(z.object({ key, name: z.string().max(40), color: z.enum(LABEL_COLORS) })).max(50),
  /** 0.47: Personen aus Planner/Excel (nur Namen – Zuordnung wählt die Person beim Import) */
  members: z.array(z.object({ key, name: z.string().trim().min(1).max(200), username: z.string().max(200).default('') })).max(100).default([]),
  cards: z
    .array(
      z.object({
        key,
        columnKey: key,
        title: z.string().trim().min(1).max(500),
        description: z.string().max(20_000).default(''),
        attachments: z.array(z.never()).max(0).default([]),
        labelKeys: z.array(key).max(20).default([]),
        memberKeys: z.array(key).max(20).default([]),
        priority: z.number().int().min(0).max(4).optional(),
        dueAt: iso.default(null),
        startAt: iso.default(null),
        allDay: z.boolean().optional(),
        completed: z.boolean().default(false),
        archived: z.boolean().default(false),
        createdAt: iso.default(null),
        checklist: z.array(z.object({ text: z.string().trim().min(1).max(1000), done: z.boolean() })).max(100).default([]),
        comments: z.array(z.never()).max(0).default([]),
        dependsOn: z.array(key).max(50).optional(),
      }),
    )
    .max(5000),
});

export const importPlanBodySchema = z.object({
  plan: importPlanSchema,
  title: z.string().trim().min(1).max(200),
  /** Herkunft für den Kartenverlauf */
  source: z.enum(['text', 'csv', 'xlsx', 'planner', 'asana', 'jira', 'todoist', 'ticktick']),
  /** 0.47: Person im Import → KaBa-Person (null = nicht zuordnen) */
  memberMap: z.record(key, z.string().uuid().nullable()).default({}),
  ...importTarget,
});

/** 0.88: Karten in ein bestehendes Board importieren (Einfügen oder Dialog „Karten importieren …“) */
export const cardImportBodySchema = z.object({
  plan: importPlanSchema.extend({ cards: importPlanSchema.shape.cards.max(500) }),
  source: z.enum(['paste', 'text', 'csv', 'xlsx', 'planner', 'asana', 'jira', 'todoist', 'ticktick']),
  memberMap: z.record(key, z.string().uuid().nullable()).default({}),
  /** Zielspalte (für alle Karten oder für Karten ohne eigene Spalte) */
  columnId: z.string().uuid(),
  /** Spalten aus der Quelle per Namen zuordnen, fehlende anlegen */
  useSourceColumns: z.boolean().default(false),
  placement: z.enum(['top', 'bottom']).default('bottom'),
  opId: z.string().uuid().optional(),
});

const placeholder = z.string().min(1).max(64);
export const boardTemplateDataSchema = z.object({
  columns: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        wipLimit: z.number().int().min(1).max(999).nullable().optional(),
        entryRule: z.string().max(500).nullable().optional(),
        exitRule: z.string().max(500).nullable().optional(),
        color: columnColorSchema.nullable().optional(),
        icon: z.enum(SYMBOL_IDS).nullable().optional(),
        /** 0.79: verbindliche Spaltenregeln mit Platzhaltern (col:/label:/field:), keine festen Personen */
        entryGate: z.lazy(() => columnGateSchema).nullable().optional(),
        exitGate: z.lazy(() => columnGateSchema).nullable().optional(),
        /** 0.81: Abfrage beim Hineinziehen (Platzhalter field:N), Schreibschutz */
        entryAsk: z.lazy(() => entryAskSchema).nullable().optional(),
        locked: z.boolean().optional(),
        sumLimit: z.object({ fieldId: z.string().min(1).max(64), max: z.number().finite().min(0).max(1e12) }).nullable().optional(),
      }),
    )
    .min(1)
    .max(50),
  labels: z.array(z.object({ name: z.string().max(40), color: z.enum(LABEL_COLORS) })).max(50),
  fields: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        type: z.enum(FIELD_TYPES),
        options: z.array(fieldOptionSchema).max(50).optional(),
        showOnCard: z.boolean().optional(),
        /** 0.86: in der Kartenübersicht angeheftet (höchstens MAX_PINNED_FIELDS – überzählige werden ignoriert) */
        pinned: z.boolean().optional(),
        /** 0.80: Einstellungen mit Platzhaltern (field:N), ohne feste Personen/Gruppen */
        config: fieldConfigSchema.nullable().optional(),
      }),
    )
    .max(30)
    .optional(),
  cardTemplates: z.array(cardTemplateDataSchema.extend({ name: z.string().trim().min(1).max(60) })).max(50).optional(),
  automations: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        trigger: automationTriggerSchema,
        conditions: z.array(automationConditionSchema).max(5).optional(),
        /** 0.59: Bedingungsgruppe (Regelversion 2) */
        when: conditionGroupSchema.optional(),
        once: z.boolean().optional(),
        actions: z.array(automationActionSchema).min(1).max(8),
      }),
    )
    .max(50)
    .optional(),
  cards: z
    .array(
      cardTemplateDataSchema.extend({
        column: z.number().int().min(0).max(49),
        labelIds: z.array(placeholder).max(30).optional(),
        dueFromSetup: z.number().int().min(-730).max(730).optional(),
        after: z.array(z.number().int().min(0).max(1999)).max(20).optional(),
        /** 0.89: beschreibende Beziehungen zu anderen Beispielkarten (Index) – diese Karte ist „from“ */
        relations: z.array(z.object({ kind: z.enum(RELATION_KINDS), to: z.number().int().min(0).max(1999) })).max(20).optional(),
        /** 0.90 (K3): offene Rollenplätze für Beteiligte ohne Konto – nie mit realen Namen */
        roles: z
          .array(z.object({ role: z.string().trim().min(1).max(PARTICIPATION_ROLE_MAX), contribution: z.string().trim().max(PARTICIPATION_CONTRIBUTION_MAX).nullable().optional() }).strict())
          .max(10)
          .optional(),
      }),
    )
    .max(2000)
    .optional(),
  setup: z.object({ label: z.string().trim().min(1).max(60), help: z.string().max(300) }).optional(),
  /** 0.89: Board-Kontext – erwartetes Ergebnis und wichtige Bezüge (Karten per Index, sichere Links; keine Dateien, keine Personen) */
  context: z
    .object({
      /** 0.90: Boardbeschreibung („Worum es geht“) – Vorlagen erklären damit auch ihren geregelten Ablauf */
      description: z.string().max(5000).nullable().optional(),
      outcome: z.string().trim().max(CONTEXT_OUTCOME_MAX).nullable().optional(),
      refs: z
        .array(
          z.union([
            z.object({ kind: z.literal('card'), card: z.number().int().min(0).max(1999), purpose: z.string().trim().max(CONTEXT_PURPOSE_MAX).nullable().optional() }).strict(),
            z
              .object({
                kind: z.literal('link'),
                url: z.string().trim().max(500).refine((u) => /^https:\/\/[^\s/]+[^\s]*$/i.test(u), trK("Nur https://")),
                title: z.string().trim().min(1).max(80),
                purpose: z.string().trim().max(CONTEXT_PURPOSE_MAX).nullable().optional(),
              })
              .strict(),
          ]),
        )
        .max(CONTEXT_MAX_REFS),
    })
    .optional(),
  forms: z.array(z.object({ template: z.string().max(40), column: z.number().int().min(0).max(49), title: z.string().trim().min(1).max(120) })).max(5).optional(),
  /** 0.70: Ansichten (Labels als Platzhalter, Personen nur „me“/„none“) */
  views: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        config: z.lazy(() =>
          viewConfigSchema.refine((c) => (c.filter.assignees ?? []).every((a) => a === 'me' || a === 'none'), trK("Ansichten in Vorlagen filtern Personen nur nach „ich“ oder „niemand“.")),
        ),
      }),
    )
    .max(12)
    .optional(),
  /** 0.70: Boardübersicht – keine Boardauswahl, keine festen Boards oder Feldbedingungen */
  overview: z
    .object({
      widgets: z
        .array(z.lazy(() => widgetSchema))
        .max(20)
        .refine((ws) => ws.every((w) => w.type !== 'boards' && !('boards' in w.filter) && !('fields' in w.filter)), trK("Bausteine einer Boardübersicht wählen keine Boards."))
        .refine((ws) => ws.every((w) => (w.filter.assignees ?? []).every((a) => a === 'me' || a === 'none')), trK("Bausteine in Vorlagen filtern Personen nur nach „ich“ oder „niemand“.")),
    })
    .optional(),
});

export const kabaBoardFileSchema = z.object({
  format: z.literal('kaba-board'),
  version: z.literal(1),
  exportedAt: z.string().max(40).optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).nullable().optional(),
  template: boardTemplateDataSchema,
});

export const kabaImportBodySchema = z.object({
  file: kabaBoardFileSchema,
  title: z.string().trim().min(1).max(120),
  withCards: z.boolean().default(true),
  ...importTarget,
});

/* ---------- Teams ---------- */

const teamName = z.string().trim().min(1, trK("Bitte einen Namen angeben")).max(80);

export const createTeamSchema = z.object({
  name: teamName,
  description: z.string().trim().max(500).nullable().optional(),
});

export const updateTeamSchema = z.object({
  name: teamName.optional(),
  description: z.string().trim().max(500).nullable().optional(),
});

export const teamInviteSchema = z.object({
  email: z.string().trim().toLowerCase().email(trK("Bitte eine gültige E-Mail-Adresse angeben")),
  role: z.enum(['member', 'admin', 'owner']).default('member'),
  /** Eine bestehende Teamsperre für diese Person ausdrücklich aufheben */
  unblock: z.boolean().optional(),
  /** Geplante Gruppen: wirksam erst mit aktiver Mitgliedschaft (L01) */
  groupIds: z.array(z.string().uuid()).max(50).optional(),
  /** „Direkt aufnehmen“: bestehendes, bestätigtes Konto ohne Annahme ins Team holen (eigene Aktion, F03) */
  direct: z.boolean().optional(),
});

/** Gruppen einer Person im Team setzen (Mitgliederverwaltung, Paket 4) */
export const memberGroupsSchema = z.object({
  groupIds: z.array(z.string().uuid()).max(200),
});

export const teamMemberRoleSchema = z.object({
  role: z.enum(['member', 'admin', 'owner']),
});

export const removeTeamMemberSchema = z.object({
  /** Zusätzlich sperren: kein Wiederbeitritt über alte Links und Einladungen */
  block: z.boolean().optional(),
});

export const groupSchema = z.object({
  name: z.string().trim().min(1, trK("Bitte einen Namen angeben")).max(60),
  description: z.string().trim().max(300).nullable().optional(),
  color: z.enum(['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple', 'pink']).default('gray'),
});

export const updateGroupSchema = patchOf(groupSchema);

export const groupMembersSchema = z.object({
  userIds: z.array(z.string().min(1).max(64)).max(1000),
});

export const groupGrantSchema = z.object({
  role: z.enum(['viewer', 'commenter', 'editor']),
});

/** Besitz übergeben: Zielperson wird Besitzer, die eigene Rolle wird danach `myRole` (oder entfällt) */
export const transferBoardSchema = z.object({
  userId: z.string().min(1).max(100),
  myRole: z.enum(['editor', 'commenter', 'viewer', 'none']).default('editor'),
});

/** Notfall: Person sofort sperren, auch wenn sie Boards allein besitzt (nur Teambesitzer) */
export const emergencyBlockSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

/** Board ohne aktiven Besitzer wiederherstellen: neue Besitzerin bzw. neuer Besitzer aus dem Team */
export const recoverBoardSchema = z.object({
  userId: z.string().min(1).max(100),
});

export const adoptBoardsSchema = z.object({
  boardIds: z.array(z.string().uuid()).min(1).max(1000),
});

/* ---------- Boardstruktur ---------- */

const structName = z.string().trim().min(1, trK("Bitte einen Namen angeben")).max(80);

export const areaSchema = z.object({
  icon: z.enum(SYMBOL_IDS).nullable().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
  name: structName,
  description: z.string().trim().max(300).nullable().optional(),
});
export const updateAreaSchema = patchOf(areaSchema);

export const folderSchema = z.object({ name: structName });

export const areaMemberSchema = z.object({
  role: z.enum(['member', 'manager']).default('member'),
});

/** Board verschieben: Ziel und erwartete Ablageversion (Konflikt statt stillem Überschreiben) */
export const placementSchema = z.object({
  areaId: z.string().uuid().nullable(),
  folderId: z.string().uuid().nullable(),
  expectedVersion: z.number().int().min(0),
});

/* ---------- Erinnerungen und Übergaben ---------- */

const hhmmRe = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, trK("Uhrzeit als HH:MM"));
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(plausibleDate, DATE_RANGE_TEXT);

export const reminderOffsetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('at') }),
  z.object({ mode: z.literal('duration'), minutes: z.number().int().min(-60 * 24 * 60).max(60 * 24 * 60) }),
  z.object({ mode: z.literal('calendar'), days: z.number().int().min(-60).max(60), time: hhmmRe }),
  /** 0.73: Arbeitstage (ohne Wochenende, optional ohne Feiertage einer Region) */
  z.object({ mode: z.literal('workdays'), days: z.number().int().min(-60).max(60), time: hhmmRe, holidays: holidayRegionSchema.nullable().optional() }),
]);

export const reminderTriggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('due') }),
  z.object({ type: z.literal('start') }),
  z.object({ type: z.literal('fixed'), date: ymd, time: hhmmRe }),
  z.object({ type: z.literal('column'), columnId: z.string().uuid() }),
  z.object({ type: z.literal('event'), event: z.enum(['completed', 'reopened', 'blocked', 'unblocked', 'assigned']) }),
  z.object({ type: z.literal('ready') }),
]);

export const reminderStageSchema = z.object({
  offset: reminderOffsetSchema,
  recipients: z.object({
    assignees: z.boolean().optional(),
    owner: z.boolean().optional(),
    watchers: z.boolean().optional(),
    me: z.boolean().optional(),
    users: z.array(z.string().min(1).max(100)).max(50).default([]),
    groups: z.array(z.string().uuid()).max(20).default([]),
  }),
  text: z.string().trim().max(300).nullable().optional(),
  repeat: z
    .union([
      z.object({ kind: z.literal('interval'), minutes: z.number().int().min(15).max(60 * 24 * 14), maxCount: z.number().int().min(1).max(50), until: ymd.nullable().optional() }),
      z.object({
        kind: z.literal('weekdays'),
        days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        time: hhmmRe,
        maxCount: z.number().int().min(1).max(50),
        until: ymd.nullable().optional(),
      }),
    ])
    .nullable()
    .optional(),
});

export const reminderRuleSchema = z.object({
  scope: z.enum(['board', 'card', 'personal']),
  name: z.string().trim().max(80).nullable().optional(),
  enabled: z.boolean().default(true),
  trigger: reminderTriggerSchema,
  stages: z.array(reminderStageSchema).min(1).max(8),
  channels: z.object({ email: z.boolean(), push: z.boolean() }).default({ email: true, push: true }),
  onlyOpen: z.boolean().default(true),
  includeActor: z.boolean().default(false),
  /** Kartenausnahme zu einem Boardstandard */
  overridesRuleId: z.string().uuid().nullable().optional(),
  /** nur persönliche Regeln: eigene Zeitzone (sonst die des Boards) */
  timeZone: z.string().max(64).nullable().optional(),
});
export const updateReminderRuleSchema = patchOf(reminderRuleSchema.omit({ scope: true, overridesRuleId: true }));

/** „Für mich später erinnern“ aus dem Posteingang bzw. der Karte */
export const snoozeSchema = z.object({
  at: z.string().datetime().refine(plausibleDate, DATE_RANGE_TEXT),
  text: z.string().trim().max(300).nullable().optional(),
});

/* ---------- v0.30: Formulare ---------- */

const fid = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, trK("Ungültige ID"));
const formAtomSchema = z.object({
  q: fid,
  op: z.enum(['eq', 'neq', 'in', 'contains', 'containsAny', 'containsAll', 'startsWith', 'gt', 'gte', 'lt', 'lte', 'between', 'answered', 'unanswered']),
  value: z
    .union([z.string().max(500), z.number(), z.boolean(), z.array(z.union([z.string().max(500), z.number()])).max(50), z.null()])
    .optional(),
});
const formGroupInner = z.object({ mode: z.enum(['all', 'any']), items: z.array(formAtomSchema).max(10) });
export const formConditionSchema = z.object({ mode: z.enum(['all', 'any']), items: z.array(z.union([formAtomSchema, formGroupInner])).max(10) });
const cond = formConditionSchema.nullable().optional();

/** 0.82: Formel eines berechneten Feldes – Verweise sind Feld-IDs (in Vorlagen „field:N“), Tiefe begrenzt */
type FieldExprIn = { k: 'num'; v: number } | { k: 'ref'; q: string } | { k: 'op'; op: '+' | '-' | '*' | '/'; a: FieldExprIn; b: FieldExprIn };
const exprDepth = (e: FieldExprIn): number => (e.k === 'op' ? 1 + Math.max(exprDepth(e.a), exprDepth(e.b)) : 1);
const fieldExprInner: z.ZodType<FieldExprIn> = z.lazy(() =>
  z.union([
    z.object({ k: z.literal('num'), v: z.number().finite() }),
    z.object({ k: z.literal('ref'), q: z.string().min(1).max(64) }),
    z.object({ k: z.literal('op'), op: z.enum(['+', '-', '*', '/']), a: fieldExprInner, b: fieldExprInner }),
  ]),
);
const fieldExprSchema = fieldExprInner.refine((e) => exprDepth(e) <= 30, trK("Die Formel ist zu lang."));

type ExprIn = { k: 'num'; v: number } | { k: 'ref'; q: string } | { k: 'sum'; q: string } | { k: 'op'; op: '+' | '-' | '*' | '/'; a: ExprIn; b: ExprIn };
const formExprSchema: z.ZodType<ExprIn> = z.lazy(() =>
  z.union([
    z.object({ k: z.literal('num'), v: z.number().finite() }),
    z.object({ k: z.literal('ref'), q: fid }),
    z.object({ k: z.literal('sum'), q: fid }),
    z.object({ k: z.literal('op'), op: z.enum(['+', '-', '*', '/']), a: formExprSchema, b: formExprSchema }),
  ]),
);

const formQuestionSchema = z.object({
  kind: z.literal('question'),
  id: fid,
  type: z.enum(['text', 'longtext', 'email', 'phone', 'url', 'number', 'currency', 'choice', 'multichoice', 'yesno', 'confirm', 'date', 'datetime', 'file', 'rating', 'calc', 'info']),
  label: z.string().max(300),
  help: z.string().max(2000).optional(),
  placeholder: z.string().max(200).optional(),
  prefill: z.string().max(40).optional(),
  required: z.boolean().optional(),
  visibleIf: cond,
  requiredIf: cond,
  minLength: z.number().int().min(0).max(20000).optional(),
  maxLength: z.number().int().min(1).max(20000).optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  decimals: z.number().int().min(0).max(6).optional(),
  unit: z.string().max(20).optional(),
  options: z
    .array(z.object({ id: fid, label: z.string().max(200), visibleIf: cond }))
    .max(50)
    .optional(),
  display: z.enum(['auto', 'radio', 'select']).optional(),
  minSelect: z.number().int().min(0).max(50).optional(),
  maxSelect: z.number().int().min(1).max(50).optional(),
  notBefore: fid.optional(),
  maxFiles: z.number().int().min(1).max(10).optional(),
  maxSizeMb: z.number().int().min(1).max(10).optional(),
  accept: z.array(z.enum(['image', 'pdf', 'text'])).max(3).optional(),
  formula: formExprSchema.optional(),
  lowLabel: z.string().max(60).optional(),
  highLabel: z.string().max(60).optional(),
});
const formSectionSchema = z.object({
  kind: z.literal('section'),
  id: fid,
  title: z.string().max(200),
  help: z.string().max(2000).optional(),
  visibleIf: cond,
  repeat: z.object({ min: z.number().int().min(0).max(20), max: z.number().int().min(1).max(20), itemLabel: z.string().max(60) }).nullable().optional(),
  items: z.array(formQuestionSchema).max(30),
});
const uuidOrPh = z.string().min(1).max(64);
export const formDefinitionSchema = z.object({
  schemaVersion: z.literal(1),
  title: z.string().trim().min(1).max(200),
  intro: z.string().max(4000),
  pages: z
    .array(z.object({ id: fid, title: z.string().max(200), visibleIf: cond, items: z.array(z.union([formQuestionSchema, formSectionSchema])).max(100) }))
    .min(1)
    .max(15),
  mapping: z.object({
    columnId: uuidOrPh.nullable(),
    columnConfirmed: z.boolean(),
    placement: z.enum(['top', 'bottom']),
    title: z.string().max(500),
    description: z.object({ mode: z.enum(['summary', 'none']), questionIds: z.array(fid).max(100).nullable().optional() }),
    fields: z.array(z.object({ fieldId: uuidOrPh, q: fid, options: z.record(fid, z.string().max(64)).nullable().optional() })).max(50),
    start: z.object({ q: fid }).nullable().optional(),
    due: z.union([z.object({ q: fid }), z.object({ days: z.number().int().min(0).max(365) })]).nullable().optional(),
    labelIds: z.array(uuidOrPh).max(30),
    priority: z.number().int().min(0).max(4),
    assigneeIds: z.array(uuidOrPh).max(20),
    coverQ: fid.nullable().optional(),
    cardTemplateId: z.string().uuid().nullable().optional(),
    contactQ: fid.nullable().optional(),
  }),
  routes: z
    .array(
      z.object({
        id: fid,
        name: z.string().trim().min(1).max(80),
        when: formConditionSchema,
        columnId: uuidOrPh.nullable().optional(),
        labels: z.object({ mode: z.enum(['add', 'replace']), ids: z.array(uuidOrPh).max(30) }).nullable().optional(),
        assignees: z.object({ mode: z.enum(['add', 'replace']), ids: z.array(uuidOrPh).max(20) }).nullable().optional(),
        priority: z.number().int().min(0).max(4).nullable().optional(),
        dueDays: z.number().int().min(0).max(365).nullable().optional(),
      }),
    )
    .max(30),
  confirmation: z.object({ text: z.string().max(1000), expectation: z.string().max(300).optional() }),
  tests: z
    .array(z.object({ id: fid, name: z.string().trim().min(1).max(80), answers: z.record(z.string(), z.unknown()) }))
    .max(20),
});

export const formNotifySchema = z.object({
  userIds: z.array(z.string().min(1).max(64)).max(50).default([]),
  groupIds: z.array(z.string().uuid()).max(50).default([]),
});
export const formAccessSchema = z.object({
  /** Interne Einreichende: ganzes Team, Gruppen, einzelne Konten */
  allTeam: z.boolean().default(false),
  groupIds: z.array(z.string().uuid()).max(50).default([]),
  userIds: z.array(z.string().min(1).max(64)).max(200).default([]),
});
export const createFormSchema = z.object({
  title: z.string().trim().min(1).max(200),
  template: z.string().max(40).optional(),
  columnId: z.string().uuid(),
});
export const saveFormDraftSchema = z.object({ definition: formDefinitionSchema, revision: z.number().int().min(0) });
export const publishFormSchema = z.object({ revision: z.number().int().min(0) });
export const formSessionSaveSchema = z.object({ answers: z.record(z.string(), z.unknown()), revision: z.number().int().min(0) });
export const formSubmitSchema = z.object({ answers: z.record(z.string(), z.unknown()), attempt: z.string().min(8).max(64) });

/* ---------- Erscheinungsbild (Branding) ---------- */
const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, trK("Farbe als HEX-Wert, z. B. #3b5bdb")).transform((v) => v.toLowerCase());
const assetId = z.string().uuid();
export const brandingValuesSchema = z.object({
  logo: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('inherit') }),
    z.object({ mode: z.literal('none') }),
    z.object({ mode: z.literal('custom'), main: assetId, dark: assetId.nullable().optional(), mark: assetId.nullable().optional() }),
  ]),
  accent: z.discriminatedUnion('mode', [z.object({ mode: z.literal('inherit') }), z.object({ mode: z.literal('custom'), hex: hexColor })]),
  header: z.enum(['inherit', 'neutral', 'tinted']),
  background: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('inherit') }),
    z.object({ mode: z.literal('neutral') }),
    z.object({ mode: z.literal('solid'), color: hexColor }),
    z.object({ mode: z.literal('gradient'), from: hexColor, to: hexColor }),
    z.object({
      mode: z.literal('image'),
      image: assetId,
      color: hexColor,
      focusX: z.number().min(0).max(100),
      focusY: z.number().min(0).max(100),
      dim: z.enum(['calm', 'balanced', 'strong']),
    }),
  ]),
});
export const saveBrandingSchema = z.object({ values: brandingValuesSchema, version: z.number().int().min(0) });
export const appearanceSchema = z.object({ theme: z.enum(['system', 'light', 'dark']), hideDecor: z.boolean() });

/* ---------- Karten-Export (Z01) ---------- */
export const boardFilterSchema = viewConfigSchema.shape.filter;
export const cardExportSchema = z.object({
  scope: z.enum(['filtered', 'selected', 'all']),
  filter: viewConfigSchema.shape.filter.optional(),
  cardIds: z.array(z.string().uuid()).max(5000).optional(),
  includeArchived: z.boolean().default(false),
  fields: z.array(z.string().max(80)).min(1).max(80),
});

/* ---------- Profil ---------- */
const profText = (max: number) => z.string().trim().max(max).default('');
export const userProfileSchema = z.object({
  company: profText(100),
  department: profText(100),
  jobTitle: profText(100),
  phone: z.string().trim().max(40).regex(/^[0-9+()\/.\s-]*$/, trK("Bitte nur Ziffern, Leerzeichen und + ( ) / - verwenden.")).default(''),
  mobile: z.string().trim().max(40).regex(/^[0-9+()\/.\s-]*$/, trK("Bitte nur Ziffern, Leerzeichen und + ( ) / - verwenden.")).default(''),
  location: profText(100),
  website: z
    .string()
    .trim()
    .max(200)
    .refine((v) => v === '' || /^https?:\/\/[^\s]+$/i.test(v), trK("Bitte eine Adresse mit https:// angeben."))
    .default(''),
  about: profText(500),
  visible: z.boolean().default(true),
});

/* ---------- Übersichten (Dashboard) ---------- */
const dashBoardsSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('all') }),
  z.object({ mode: z.literal('selected'), ids: z.array(z.string().uuid()).max(200) }),
  z.object({ mode: z.literal('area'), areaId: z.string().uuid() }),
  z.object({ mode: z.literal('team'), teamId: z.string().uuid() }),
]);
const dashFilterShape = {
  boards: dashBoardsSchema,
  assignees: z.array(z.string().min(1).max(64)).max(50),
  priority: z.array(z.number().int().min(0).max(4)).max(5),
  due: z.array(z.enum(['overdue', 'today', 'week', 'later', 'none'])).max(5),
  days: z.number().int().refine((d) => (DASH_DAYS as readonly number[]).includes(d), trK("Ungültiger Zeitraum")),
  fields: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(60),
        op: z.enum(['is', 'empty', 'filled', 'gte', 'lte', 'contains']),
        value: z.union([z.string().max(200), z.number(), z.boolean(), z.null()]),
        map: z
          .array(z.object({ boardId: z.string().uuid(), fieldId: z.string().uuid(), optionId: z.string().max(64).nullable().optional() }).strict())
          .max(50)
          .refine((m) => new Set(m.map((x) => x.boardId)).size === m.length, trK("Je Board nur eine Zuordnung")),
      }).strict(),
    )
    .max(5)
    .optional(),
};
export const dashFilterSchema = z.object(dashFilterShape);
const rows = z.number().int().min(1).max(MAX_ROWS);
const widgetBase = {
  id: z.string().regex(/^[A-Za-z0-9_-]{6,40}$/),
  size: z.union(WIDGET_SIZES.map((n) => z.literal(n)) as unknown as [z.ZodLiteral<4>, z.ZodLiteral<6>, z.ZodLiteral<12>]),
  title: z.string().trim().max(80).nullable(),
  filter: z.object(dashFilterShape).partial().strict(),
};
const empty = z.object({}).strict();
export const widgetSchema = z.discriminatedUnion('type', [
  z.object({
    ...widgetBase,
    type: z.literal('metric'),
    config: z
      .object({
        agg: z.enum(['sum', 'avg', 'min', 'max', 'count']),
        map: z
          .array(z.object({ boardId: z.string().min(1).max(64), fieldId: z.string().min(1).max(64), labelIds: z.array(z.string().min(1).max(64)).max(20).optional() }).strict())
          .max(50)
          .refine((m) => new Set(m.map((x) => x.boardId)).size === m.length, trK("Je Board nur eine Zuordnung")),
        groupBy: z.enum(['none', 'column', 'assignee', 'label', 'month']),
        cards: z.enum(['open', 'all']),
        target: z.number().finite().min(-1e12).max(1e12).nullable(),
        /** 0.86: Zielrichtung – neutral (Standard), erreichen (mehr ist gut), Obergrenze (mehr ist schlecht) */
        targetMode: z.enum(['neutral', 'reach', 'limit']).optional(),
      })
      .strict(),
  }),
  z.object({
    ...widgetBase,
    type: z.literal('calendar'),
    config: z
      .object({
        range: z.enum(CAL_RANGES),
        dates: z.enum(CAL_DATES),
        look: z.enum(CAL_LOOKS),
        show: z.array(z.enum(CAL_SHOW)).max(CAL_SHOW.length).refine((a) => new Set(a).size === a.length, trK("Doppelte Angabe")),
        color: z.enum(CAL_COLORS),
        done: z.boolean(),
        hours: z.tuple([z.number().int().min(0).max(23), z.number().int().min(1).max(24)]).refine(([a, b]) => b - a >= 4, trK("Das Zeitraster umfasst mindestens 4 Stunden.")),
      })
      .strict(),
  }),
  z.object({
    ...widgetBase,
    type: z.literal('distribution'),
    config: z.object({ by: z.enum(DIST_BY), chart: z.enum(['bars', 'donut']), cards: z.enum(['open', 'all']), rows }).strict(),
  }),
  z.object({ ...widgetBase, type: z.literal('trend'), config: z.object({ interval: z.enum(['week', 'month']), stock: z.boolean() }).strict() }),
  z.object({ ...widgetBase, type: z.literal('punctuality'), config: z.object({ interval: z.enum(['week', 'month']), groupBy: z.enum(['none', 'assignee', 'board']) }).strict() }),
  z.object({ ...widgetBase, type: z.literal('workload'), config: z.object({ measure: z.enum(['cards', 'estimate']), unassigned: z.boolean(), rows }).strict() }),
  z.object({ ...widgetBase, type: z.literal('timeStats'), config: z.object({ people: z.enum(['me', 'all']), groupBy: z.enum(['week', 'board', 'person', 'card']) }).strict() }),
  z.object({ ...widgetBase, type: z.literal('deadlines'), config: empty }),
  z.object({ ...widgetBase, type: z.literal('tasks'), config: z.object({ rows, sort: z.enum(['due', 'priority', 'updated']) }).strict() }),
  z.object({ ...widgetBase, type: z.literal('blocked'), config: z.object({ rows }).strict() }),
  z.object({ ...widgetBase, type: z.literal('ready'), config: z.object({ rows }).strict() }),
  z.object({ ...widgetBase, type: z.literal('agenda'), config: z.object({ days: z.union([z.literal(7), z.literal(14), z.literal(30)]), rows }).strict() }),
  z.object({
    ...widgetBase,
    type: z.literal('boards'),
    config: z.object({ source: z.enum(['favorites', 'recent', 'selected']), boardIds: z.array(z.string().uuid()).max(50), rows }).strict(),
  }),
  z.object({ ...widgetBase, type: z.literal('flow'), config: empty }),
  z.object({ ...widgetBase, type: z.literal('time'), config: empty }),
  z.object({ ...widgetBase, type: z.literal('activity'), config: z.object({ rows }).strict() }),
  z.object({
    ...widgetBase,
    type: z.literal('links'),
    config: z.object({
      items: z
        .array(
          z.object({
            title: z.string().trim().min(1).max(80),
            url: z.string().trim().max(500).refine((u) => !!safeLink(u), trK("Nur Adressen in KaBa (/…) oder https://")),
          }),
        )
        .max(12),
    }).strict(),
  }),
]);
export const dashboardConfigSchema = z.object({
  title: z.string().trim().min(1).max(80),
  filter: dashFilterSchema,
  widgets: z
    .array(widgetSchema)
    .max(MAX_WIDGETS)
    .refine((ws) => new Set(ws.map((w) => w.id)).size === ws.length, trK("Doppelte Baustein-ID")),
});
export const saveDashboardSchema = dashboardConfigSchema.extend({ expectedVersion: z.number().int().min(1) });
export const createDashboardSchema = z.object({
  template: z.enum(['arbeitstag', 'team', 'veranstaltung', 'planung', 'leer']).default('arbeitstag'),
  title: z.string().trim().min(1).max(80).optional(),
  copyOf: z.string().uuid().optional(),
  /** gemeinsame Übersicht für ein Team (nur Teamadministration) */
  teamId: z.string().uuid().optional(),
});
export const dashboardDataSchema = z.object({
  filter: dashFilterSchema,
  widgets: z.array(widgetSchema).max(MAX_WIDGETS),
  /** zuletzt geöffnete Boards (liegen im Gerät) */
  recentBoardIds: z.array(z.string().uuid()).max(20).default([]),
});
/** 0.86: Karten hinter einer Kennzahl (ganze Auswahl oder eine Gruppe) */
export const dashboardMetricItemsSchema = z.object({
  filter: dashFilterSchema,
  widget: widgetSchema,
  group: z.string().max(200).nullable().default(null),
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(50).default(50),
});
const dayKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(plausibleDate, DATE_RANGE_TEXT);
/** 0.87: Kalenderbaustein für einen anderen Zeitraum (Blättern) */
export const dashboardCalendarSchema = z.object({
  filter: dashFilterSchema,
  widget: widgetSchema,
  anchor: dayKeySchema,
});
/** 0.87: Karten hinter einer Gruppe einer Statistik (Verteilung, Auslastung, Termintreue) */
export const dashboardGroupItemsSchema = z.object({
  filter: dashFilterSchema,
  widget: widgetSchema,
  key: z.string().min(1).max(200),
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(50).default(50),
});
export const dashboardItemsSchema = z.object({
  filter: dashFilterSchema,
  set: z.enum(['overdue', 'today', 'week', 'none', 'open', 'blocked', 'waiting', 'ready']),
  sort: z.enum(['due', 'priority', 'updated']).default('due'),
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(50).default(50),
});
export const dashboardPrefsSchema = z.object({
  startDashboardId: z.string().uuid().nullable().optional(),
  lastDashboardId: z.string().uuid().nullable().optional(),
  /** Reihenfolge am Handy für eine Übersicht setzen (leere Liste = wie am Desktop) */
  mobileOrder: z.object({ dashboardId: z.string().uuid(), widgetIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{6,40}$/)).max(20) }).optional(),
});

/* ---------- PDF-Berichte ---------- */
const sheetOptionsSchema = z.object({
  checklist: z.boolean(),
  dependencies: z.boolean(),
  images: z.boolean(),
  attachments: z.boolean(),
  comments: z.boolean(),
});
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
/** Optionen eines Boardberichts – auch als persönliche Berichtsvorlage gespeichert (ohne Karten-IDs) */
const boardReportOptions = {
  layout: z.enum(['table', 'sheets']),
  landscape: z.boolean().default(false),
  groupBy: z.enum(['column', 'none']).default('column'),
  summary: z.boolean().default(true),
  options: sheetOptionsSchema,
  /** Logo und Farbe des Boards verwenden */
  branding: z.boolean().default(true),
  /** Zusätzlich Kanban-Seiten (Spalten nebeneinander, klar paginiert) */
  kanban: z.boolean().default(false),
  /** Kompakt: weniger Abstände und Ränder, gleiche Schriftgrößen */
  compact: z.boolean().default(false),
};
const dashboardReportOptions = {
  widgetIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{6,40}$/)).min(1).max(20),
  /** Listen vollständig statt nur der sichtbaren Zeilen (bis 200 je Baustein) */
  fullLists: z.boolean().default(false),
  branding: z.boolean().default(true),
  /** Kompakt: weniger Abstände und Ränder, gleiche Schriftgrößen */
  compact: z.boolean().default(false),
};
export const reportRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('card'), requestId, cardId: z.string().uuid(), options: sheetOptionsSchema, branding: z.boolean().default(true) }),
  cardExportSchema.extend({ kind: z.literal('board'), requestId, boardId: z.string().uuid(), ...boardReportOptions }),
  z.object({
    kind: z.literal('dashboard'),
    requestId,
    dashboardId: z.string().uuid(),
    recentBoardIds: z.array(z.string().uuid()).max(20).default([]),
    ...dashboardReportOptions,
  }),
]);
/** Persönliche Berichtsvorlage: gespeicherte Optionen, keine Daten; „Frist: diese Woche“ wird beim Abruf neu aufgelöst */
export const boardTemplateConfigSchema = z.object({
  format: z.enum(['csv', 'pdf']),
  scope: z.enum(['filtered', 'all']),
  filter: viewConfigSchema.shape.filter.optional(),
  includeArchived: z.boolean().default(false),
  fields: z.array(z.string().max(80)).min(1).max(80),
  ...boardReportOptions,
});
export const dashboardTemplateConfigSchema = z.object(dashboardReportOptions);
export const reportTemplateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('board'), name: z.string().trim().min(1).max(80), targetId: z.string().uuid(), config: boardTemplateConfigSchema }),
  z.object({ kind: z.literal('dashboard'), name: z.string().trim().min(1).max(80), targetId: z.string().uuid(), config: dashboardTemplateConfigSchema }),
]);
export type ReportRequest = z.infer<typeof reportRequestSchema>;

/** 0.60: Zustandsregel auf Karten anwenden, die schon passen (ausdrücklich, nach Vorschau) */
/** 0.63: Knopf an der Karte ausführen; `opId` gegen Doppelklick und Wiederholung */
export const automationRunSchema = z.object({ cardId: z.string().uuid(), opId: z.string().min(8).max(64).optional() });
export const automationApplySchema = z.object({
  cardIds: z.array(z.string().uuid()).min(1).max(500),
  expectedRevision: z.number().int().min(1),
});

/* ---------- Serien (0.66) ---------- */

const ymdSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmmSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const weekdaySchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7)]);

export const seriesRuleSchema = z.object({
  v: z.literal(1),
  mode: z.enum(['afterCompletion', 'calendarAfterCompletion', 'calendar']),
  pattern: z.object({
    freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
    interval: z.number().int().min(1).max(99),
    weekdays: z.array(weekdaySchema).max(7).optional(),
    monthMode: z.enum(['day', 'weekday']).optional(),
    day: z.number().int().min(-1).max(31).optional(),
    nth: z.number().int().min(-1).max(5).optional(),
    weekday: weekdaySchema.optional(),
    month: z.number().int().min(1).max(12).optional(),
    missingDay: z.enum(['last', 'skip']).optional(),
  }),
  start: ymdSchema,
  time: hhmmSchema.nullable(),
  startOffsetDays: z.number().int().min(0).max(365).nullable(),
  startTime: z.union([z.literal('due'), z.literal('allDay'), hhmmSchema]),
  end: z.discriminatedUnion('type', [
    z.object({ type: z.literal('never') }),
    z.object({ type: z.literal('until'), date: ymdSchema }),
    z.object({ type: z.literal('count'), count: z.number().int().min(1).max(1000) }),
  ]),
  skips: z.array(ymdSchema).max(500),
  leadDays: z.number().int().min(0).max(60),
  catchUp: z.enum(['skip', 'latest', 'limited']),
  targetColumnId: z.string().uuid().nullable(),
  adjust: z
    .object({ weekends: z.boolean(), holidays: holidayRegionSchema.nullable(), mode: z.enum(['before', 'after', 'skip']) })
    .optional(),
  copy: z.object({
    description: z.boolean(),
    labels: z.boolean(),
    assignees: z.boolean(),
    fields: z.boolean(),
    estimate: z.boolean(),
    checklist: z.boolean(),
  }),
});

export const seriesCreateSchema = z.object({ rule: seriesRuleSchema });
export const seriesUpdateSchema = z.object({
  expectedVersion: z.number().int(),
  rule: seriesRuleSchema.optional(),
  status: z.enum(['active', 'paused', 'ended']).optional(),
});
export const seriesCardSchema = z.object({ cardId: z.string().uuid() });
