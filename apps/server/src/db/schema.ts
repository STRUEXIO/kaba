import { sql } from 'drizzle-orm';
import { customType, type AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ActivityType, Cover, EmailPrefs, Recurrence, FieldOption, FieldType, LabelColor, ColumnColor, ColumnGate, FieldConfig, NotificationType, Role, ViewConfig, NotifyPrefs, CardTemplateData, BoardTemplateData, AutomationTrigger, AutomationCondition, AutomationAction, ConditionGroup, AutomationFactsSnapshot, TeamRole, GrantSource, GroupColor, ReminderScope, ReminderTrigger, ReminderStage, ReminderChannels, FormDefinition, FormAnswers, CardTemplateSnapshot, Appearance, NavigationPrefs, BrandingValues, BrandScope, UserProfile, DashboardScope, DashFilter, Widget, ExportJobStatus, SeriesRule, CalendarFeedDates } from '@kaba/shared';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Positionsschlüssel (Fractional Indexing) müssen Byte für Byte sortiert werden
 * ("Zz" < "a0"). Mit einer Sprach-Collation wie de_DE/en_US sortiert PostgreSQL
 * Groß-/Kleinbuchstaben gemischt und die Reihenfolge stimmt nicht mehr. Darum
 * steht die Collation fest an der Spalte – unabhängig von der Datenbank-Locale.
 */
const positionText = customType<{ data: string; notNull: true }>({
  dataType: () => 'text COLLATE "C"',
});

/** Binärdaten (Yjs-Stand der Beschreibung) */
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: (v) => Buffer.from(v),
  fromDriver: (v) => new Uint8Array(v),
});

/* ---------- Better Auth ---------- */

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  /** Instanz-Administration (das Konto aus der Einrichtung ist Admin) */
  isAdmin: boolean('is_admin').notNull().default(false),
  /** Persönliche Einstellungen, z. B. E-Mail-Benachrichtigungen */
  prefs: jsonb('prefs').$type<Partial<NotifyPrefs>>().notNull().default(sql`'{}'::jsonb`),
  /** Gast ohne Konto (über einen Gastlink, Better-Auth-Plugin „anonymous“) */
  isAnonymous: boolean('is_anonymous').notNull().default(false),
  /** Persönliche Darstellung: Hell/Dunkel/System, dekorative Bilder */
  appearance: jsonb('appearance').$type<Partial<Appearance>>().notNull().default(sql`'{}'::jsonb`),
  /** Persönliche Sichtbarkeit zusätzlicher Navigationsbereiche */
  navigationPrefs: jsonb('navigation_prefs').$type<Partial<NavigationPrefs>>().notNull().default(sql`'{}'::jsonb`),
  /** Freiwillige Profilangaben (Kontakt, Firma, Funktion …) */
  profile: jsonb('profile').$type<Partial<UserProfile>>().notNull().default(sql`'{}'::jsonb`),
});

export const session = pgTable('session', {
  id: text('id').primaryKey(),
  expiresAt: ts('expires_at').notNull(),
  token: text('token').notNull().unique(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
});

export const account = pgTable('account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: ts('access_token_expires_at'),
  refreshTokenExpiresAt: ts('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const verification = pgTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: ts('expires_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Passkeys (Better-Auth-Plugin „passkey“) */
export const passkey = pgTable(
  'passkey',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    credentialID: text('credential_id').notNull(),
    counter: integer('counter').notNull(),
    deviceType: text('device_type').notNull(),
    backedUp: boolean('backed_up').notNull(),
    transports: text('transports'),
    createdAt: ts('created_at'),
    aaguid: text('aaguid'),
  },
  (t) => [index('passkey_user_idx').on(t.userId), index('passkey_credential_idx').on(t.credentialID)],
);

/* ---------- KaBa ---------- */

export const board = pgTable('board', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  description: text('description'),
  background: text('background'),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  archivedAt: ts('archived_at'),
  /** Team des Boards; null = ohne Team (Bestand vor 0.23 bzw. persönliches Board) */
  teamId: uuid('team_id').references((): AnyPgColumn => team.id, { onDelete: 'set null' }),
  /** Notfallsperre (L03): seit wann ohne aktiven Besitzer – dann für alle schreibgeschützt (Sicht board_access) */
  ownerMissingSince: ts('owner_missing_since'),
  /** Person, deren Sperre den Besitz beendet hat (nur für die Wiederherstellung) */
  ownerMissingUser: text('owner_missing_user').references(() => user.id, { onDelete: 'set null' }),
  /**
   * Ablage (Bericht „Boardstruktur“): Bereich und optional ein Ordner darin; beides leer =
   * „Nicht einsortiert“. Nie kaskadierend löschen (RESTRICT); Ordner gehört zum Bereich und der
   * Bereich zum Team des Boards – über zusammengesetzte Fremdschlüssel in 0024_areas.sql.
   */
  areaId: uuid('area_id').references((): AnyPgColumn => area.id, { onDelete: 'restrict' }),
  folderId: uuid('folder_id').references((): AnyPgColumn => folder.id, { onDelete: 'restrict' }),
  /** Gegen gleichzeitige Verschiebungen: jede Ablageänderung erhöht die Version */
  placementVersion: integer('placement_version').notNull().default(0),
  /** 0.67: Vorlage, aus der das Board entstand („builtin:…“ oder ID einer eigenen Vorlage), und ihre Fassung */
  sourceTemplateId: text('source_template_id'),
  sourceTemplateVersion: integer('source_template_version'),
  /** 0.89 (K1): erwartetes Ergebnis (optional, knapp) und Versionsstand des Board-Kontexts */
  outcome: text('outcome'),
  contextVersion: integer('context_version').notNull().default(0),
  /** 0.90 (K3): Beteiligte ohne Konto eingeschaltet (Standard aus – schlichte Boards bleiben schlicht) */
  participantsEnabled: boolean('participants_enabled').notNull().default(false),
});

/* ---------- 0.25: Bereiche und Ordner ---------- */

export const area = pgTable(
  'area',
  {
    icon: text('icon').$type<import('@kaba/shared').SymbolId>(),
    color: text('color'),
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references((): AnyPgColumn => team.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    version: integer('version').notNull().default(0),
  },
  (t) => [index('area_team_idx').on(t.teamId), uniqueIndex('area_id_team_idx').on(t.id, t.teamId)],
);

export const areaMember = pgTable(
  'area_member',
  {
    areaId: uuid('area_id')
      .notNull()
      .references(() => area.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: text('role').$type<'manager' | 'member'>().notNull().default('member'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.areaId, t.userId] }), index('area_member_user_idx').on(t.userId)],
);

export const folder = pgTable(
  'folder',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    areaId: uuid('area_id')
      .notNull()
      .references(() => area.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    version: integer('version').notNull().default(0),
  },
  (t) => [uniqueIndex('folder_name_idx').on(t.areaId, sql`lower(${t.name})`), uniqueIndex('folder_id_area_idx').on(t.id, t.areaId)],
);


/* ---------- 0.23: Teams, Gruppen, Freigaben ---------- */

export const team = pgTable('team', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description'),
  /** 0.57: Wer die Team-Bibliothek ändern darf */
  libraryEdit: text('library_edit').$type<'admins' | 'members'>().notNull().default('admins'),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const teamMember = pgTable(
  'team_member',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: text('role').$type<TeamRole>().notNull(),
    invitedBy: text('invited_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index('team_member_user_idx').on(t.userId)],
);

export const teamGroup = pgTable(
  'team_group',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    color: text('color').$type<GroupColor>().notNull().default('gray'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('team_group_name_idx').on(t.teamId, sql`lower(${t.name})`)],
);

export const groupMember = pgTable(
  'group_member',
  {
    groupId: uuid('group_id')
      .notNull()
      .references(() => teamGroup.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index('group_member_user_idx').on(t.userId)],
);

/** Ausdrücklicher Zugangsentzug: kein Zugriff auf Boards dieses Teams über irgendeine Quelle */
export const teamAccessBlock = pgTable(
  'team_access_block',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] })],
);

export const teamInvitation = pgTable(
  'team_invitation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').$type<TeamRole>().notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: ts('expires_at'),
    invitedBy: text('invited_by').references(() => user.id, { onDelete: 'set null' }),
    /** Geplante Gruppen: werden erst mit dem Beitritt wirksam; gelöschte Gruppen entfallen (L01) */
    groupIds: uuid('group_ids').array().notNull().default(sql`'{}'::uuid[]`),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('team_invitation_email_idx').on(t.teamId, t.email), uniqueIndex('team_invitation_token_idx').on(t.tokenHash)],
);

/**
 * Freigabe eines Boards mit Herkunft: direkt an eine Person, an eine Gruppe oder als Beitritt einer
 * Person über einen Gastlink (Rolle und Gültigkeit kommen dann vom Link). Die effektive Rolle ist
 * die höchste gültige Quelle (Sicht `board_access`).
 */
export const boardGrant = pgTable(
  'board_grant',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    source: text('source').$type<GrantSource>().notNull(),
    /** Für direkte Freigaben; bei Links die Rolle zum Zeitpunkt des Beitritts (maßgeblich ist der Link) */
    role: text('role').$type<Role>().notNull(),
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    groupId: uuid('group_id').references(() => teamGroup.id, { onDelete: 'cascade' }),
    linkId: uuid('link_id').references((): AnyPgColumn => shareLink.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('board_grant_user_idx').on(t.boardId, t.userId).where(sql`source = 'user'`),
    uniqueIndex('board_grant_group_idx').on(t.boardId, t.groupId).where(sql`source = 'group'`),
    uniqueIndex('board_grant_link_idx').on(t.boardId, t.userId, t.linkId).where(sql`source = 'link'`),
    index('board_grant_user_lookup_idx').on(t.userId),
    index('board_grant_group_lookup_idx').on(t.groupId),
    index('board_grant_link_lookup_idx').on(t.linkId),
    check(
      'board_grant_target_chk',
      sql`(source = 'user' and user_id is not null and group_id is null and link_id is null)
        or (source = 'group' and group_id is not null and user_id is null and link_id is null)
        or (source = 'link' and user_id is not null and link_id is not null and group_id is null)`,
    ),
    check('board_grant_owner_chk', sql`role <> 'owner' or source = 'user'`),
  ],
);

/** Effektive Rolle je Board und Person (Sicht, in der Migration 0021 angelegt) */
export const boardAccess = pgView('board_access', {
  boardId: uuid('board_id').notNull(),
  userId: text('user_id').notNull(),
  role: text('role').$type<Role>().notNull(),
}).existing();

/** Persönliche Einstellungen je Board (unabhängig davon, woher der Zugriff kommt) */
export const boardUserPref = pgTable(
  'board_user_pref',
  {
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Als Favorit markiert (gehört zum Konto, gilt auf allen Geräten) */
    favoriteAt: ts('favorite_at'),
  },
  (t) => [primaryKey({ columns: [t.boardId, t.userId] })],
);

/** Protokoll der Verwaltungsänderungen (Teamrollen, Gruppen, Freigaben, Sperren, Übernahmen) */
export const auditEvent = pgTable(
  'audit_event',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    teamId: uuid('team_id').references(() => team.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').references(() => user.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    before: jsonb('before'),
    after: jsonb('after'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('audit_event_team_idx').on(t.teamId, t.createdAt), index('audit_event_board_idx').on(t.boardId, t.createdAt)],
);

/** Einladung per E-Mail: wird bei Registrierung in eine Mitgliedschaft umgewandelt */
export const invitation = pgTable(
  'invitation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').$type<Role>().notNull(),
    invitedBy: text('invited_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    /** SHA-256 des Einladungstokens (Klartext steht nur im Link) */
    tokenHash: text('token_hash'),
    expiresAt: ts('expires_at'),
  },
  (t) => [
    uniqueIndex('invitation_board_email_idx').on(t.boardId, t.email),
    uniqueIndex('invitation_token_idx').on(t.tokenHash),
  ],
);

export const column = pgTable(
  'board_column',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    position: positionText('position').notNull(),
    wipLimit: integer('wip_limit'),
    /** Spaltenregeln (Definition of Done): wann darf eine Karte rein, wann raus */
    entryRule: text('entry_rule'),
    exitRule: text('exit_rule'),
    /** Auswertung: noch nicht begonnen (backlog) oder in Arbeit (active); leer = Vorschlag (erste Spalte backlog) */
    flowStage: text('flow_stage').$type<'backlog' | 'active'>(),
    /** 0.49: Farbe der Spalte (Labelfarbe, ab 0.51 auch `brand` oder `#rrggbb`) */
    color: text('color').$type<ColumnColor>(),
    icon: text('icon').$type<import('@kaba/shared').SymbolId>(),
    /** 0.79: verbindliche Spaltenregeln (Bedingungen, eigener Hinweis, Übergehen durch Besitzer) */
    entryGate: jsonb('entry_gate').$type<ColumnGate>(),
    exitGate: jsonb('exit_gate').$type<ColumnGate>(),
    /** 0.81: beim Hineinziehen nach Feldern fragen; Schreibschutz (nur Kommentare, Besitzer dürfen ändern) */
    entryAsk: jsonb('entry_ask').$type<{ fieldIds: string[]; required: string[] }>(),
    locked: boolean('locked').notNull().default(false),
    /** 0.82: Summenlimit (Hinweis im Spaltenkopf) */
    sumLimit: jsonb('sum_limit').$type<{ fieldId: string; max: number }>(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('column_board_idx').on(t.boardId)],
);

export const card = pgTable(
  'card',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    columnId: uuid('column_id')
      .notNull()
      .references(() => column.id, { onDelete: 'no action' }), // nie still Karten mitlöschen (R04)
    position: positionText('position').notNull(),
    title: text('title').notNull(),
    description: text('description'),
    startAt: ts('start_at'),
    /** Start mit Uhrzeit (Zeitpunkt); sonst Kalenderdatum wie eine ganztägige Frist */
    startHasTime: boolean('start_has_time').notNull().default(false),
    dueAt: ts('due_at'),
    dueHasTime: boolean('due_has_time').notNull().default(false),
    priority: smallint('priority').notNull().default(0),
    blocked: boolean('blocked').notNull().default(false),
    blockedReason: text('blocked_reason'),
    blockedAt: ts('blocked_at'),
    /** Übergaben (A01/A02): seit wann startbereit; die Phase zählt jeden Übergang nicht bereit → bereit */
    readySince: ts('ready_since'),
    readyPhase: integer('ready_phase').notNull().default(0),
    /** Eintritt in die aktuelle Spalte (Spaltenregeln: erneuter Eintritt ist ein neues Ereignis, P07) */
    columnEnteredAt: ts('column_entered_at'),
    /** 0.62: letzte Bearbeitung durch eine Person (Karte, Kommentar, Datei, Zeit) – Automationen und Öffnen zählen nicht */
    lastActivityAt: ts('last_activity_at'),
    completedAt: ts('completed_at'),
    /** Zeitpunkt der Fristerinnerung (wird bei Friständerung zurückgesetzt) */
    dueReminderSentAt: ts('due_reminder_sent_at'),
    cover: jsonb('cover').$type<Cover | null>(),
    /** Kurzform der Serie für ältere Clients (Symbol, alte Bearbeitung); maßgeblich ist `series_id` (0.66) */
    recurrence: jsonb('recurrence').$type<Recurrence | null>(),
    /** 0.66: Serie und Vorkommen (Kalenderdatum JJJJ-MM-TT) – eindeutig je Serie */
    seriesId: uuid('series_id').references((): AnyPgColumn => cardSeries.id, { onDelete: 'set null' }),
    occurrenceKey: text('occurrence_key'),
    estimateMinutes: integer('estimate_minutes'),
    custom: jsonb('custom').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    version: integer('version').notNull().default(1),
    /** 0.48: zählt jede Änderung der Beschreibung (auch gemeinsames Bearbeiten, das `version` nicht erhöht) */
    descriptionRev: integer('description_rev').notNull().default(0),
    /**
     * 0.59: Stand der Karte beim letzten Abgleich für Automationen (Spalte, Erledigt, Labels, eigene
     * Felder, Dateien). `emitCard` vergleicht dagegen und erzeugt daraus fachliche Ereignisse – gleich
     * für jeden Schreibweg. null = noch kein Abgleich (erster Abgleich erzeugt keine Ereignisse).
     */
    automationFacts: jsonb('automation_facts').$type<AutomationFactsSnapshot>(),
    /** Hauptverantwortliche Person (immer auch unter den Zuständigen) */
    ownerId: text('owner_id').references(() => user.id, { onDelete: 'set null' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    archivedAt: ts('archived_at'),
  },
  (t) => [
    index('card_board_idx').on(t.boardId),
    index('card_column_idx').on(t.columnId, t.position),
    uniqueIndex('card_series_occurrence_idx').on(t.seriesId, t.occurrenceKey).where(sql`${t.seriesId} is not null`),
  ],
);

/**
 * 0.66: Serie wiederkehrender Karten (Prüfbericht 0.63, Paket 3). Regel typisiert und versioniert
 * (`SeriesRule`), Zeitzone fest an der Serie, Vorlage für den Inhalt künftiger Karten. Erzeugt wird unter
 * Zeilensperre der Serie; `card(series_id, occurrence_key)` ist eindeutig – nie doppelte Vorkommen.
 */
export const cardSeries = pgTable(
  'card_series',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    rule: jsonb('rule').$type<SeriesRule>().notNull(),
    version: integer('version').notNull().default(1),
    timeZone: text('time_zone').notNull(),
    status: text('status', { enum: ['active', 'paused', 'ended', 'blocked'] }).notNull().default('active'),
    statusReason: text('status_reason'),
    /** Inhalt künftiger Karten (aus einer Karte übernommen) */
    template: jsonb('template').$type<SeriesTemplate>().notNull(),
    lastKey: text('last_key'),
    generated: integer('generated').notNull().default(0),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('card_series_board_idx').on(t.boardId), index('card_series_status_idx').on(t.status)],
);

export interface SeriesTemplate {
  title: string;
  description: string | null;
  priority: number;
  labelIds: string[];
  assigneeIds: string[];
  custom: Record<string, unknown>;
  estimateMinutes: number | null;
  checklist: string[];
  coverColor: Cover | null;
}

/**
 * 0.48: Yjs-Stand der gerade gemeinsam bearbeiteten Beschreibung. Gilt nur, solange `rev` der
 * `description_rev` der Karte entspricht – jede andere Änderung der Beschreibung macht ihn ungültig.
 */
export const cardYdoc = pgTable('card_ydoc', {
  cardId: uuid('card_id')
    .primaryKey()
    .references(() => card.id, { onDelete: 'cascade' }),
  docId: uuid('doc_id').notNull(),
  rev: integer('rev').notNull(),
  state: bytea('state').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Statushistorie: Grundlage für Durchlaufzeit und Alter (Flow-Kennzahlen) */
export const cardColumnHistory = pgTable(
  'card_column_history',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    fromColumnId: uuid('from_column_id'),
    toColumnId: uuid('to_column_id').notNull(),
    actorId: text('actor_id'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('card_history_card_idx').on(t.cardId)],
);

export const label = pgTable(
  'label',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    name: text('name').notNull().default(''),
    color: text('color').$type<LabelColor>().notNull(),
  },
  (t) => [index('label_board_idx').on(t.boardId)],
);

export const cardLabel = pgTable(
  'card_label',
  {
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    labelId: uuid('label_id')
      .notNull()
      .references(() => label.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.cardId, t.labelId] })],
);

export const cardAssignee = pgTable(
  'card_assignee',
  {
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.cardId, t.userId] })],
);

export const checklistItem = pgTable(
  'checklist_item',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    done: boolean('done').notNull().default(false),
    position: positionText('position').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('checklist_card_idx').on(t.cardId)],
);

export interface AttachmentVariants {
  /** Breite → Dateiname */
  webp?: Record<string, string>;
  /** Großvariante ließ sich nicht erzeugen – nicht erneut versuchen */
  noLarge?: boolean;
  /** 0.92: HEIC/HEIF ließ sich nicht lesen – Nachrüsten nicht erneut versuchen */
  noHeif?: boolean;
}

export const attachment = pgTable(
  'attachment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    uploaderId: text('uploader_id').references(() => user.id, { onDelete: 'set null' }),
    filename: text('filename').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    width: integer('width'),
    height: integer('height'),
    placeholder: text('placeholder'),
    variants: jsonb('variants').$type<AttachmentVariants>().notNull().default(sql`'{}'::jsonb`),
    storageKey: text('storage_key').notNull(),
    status: text('status').$type<'processing' | 'ready' | 'failed'>().notNull().default('processing'),
    /** Gehört zu einem Kommentar (wird mit ihm veröffentlicht und gelöscht) */
    commentId: uuid('comment_id').references((): AnyPgColumn => comment.id, { onDelete: 'set null' }),
    /** Für einen noch nicht gesendeten Kommentar hochgeladen: nur für den Hochladenden sichtbar */
    draft: boolean('draft').notNull().default(false),
    /** 0.54: aus der Dateibibliothek übernommen (teilt deren Binärdatei; Bibliothekseintrag darf verschwinden) */
    libraryFileId: uuid('library_file_id').references((): AnyPgColumn => libraryFile.id, { onDelete: 'set null' }),
    /** 0.89 (K2): Bedeutung an dieser Karte – Briefing, Referenz, Ergebnis (keine Freigabe) */
    relevance: text('relevance').$type<'briefing' | 'reference' | 'result'>(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('attachment_card_idx').on(t.cardId), index('attachment_comment_idx').on(t.commentId), index('attachment_storage_idx').on(t.storageKey)],
);

/**
 * 0.54: Dateibibliothek eines Boards – Ordner (bis 4 Ebenen) und dauerhaft abgelegte Dateien, unabhängig
 * von Karten. Kartenanhänge aus der Bibliothek verweisen auf dieselbe Binärdatei (storage_key); gelöscht
 * wird eine Binärdatei erst, wenn kein Anhang und kein Bibliothekseintrag mehr darauf zeigt.
 */
export const libraryFolder = pgTable(
  'library_folder',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Genau eins von beiden: Board-Bibliothek oder (0.57) Team-Bibliothek */
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id').references(() => team.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => libraryFolder.id, { onDelete: 'no action' }),
    name: text('name').notNull(),
    /** 0.57: Freigabe für Boards des Teams (nur Team-Ordner der obersten Ebene wirksam) */
    publish: text('publish').$type<'none' | 'all' | 'boards'>().notNull().default('none'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('library_folder_board_idx').on(t.boardId, t.parentId),
    index('library_folder_team_idx').on(t.teamId, t.parentId),
    check('library_folder_owner', sql`num_nonnulls(${t.boardId}, ${t.teamId}) = 1`),
  ],
);

/** 0.57: Ausgewählte Boards, für die ein Team-Ordner freigegeben ist (`publish = 'boards'`) */
export const libraryFolderBoard = pgTable(
  'library_folder_board',
  {
    folderId: uuid('folder_id')
      .notNull()
      .references(() => libraryFolder.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.folderId, t.boardId] }), index('library_folder_board_board_idx').on(t.boardId)],
);

export const libraryFile = pgTable(
  'library_file',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id').references(() => team.id, { onDelete: 'cascade' }),
    folderId: uuid('folder_id').references(() => libraryFolder.id, { onDelete: 'no action' }),
    name: text('name').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    width: integer('width'),
    height: integer('height'),
    placeholder: text('placeholder'),
    variants: jsonb('variants').$type<AttachmentVariants>().notNull().default(sql`'{}'::jsonb`),
    storageKey: text('storage_key').notNull(),
    uploaderId: text('uploader_id').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    /** Papierkorb: keine neue Verwendung, vorhandene Kartenanhänge bleiben */
    trashedAt: ts('trashed_at'),
    /** 0.55: Nummer der aktuellen Fassung; ältere stehen in library_file_version */
    version: integer('version').notNull().default(1),
  },
  (t) => [
    index('library_file_board_idx').on(t.boardId, t.folderId),
    index('library_file_team_idx').on(t.teamId, t.folderId),
    index('library_file_storage_idx').on(t.storageKey),
    index('library_file_trash_idx').on(t.trashedAt),
    check('library_file_owner', sql`num_nonnulls(${t.boardId}, ${t.teamId}) = 1`),
  ],
);

/**
 * 0.55: Ältere Fassungen einer Bibliotheksdatei. „Neue Fassung hochladen“ schiebt die bisherige
 * hierher; Kartenanhänge behalten ihre Fassung, bis jemand sie bewusst aktualisiert.
 */
export const libraryFileVersion = pgTable(
  'library_file_version',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fileId: uuid('file_id')
      .notNull()
      .references(() => libraryFile.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id').references(() => team.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    name: text('name').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    width: integer('width'),
    height: integer('height'),
    placeholder: text('placeholder'),
    variants: jsonb('variants').$type<AttachmentVariants>().notNull().default(sql`'{}'::jsonb`),
    storageKey: text('storage_key').notNull(),
    uploaderId: text('uploader_id').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('library_version_file_idx').on(t.fileId, t.version), index('library_version_storage_idx').on(t.storageKey)],
);

/**
 * Dauerhaftes Ereignisprotokoll. Jede Änderung schreibt hier in derselben
 * Transaktion; NOTIFY weckt nur die Verteiler. Clients holen nach einem
 * Verbindungsabbruch alle Ereignisse ab ihrer letzten ID nach.
 */
export const boardEvent = pgTable(
  'board_event',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    actorId: text('actor_id'),
    opId: text('op_id'),
    entityId: text('entity_id'),
    payload: jsonb('payload'),
    createdAt: ts('created_at').notNull().defaultNow(),
    /**
     * Reihenfolge pro Board in Commit-Reihenfolge. Wird erst beim Commit von einem Trigger
     * vergeben (Migration 0007); bis dahin null und für Leser unsichtbar.
     */
    seq: bigint('seq', { mode: 'number' }),
  },
  (t) => [
    index('board_event_board_idx').on(t.boardId, t.id),
    index('board_event_op_idx').on(t.opId),
    uniqueIndex('board_event_board_seq_idx').on(t.boardId, t.seq),
  ],
);

/* ---------- v0.2: Zusammenarbeit ---------- */

export const comment = pgTable(
  'comment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    authorId: text('author_id').references(() => user.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    /** 1 = reiner Text, 2 = HTML aus dem Editor (siehe shared/commentContent.ts) */
    format: smallint('format').$type<1 | 2>().notNull().default(1),
    mentionIds: jsonb('mention_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** Vom Client vergeben: erneutes Senden desselben Kommentars legt keinen zweiten an */
    clientId: text('client_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
    editedAt: ts('edited_at'),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    index('comment_card_idx').on(t.cardId, t.createdAt),
    uniqueIndex('comment_client_idx').on(t.authorId, t.clientId).where(sql`client_id is not null`),
  ],
);

/** Änderungsverlauf je Karte (getrennt von Kommentaren lesbar) */
export const cardActivity = pgTable(
  'card_activity',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    actorId: text('actor_id'),
    type: text('type').$type<ActivityType>().notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('card_activity_card_idx').on(t.cardId, t.id)],
);

/** Wer über eine Karte benachrichtigt wird */
export const cardWatcher = pgTable(
  'card_watcher',
  {
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.cardId, t.userId] })],
);

export const notification = pgTable(
  'notification',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    type: text('type').$type<NotificationType>().notNull(),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    cardId: uuid('card_id').references(() => card.id, { onDelete: 'cascade' }),
    actorId: text('actor_id').references(() => user.id, { onDelete: 'set null' }),
    /** Bei Kommentaren und Erwähnungen: der Kommentar (Link öffnet ihn direkt) */
    commentId: uuid('comment_id').references(() => comment.id, { onDelete: 'set null' }),
    text: text('text'),
    readAt: ts('read_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    /** E-Mail erledigt (verschickt oder bewusst übersprungen) */
    emailedAt: ts('emailed_at'),
    /** Push erledigt (verschickt oder in Ruhezeit übersprungen) */
    pushedAt: ts('pushed_at'),
    /** Aus einer Erinnerungsregel (Ausführung) */
    runId: bigint('run_id', { mode: 'number' }).references((): AnyPgColumn => reminderRun.id, { onDelete: 'set null' }),
    /** Push in Ruhezeiten: frühestens dann (Erinnerungen warten statt zu verfallen, K01/K02) */
    pushAfter: ts('push_after'),
    /** Überlappende Regeln: dieselbe Meldung pro Person und Zeitpunkt nur einmal (T02) */
    dedupeKey: text('dedupe_key'),
  },
  (t) => [
    index('notification_user_idx').on(t.userId, t.id),
    index('notification_pending_email_idx').on(t.createdAt).where(sql`${t.emailedAt} is null and ${t.readAt} is null`),
    index('notification_push_after_idx').on(t.pushAfter).where(sql`${t.pushAfter} is not null and ${t.pushedAt} is null`),
    uniqueIndex('notification_dedupe_idx').on(t.userId, t.dedupeKey).where(sql`${t.dedupeKey} is not null`),
  ],
);

/* ---------- 0.26: Erinnerungen, Eskalationen, Übergaben ---------- */

export const reminderRule = pgTable(
  'reminder_rule',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    /** leer = Boardstandard (gilt für alle Karten) */
    cardId: uuid('card_id').references(() => card.id, { onDelete: 'cascade' }),
    scope: text('scope').$type<ReminderScope>().notNull(),
    /** persönliche Regel: nur diese Person */
    ownerId: text('owner_id').references(() => user.id, { onDelete: 'cascade' }),
    overridesRuleId: uuid('overrides_rule_id').references((): AnyPgColumn => reminderRule.id, { onDelete: 'cascade' }),
    name: text('name'),
    enabled: boolean('enabled').notNull().default(true),
    trigger: jsonb('trigger').$type<ReminderTrigger>().notNull(),
    stages: jsonb('stages').$type<ReminderStage[]>().notNull(),
    channels: jsonb('channels').$type<ReminderChannels>().notNull(),
    onlyOpen: boolean('only_open').notNull().default(true),
    includeActor: boolean('include_actor').notNull().default(false),
    timeZone: text('time_zone').notNull(),
    version: integer('version').notNull().default(1),
    /** zuletzt für alle betroffenen Karten geplante Version (Neuplanung nach Änderung) */
    plannedVersion: integer('planned_version').notNull().default(0),
    /** aus der früheren festen 24-Stunden-Erinnerung übernommen (T03) */
    legacy: boolean('legacy').notNull().default(false),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('reminder_rule_board_idx').on(t.boardId),
    index('reminder_rule_card_idx').on(t.cardId),
    uniqueIndex('reminder_rule_override_idx').on(t.cardId, t.overridesRuleId).where(sql`${t.overridesRuleId} is not null`),
    check('reminder_rule_scope_chk', sql`(scope = 'board' and card_id is null and owner_id is null) or (scope = 'card' and card_id is not null and owner_id is null) or (scope = 'personal' and card_id is not null and owner_id is not null)`),
  ],
);

export const reminderRun = pgTable(
  'reminder_run',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => reminderRule.id, { onDelete: 'cascade' }),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    stage: smallint('stage').notNull(),
    occurrence: smallint('occurrence').notNull().default(0),
    /** Bezug: Fristrevision, Ereignis oder Bereitschaftsphase – veraltete Bezüge werden nicht gesendet */
    ref: text('ref').notNull(),
    runKey: text('run_key').notNull(),
    /** auslösende Person bei Ereignisregeln (wird ohne „mitbenachrichtigen“ ausgelassen) */
    actorId: text('actor_id'),
    dueAt: ts('due_at').notNull(),
    status: text('status').$type<'pending' | 'done' | 'skipped' | 'failed' | 'cancelled'>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lockedUntil: ts('locked_until'),
    /** verständlicher Grund bzw. Ergebnis */
    result: text('result'),
    createdAt: ts('created_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    uniqueIndex('reminder_run_key_idx').on(t.runKey),
    index('reminder_run_due_idx').on(t.dueAt).where(sql`${t.status} = 'pending'`),
    index('reminder_run_rule_card_idx').on(t.ruleId, t.cardId),
  ],
);

export const customField = pgTable(
  'custom_field',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: text('type').$type<FieldType>().notNull(),
    options: jsonb('options').$type<FieldOption[]>().notNull().default(sql`'[]'::jsonb`),
    position: positionText('position').notNull(),
    showOnCard: boolean('show_on_card').notNull().default(false),
    pinned: boolean('pinned').notNull().default(false),
    /** 0.80: Einstellungen je Feldtyp (Freigabe; später Einheit, Auswertung, Formel) */
    config: jsonb('config').$type<FieldConfig>(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('custom_field_board_idx').on(t.boardId)],
);

/* ---------- v0.3: Instanz-Einstellungen und E-Mail ---------- */

/** Schlüssel-Wert-Einstellungen der Instanz (im Admin-Bereich pflegbar, ENV nur Fallback) */
export const instanceSetting = pgTable('instance_setting', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  updatedBy: text('updated_by'),
});

/** Ausgehende E-Mails: werden im Hintergrund mit Wiederholung verschickt */
export const mailOutbox = pgTable(
  'mail_outbox',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    to: text('to').notNull(),
    subject: text('subject').notNull(),
    html: text('html').notNull(),
    text: text('text').notNull(),
    status: text('status').$type<'pending' | 'sent' | 'failed' | 'cancelled'>().notNull().default('pending'),
    /** Benachrichtigungsmail: Empfänger und zugrunde liegende Meldungen – vor jedem Versuch neu geprüft (F01) */
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    notificationIds: bigint('notification_ids', { mode: 'number' }).array(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    createdAt: ts('created_at').notNull().defaultNow(),
    sentAt: ts('sent_at'),
  },
  (t) => [index('mail_outbox_pending_idx').on(t.status, t.nextAttemptAt)],
);

/* ---------- v0.4: Zeiterfassung ---------- */

export const timeEntry = pgTable(
  'time_entry',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    startedAt: ts('started_at').notNull().defaultNow(),
    /** null = Timer läuft */
    endedAt: ts('ended_at'),
    minutes: integer('minutes').notNull().default(0),
    note: text('note'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('time_entry_card_idx').on(t.cardId),
    index('time_entry_user_idx').on(t.userId),
    // Höchstens ein laufender Timer pro Person
    uniqueIndex('time_entry_running_idx').on(t.userId).where(sql`${t.endedAt} is null`),
  ],
);

/* ---------- v0.5: gespeicherte Ansichten ---------- */

export const savedView = pgTable(
  'saved_view',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    /** null = geteilte Ansicht (für alle im Board) */
    ownerId: text('owner_id').references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    config: jsonb('config').$type<ViewConfig>().notNull(),
    position: positionText('position').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('saved_view_board_idx').on(t.boardId)],
);

/* ---------- v0.6: Web-Push ---------- */

export const pushSubscription = pgTable(
  'push_subscription',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastUsedAt: ts('last_used_at'),
  },
  (t) => [uniqueIndex('push_subscription_endpoint_idx').on(t.endpoint), index('push_subscription_user_idx').on(t.userId)],
);

/* ---------- v0.8: Vorlagen und Automationen ---------- */

export const cardTemplate = pgTable(
  'card_template',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    data: jsonb('data').$type<CardTemplateData>().notNull(),
    position: positionText('position').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('card_template_board_idx').on(t.boardId)],
);

export const boardTemplate = pgTable('board_template', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  data: jsonb('data').$type<BoardTemplateData>().notNull(),
  /** true = für alle auf der Instanz (von Admins freigegeben) */
  shared: boolean('shared').notNull().default(false),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'cascade' }),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const automation = pgTable(
  'automation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    trigger: jsonb('trigger').$type<AutomationTrigger>().notNull(),
    conditions: jsonb('conditions').$type<AutomationCondition[]>().notNull().default(sql`'[]'::jsonb`),
    /** 0.59: Bedingungsgruppe (Regelversion 2); null = Version 1 (`conditions` als „alle“) */
    when: jsonb('when').$type<ConditionGroup>(),
    actions: jsonb('actions').$type<AutomationAction[]>().notNull(),
    /** 0.59: Regelvertrag (1 = bisher, 2 = Gruppen und neue Bausteine) */
    schemaVersion: integer('schema_version').notNull().default(1),
    /** 0.59: zählt jede Änderung – schützt vor gleichzeitigem Bearbeiten (`expectedRevision`) */
    revision: integer('revision').notNull().default(1),
    /** 0.59: 'event' (bei einem Ereignis); 'state' („Sobald erfüllt“) folgt mit Paket B */
    mode: text('mode').$type<'event' | 'state'>().notNull().default('event'),
    /** 0.60: Zustandsregel nur einmal je Karte */
    once: boolean('once').notNull().default(false),
    /** 0.61: Zeitzone der Regel (Termine, Kalendertage); null = Zeitzone der Instanz */
    timeZone: text('time_zone'),
    runCount: integer('run_count').notNull().default(0),
    lastRunAt: ts('last_run_at'),
    lastError: text('last_error'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('automation_board_idx').on(t.boardId)],
);

/**
 * 0.60: Zustand je Zustandsregel und Karte. Eine Zustandsphase ist ein Übergang „nicht erfüllt → erfüllt“
 * (`phase` zählt hoch). `ranPhase` = zuletzt erfolgreich verarbeitete Phase (auch die Ausgangsbasis beim
 * Anlegen/Aktivieren/Ändern gilt als verarbeitet – nie rückwirkend); `failedPhase` = Phase mit
 * fehlgeschlagenem Lauf (wird beim nächsten Abgleich mit demselben Schlüssel wiederholt).
 */
export const automationState = pgTable(
  'automation_state',
  {
    automationId: uuid('automation_id')
      .notNull()
      .references(() => automation.id, { onDelete: 'cascade' }),
    /**
     * Bewusst ohne Fremdschlüssel: Die Fremdschlüsselprüfung sperrt die Kartenzeile (KEY SHARE) und würde
     * mit `FOR UPDATE` der Kartenänderungen in Deadlocks laufen. Verwaiste Zeilen räumt
     * `cleanupAutomationStates` stündlich weg.
     */
    cardId: uuid('card_id').notNull(),
    satisfied: boolean('satisfied').notNull(),
    phase: integer('phase').notNull().default(0),
    ranPhase: integer('ran_phase').notNull().default(0),
    failedPhase: integer('failed_phase'),
    ranOnce: boolean('ran_once').notNull().default(false),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.automationId, t.cardId] }), index('automation_state_card_idx').on(t.cardId)],
);

/**
 * 0.61: geplante Zeitpunkte je Regel und Karte – `date`: „Start/Frist erreicht“ (mit Abstand und
 * Wiederholung), `recheck`: erneute Prüfung einer Zustandsregel an der nächsten Zeitgrenze (Termin, laufender
 * Timer). `ref` = Bezugstermin und Regelrevision: ändert sich der Termin, wird neu geplant, und der alte
 * Zeitpunkt entfällt. Ausgeführt wird höchstens einmal je `ref`/`occurrence` (Schlüssel in automation_run).
 */
export const automationJob = pgTable(
  'automation_job',
  {
    automationId: uuid('automation_id')
      .notNull()
      .references(() => automation.id, { onDelete: 'cascade' }),
    /** ohne Fremdschlüssel wie automation_state (Sperrreihenfolge); Aufräumen stündlich */
    cardId: uuid('card_id').notNull(),
    kind: text('kind', { enum: ['date', 'recheck'] }).notNull(),
    runAt: ts('run_at').notNull(),
    ref: text('ref').notNull().default(''),
    occurrence: integer('occurrence').notNull().default(0),
    /** pending → done | missed | failed */
    status: text('status', { enum: ['pending', 'done', 'missed', 'failed'] }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.automationId, t.cardId, t.kind] }), index('automation_job_due_idx').on(t.status, t.runAt), index('automation_job_card_idx').on(t.cardId)],
);

/** Ausführungen (Protokoll) – key verhindert Wiederholung, z. B. „überfällig“ je Frist */
export const automationRun = pgTable(
  'automation_run',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    automationId: uuid('automation_id')
      .notNull()
      .references(() => automation.id, { onDelete: 'cascade' }),
    cardId: uuid('card_id').references(() => card.id, { onDelete: 'cascade' }),
    key: text('key'),
    ok: boolean('ok').notNull().default(true),
    message: text('message'),
    /**
     * 0.63: Ergebnis – changed (ausgeführt, etwas geändert), unchanged (ausgeführt, nichts zu ändern),
     * failed, waiting (Bezug fehlt), missed (Zeitpunkt verpasst), aborted (Laufgrenze), blocked (Board gesperrt)
     */
    result: text('result'),
    /** 0.59: auslösendes Ereignis (Typ) und Regelrevision beim Lauf */
    event: text('event'),
    revision: integer('revision'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [
    index('automation_run_automation_idx').on(t.automationId, t.id),
    uniqueIndex('automation_run_key_idx').on(t.automationId, t.cardId, t.key),
  ],
);

/* ---------- v0.9: Kalender-Feeds, API-Tokens, Webhooks ---------- */

/** Geheimer Abo-Link für Kalender (nur Hash gespeichert) */
export const feedToken = pgTable(
  'feed_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** null = „Meine Fristen“ über alle Boards */
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    /** 0.73: welche Daten das Abo zeigt – nur Fristen, Start und Frist einzeln oder Zeitraum als Block */
    dates: text('dates').$type<CalendarFeedDates>().notNull().default('due'),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastUsedAt: ts('last_used_at'),
  },
  (t) => [uniqueIndex('feed_token_hash_idx').on(t.tokenHash), uniqueIndex('feed_token_scope_idx').on(t.userId, t.boardId)],
);

export const apiToken = pgTable(
  'api_token',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Anfang des Tokens zum Wiedererkennen (kaba_xxxx…) */
    prefix: text('prefix').notNull(),
    tokenHash: text('token_hash').notNull(),
    /** read = nur lesen; write = alles, was die Person darf */
    scope: text('scope').$type<'read' | 'write'>().notNull().default('read'),
    expiresAt: ts('expires_at'),
    lastUsedAt: ts('last_used_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('api_token_hash_idx').on(t.tokenHash), index('api_token_user_idx').on(t.userId)],
);

export const webhook = pgTable(
  'webhook',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    /** Signaturschlüssel, verschlüsselt (KABA_SECRET) */
    secretEnc: text('secret_enc').notNull(),
    /** Ereignisgruppen: card, column, comment, members, board (leer = alle) */
    events: jsonb('events').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    enabled: boolean('enabled').notNull().default(true),
    /** Bis zu welcher Ereignis-seq ausgeliefert (geordnete Zustellung) */
    cursor: bigint('cursor', { mode: 'number' }).notNull().default(0),
    failCount: integer('fail_count').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at'),
    lastStatus: integer('last_status'),
    lastError: text('last_error'),
    lastDeliveryAt: ts('last_delivery_at'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('webhook_board_idx').on(t.boardId)],
);

export const webhookDelivery = pgTable(
  'webhook_delivery',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    webhookId: uuid('webhook_id')
      .notNull()
      .references(() => webhook.id, { onDelete: 'cascade' }),
    eventSeq: bigint('event_seq', { mode: 'number' }),
    eventType: text('event_type').notNull(),
    status: integer('status'),
    error: text('error'),
    durationMs: integer('duration_ms'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('webhook_delivery_webhook_idx').on(t.webhookId, t.id)],
);

/* ---------- v0.10: Gastzugang ---------- */

/** Gastlink: wer ihn öffnet, kommt mit dieser Rolle ins Board – mit Konto oder als Gast mit Namen */
export const shareLink = pgTable(
  'share_link',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    /** Bezeichnung für die Besitzer, z. B. „Agentur Müller“ */
    name: text('name').notNull(),
    role: text('role').$type<'viewer' | 'commenter' | 'editor'>().notNull(),
    tokenHash: text('token_hash').notNull(),
    /** Verschlüsselt, damit Besitzer den Link erneut kopieren können */
    tokenEnc: text('token_enc').notNull(),
    expiresAt: ts('expires_at'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastUsedAt: ts('last_used_at'),
  },
  (t) => [uniqueIndex('share_link_hash_idx').on(t.tokenHash), index('share_link_board_idx').on(t.boardId)],
);

/* ---------- v0.14: Abhängigkeiten ---------- */

/** card wartet auf dependsOn (beide im selben Board, keine Kreise) */
export const cardDependency = pgTable(
  'card_dependency',
  {
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    dependsOnId: uuid('depends_on_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.cardId, t.dependsOnId] }), index('card_dependency_on_idx').on(t.dependsOnId)],
);

/* ---------- v0.30: Formulare ---------- */

export type FormStatus = 'draft' | 'active' | 'paused' | 'archived';
export type FormPauseReason = 'manual' | 'owner_lost' | 'board_archived' | 'repair' | 'link_replaced';
export interface FormAccess {
  allTeam: boolean;
  groupIds: string[];
  userIds: string[];
}
export interface FormNotify {
  userIds: string[];
  groupIds: string[];
}

/** Formular eines Boards: Entwurf, aktive Version, Zugang und Laufzeitregeln */
export const boardForm = pgTable(
  'board_form',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: text('status').$type<FormStatus>().notNull().default('draft'),
    pauseReason: text('pause_reason').$type<FormPauseReason>(),
    draft: jsonb('draft').$type<FormDefinition>().notNull(),
    draftRevision: integer('draft_revision').notNull().default(0),
    activeVersionId: uuid('active_version_id'),
    access: jsonb('access').$type<FormAccess>().notNull().default(sql`'{"allTeam":false,"groupIds":[],"userIds":[]}'::jsonb`),
    /** Öffentlicher Formularlink (0.31) */
    publicEnabled: boolean('public_enabled').notNull().default(false),
    linkTokenHash: text('link_token_hash'),
    /** Verschlüsselt, damit Besitzer den Link erneut kopieren können */
    linkTokenEnc: text('link_token_enc'),
    /** Erhöht sich beim Ersetzen des Links: ältere öffentliche Sitzungen werden ungültig (A03) */
    linkGen: integer('link_gen').notNull().default(0),
    linkCreatedAt: ts('link_created_at'),
    opensAt: ts('opens_at'),
    closesAt: ts('closes_at'),
    closedMessage: text('closed_message'),
    maxSubmissions: integer('max_submissions'),
    dailyLimit: integer('daily_limit'),
    submissionCount: integer('submission_count').notNull().default(0),
    /** 0.108: Nach dem letzten Platz weiter annehmen – auf die Warteliste statt „voll“ */
    waitlist: boolean('waitlist').notNull().default(false),
    /** Einsendungen ohne Platz (auch wenn ihre Karte inzwischen gelöscht ist); belegt = submissionCount − waitlistCount */
    waitlistCount: integer('waitlist_count').notNull().default(0),
    /** 0.108: Webseiten (https://…), die das öffentliche Formular einbetten dürfen; leer = keine */
    embedOrigins: jsonb('embed_origins').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    notify: jsonb('notify').$type<FormNotify>().notNull().default(sql`'{"userIds":[],"groupIds":[]}'::jsonb`),
    /** Reparaturbedürftig: Gründe, warum die Annahme blockiert ist */
    repairIssues: jsonb('repair_issues').$type<string[] | null>(),
    publishedBy: text('published_by').references(() => user.id, { onDelete: 'set null' }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('board_form_board_idx').on(t.boardId), uniqueIndex('board_form_link_idx').on(t.linkTokenHash)],
);

/** Unveränderliche veröffentlichte Version */
export const formVersion = pgTable(
  'form_version',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    formId: uuid('form_id')
      .notNull()
      .references(() => boardForm.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    definition: jsonb('definition').$type<FormDefinition>().notNull(),
    snapshot: jsonb('snapshot').$type<CardTemplateSnapshot | null>(),
    publishedBy: text('published_by').references(() => user.id, { onDelete: 'set null' }),
    publishedAt: ts('published_at').notNull().defaultNow(),
    withdrawnAt: ts('withdrawn_at'),
  },
  (t) => [uniqueIndex('form_version_number_idx').on(t.formId, t.number)],
);

/** Ausfüllsitzung: Entwurf genau einer Version, noch keine Karte */
export const formSession = pgTable(
  'form_session',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    formId: uuid('form_id')
      .notNull()
      .references(() => boardForm.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id')
      .notNull()
      .references(() => formVersion.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    /** Öffentliche Sitzung: Hash des Cookie-Werts */
    publicHash: text('public_hash'),
    linkGen: integer('link_gen'),
    /** Zusätzliche Prüfung bei Auffälligkeit (D02): Hash der erwarteten Antwort */
    challenge: text('challenge'),
    challengeHash: text('challenge_hash'),
    /** Fortsetzen auf einem anderen Gerät (E01): Einmal-Token und Ablauf */
    resumeHash: text('resume_hash'),
    resumeExpiresAt: ts('resume_expires_at'),
    answers: jsonb('answers').$type<FormAnswers>().notNull().default(sql`'{}'::jsonb`),
    revision: integer('revision').notNull().default(0),
    expiresAt: ts('expires_at').notNull(),
    submittedAt: ts('submitted_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('form_session_user_idx').on(t.formId, t.userId), uniqueIndex('form_session_public_idx').on(t.publicHash)],
);

/** Datei einer Ausfüllsitzung; wird erst bei der Annahme zum Kartenanhang */
export const formUpload = pgTable(
  'form_upload',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => formSession.id, { onDelete: 'cascade' }),
    questionKey: text('question_key').notNull(),
    filename: text('filename').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    width: integer('width'),
    height: integer('height'),
    placeholder: text('placeholder'),
    variants: jsonb('variants').$type<AttachmentVariants>().notNull().default(sql`'{}'::jsonb`),
    storageKey: text('storage_key').notNull(),
    status: text('status').$type<'ready' | 'quarantine' | 'failed'>().notNull(),
    attachmentId: uuid('attachment_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('form_upload_session_idx').on(t.sessionId)],
);

/** Angenommene Einsendung: Nachweis der Antworten und der Zuordnung */
export const formSubmission = pgTable(
  'form_submission',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    formId: uuid('form_id')
      .notNull()
      .references(() => boardForm.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id')
      .notNull()
      .references(() => formVersion.id, { onDelete: 'cascade' }),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').notNull(),
    seq: integer('seq').notNull(),
    attempt: text('attempt').notNull(),
    payloadHash: text('payload_hash').notNull(),
    answers: jsonb('answers').$type<FormAnswers>().notNull(),
    result: jsonb('result').$type<Record<string, unknown>>().notNull(),
    submitterId: text('submitter_id').references(() => user.id, { onDelete: 'set null' }),
    contact: text('contact'),
    /** 0.108: wartet auf einen Platz; Nachrücken setzt das zurück */
    waitlisted: boolean('waitlisted').notNull().default(false),
    promotedAt: ts('promoted_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('form_submission_session_idx').on(t.sessionId),
    uniqueIndex('form_submission_card_idx').on(t.cardId),
    uniqueIndex('form_submission_seq_idx').on(t.formId, t.seq),
  ],
);

/** Bestätigungsmail nach Adressprüfung (E02) */
export const formConfirmation = pgTable(
  'form_confirmation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    submissionId: uuid('submission_id')
      .notNull()
      .references(() => formSubmission.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull(),
    verifiedAt: ts('verified_at'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('form_confirmation_token_idx').on(t.tokenHash), index('form_confirmation_submission_idx').on(t.submissionId)],
);

/** Zähler für Ratenlimits (D02): atomar je Schlüssel und Zeitfenster */
export const rateCounter = pgTable(
  'rate_counter',
  {
    key: text('key').notNull(),
    windowStart: ts('window_start').notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.key, t.windowStart] })],
);

/* ---------- Erscheinungsbild (Branding) ---------- */

/** Gestaltung einer Ebene: Installation (ohne Bezug), Team oder Board */
export const brandingConfig = pgTable(
  'branding_config',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scope: text('scope').$type<BrandScope>().notNull(),
    teamId: uuid('team_id').references(() => team.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    values: jsonb('values').$type<BrandingValues>().notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by').references(() => user.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('branding_config_instance_uq').on(t.scope).where(sql`${t.scope} = 'instance'`),
    uniqueIndex('branding_config_team_uq').on(t.teamId).where(sql`${t.teamId} is not null`),
    uniqueIndex('branding_config_board_uq').on(t.boardId).where(sql`${t.boardId} is not null`),
    check('branding_config_scope_ck', sql`(${t.scope} = 'instance' and ${t.teamId} is null and ${t.boardId} is null) or (${t.scope} = 'team' and ${t.teamId} is not null and ${t.boardId} is null) or (${t.scope} = 'board' and ${t.boardId} is not null and ${t.teamId} is null)`),
  ],
);

/** Logos und Hintergründe: eigene Medien, keine Kartenanhänge (T01) */
export const brandingAsset = pgTable(
  'branding_asset',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scope: text('scope').$type<BrandScope>().notNull(),
    teamId: uuid('team_id').references(() => team.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'logo' | 'background'>().notNull(),
    mime: text('mime').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    /** Varianten: Name → Speicherschlüssel (z. B. h96, w1600) */
    variants: jsonb('variants').$type<Record<string, string>>().notNull(),
    size: integer('size').notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('branding_asset_team_idx').on(t.teamId), index('branding_asset_board_idx').on(t.boardId)],
);

/* ---------- v0.36: Übersichten (Dashboard) ---------- */

/** Konfiguration einer Übersicht – nie Kartendaten. Genau ein gültiger Einsatzort. */
export const dashboard = pgTable(
  'dashboard',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scope: text('scope').$type<DashboardScope>().notNull(),
    ownerId: text('owner_id').references(() => user.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id').references(() => team.id, { onDelete: 'cascade' }),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    filter: jsonb('filter').$type<DashFilter>().notNull(),
    /** Bausteine in Lesereihenfolge (Desktop zeilenweise), jeweils mit stabiler ID und typgebundener Konfiguration */
    widgets: jsonb('widgets').$type<Widget[]>().notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    version: integer('version').notNull().default(1),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    updatedBy: text('updated_by').references(() => user.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('dashboard_owner_idx').on(t.ownerId),
    index('dashboard_team_idx').on(t.teamId),
    // höchstens eine Boardübersicht je Board
    uniqueIndex('dashboard_board_uq').on(t.boardId),
    check(
      'dashboard_scope_ck',
      sql`(${t.scope} = 'personal' and ${t.ownerId} is not null and ${t.teamId} is null and ${t.boardId} is null) or (${t.scope} = 'team' and ${t.teamId} is not null and ${t.ownerId} is null and ${t.boardId} is null) or (${t.scope} = 'board' and ${t.boardId} is not null and ${t.ownerId} is null and ${t.teamId} is null)`,
    ),
  ],
);

/** Persönliche Einstellungen zu Übersichten (kontoweit) */
export const dashboardPreference = pgTable('dashboard_preference', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  startDashboardId: uuid('start_dashboard_id').references(() => dashboard.id, { onDelete: 'set null' }),
  lastDashboardId: uuid('last_dashboard_id').references(() => dashboard.id, { onDelete: 'set null' }),
  /** Persönliche Reihenfolge am Handy je Übersicht: Dashboard-ID → Baustein-IDs */
  mobileOrder: jsonb('mobile_order').$type<Record<string, string[]>>().notNull().default(sql`'{}'::jsonb`),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/* ---------- v0.38: PDF-Berichte (Exportaufträge) ---------- */

/**
 * Exportauftrag (E04): Antragsteller, Typ, Optionen, Quellen, Stichtag. Die Datei liegt höchstens
 * 24 Stunden im Datenspeicher und wird nur über den angemeldeten Download ausgeliefert.
 */
export const exportJob = pgTable(
  'export_job',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    /** Idempotenz: dieselbe Anforderung zweimal ergibt denselben Auftrag */
    requestId: text('request_id').notNull(),
    kind: text('kind').$type<'card' | 'board' | 'dashboard'>().notNull(),
    title: text('title').notNull(),
    params: jsonb('params').$type<Record<string, unknown>>().notNull(),
    /** Enthaltene Quellen – vor jedem Download erneut geprüft */
    sources: jsonb('sources').$type<{ boardIds: string[]; cardIds: string[]; dashboardId?: string }>().notNull().default(sql`'{"boardIds":[],"cardIds":[]}'::jsonb`),
    status: text('status').$type<ExportJobStatus>().notNull().default('queued'),
    error: text('error'),
    fileKey: text('file_key'),
    size: integer('size'),
    pages: integer('pages'),
    timeZone: text('time_zone').notNull(),
    templateVersion: integer('template_version').notNull().default(1),
    createdAt: ts('created_at').notNull().defaultNow(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    expiresAt: ts('expires_at'),
  },
  (t) => [uniqueIndex('export_job_request_uq').on(t.userId, t.requestId), index('export_job_status_idx').on(t.status, t.createdAt)],
);

/** Persönliche Berichtsvorlagen (Z01): Optionen je Board bzw. Übersicht, nie Daten */
export const reportTemplate = pgTable(
  'report_template',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'board' | 'dashboard'>().notNull(),
    boardId: uuid('board_id').references(() => board.id, { onDelete: 'cascade' }),
    dashboardId: uuid('dashboard_id').references(() => dashboard.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    config: jsonb('config').$type<Record<string, unknown>>().notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('report_template_user_idx').on(t.userId),
    check(
      'report_template_target_ck',
      sql`(${t.kind} = 'board' and ${t.boardId} is not null and ${t.dashboardId} is null) or (${t.kind} = 'dashboard' and ${t.dashboardId} is not null and ${t.boardId} is null)`,
    ),
  ],
);

/* ---------- v0.56: KaBa-App (iOS/Android) ---------- */

/**
 * Einmalcodes der Browser-Anmeldung für die App: entstehen nach ausdrücklicher Bestätigung im
 * Browser, gelten 2 Minuten, werden genau einmal gegen eine eigene App-Sitzung getauscht (PKCE S256).
 * Gespeichert wird nur der Hash des Codes.
 */
export const mobileHandoff = pgTable(
  'mobile_handoff',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    challenge: text('challenge').notNull(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('mobile_handoff_expires_idx').on(t.expiresAt)],
);

/* ---------- 0.89: Board-Kontext und beschreibende Beziehungen ---------- */

/** K1: bis zu fünf wichtige Bezüge eines Boards – Karte, Bibliotheksdatei oder sicherer Link (nur Verweise) */
export const boardContextRef = pgTable(
  'board_context_ref',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    kind: text('kind').$type<'card' | 'file' | 'link'>().notNull(),
    cardId: uuid('card_id').references(() => card.id, { onDelete: 'cascade' }),
    libraryFileId: uuid('library_file_id').references(() => libraryFile.id, { onDelete: 'cascade' }),
    url: text('url'),
    title: text('title'),
    purpose: text('purpose'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('board_context_ref_board_idx').on(t.boardId, t.position)],
);

/**
 * K2: beschreibende Beziehung zwischen zwei Karten desselben Boards (keine Sperre). Höchstens eine je Paar
 * (Index über das ungeordnete Paar); „related“ wird mit from < to gespeichert.
 */
export const cardRelation = pgTable(
  'card_relation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    fromCardId: uuid('from_card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    toCardId: uuid('to_card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'related' | 'basis' | 'delivers'>().notNull(),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('card_relation_board_idx').on(t.boardId),
    index('card_relation_from_idx').on(t.fromCardId),
    index('card_relation_to_idx').on(t.toCardId),
    uniqueIndex('card_relation_pair_idx').on(sql`least(${t.fromCardId}, ${t.toCardId})`, sql`greatest(${t.fromCardId}, ${t.toCardId})`),
    check('card_relation_not_self', sql`${t.fromCardId} <> ${t.toCardId}`),
  ],
);

/* ---------- 0.90: Beteiligte ohne Konto ---------- */

/**
 * K3: Person oder Stelle ohne Konto, nur innerhalb eines Boards (kein Adressbuch, keine Kontaktdaten,
 * keine Verknüpfung mit Benutzerkonten, keine Zusammenführung nach Namen).
 */
export const boardParticipant = pgTable(
  'board_participant',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    organization: text('organization'),
    version: integer('version').notNull().default(0),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('board_participant_board_idx').on(t.boardId)],
);

/** K3: Beteiligung an einer Karte – Rolle und kurzer Beitrag; ohne Person = offener Rollenplatz */
export const cardParticipation = pgTable(
  'card_participation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('board_id')
      .notNull()
      .references(() => board.id, { onDelete: 'cascade' }),
    cardId: uuid('card_id')
      .notNull()
      .references(() => card.id, { onDelete: 'cascade' }),
    participantId: uuid('participant_id').references(() => boardParticipant.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    contribution: text('contribution'),
    position: integer('position').notNull().default(0),
    version: integer('version').notNull().default(0),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('card_participation_board_idx').on(t.boardId), index('card_participation_card_idx').on(t.cardId), index('card_participation_participant_idx').on(t.participantId)],
);

export * from '../planning/schema.js';
