/** Gespeicherte Verbindung zu einer selbst gehosteten Instanz (ohne Geheimnisse) */
export interface Connection {
  /** Lokale, zufällige ID – Schlüssel für Token, Cache, Outbox und Entwürfe */
  id: string;
  /** Normalisierte Basisadresse (Ursprung, ohne Pfad) */
  baseUrl: string;
  /** Bestätigte Kennung der Installation (GET /api/mobile/config) */
  instanceId: string;
  instanceName: string;
  /** Konto dieser Verbindung – bleibt nach dem Abmelden erhalten, damit erneut dasselbe Konto verlangt wird */
  account: { id: string; name: string; email: string };
  /** Gültige Sitzung vorhanden (Token in SecureStore) */
  signedIn: boolean;
  /** Markenfarbe der Installation (für Erkennung im Wechsler und Akzent) */
  accent?: string | null;
  /** Eigener Anzeigename auf diesem Gerät (optional) */
  label: string | null;
  createdAt: string;
  lastUsedAt: string;
}

/** Ablage der Verbindungsdaten (Gerät: SQLite) */
export interface ConnectionRepo {
  list(): Promise<Connection[]>;
  put(c: Connection): Promise<void>;
  remove(id: string): Promise<void>;
  getActiveId(): Promise<string | null>;
  setActiveId(id: string | null): Promise<void>;
}

/** Ablage der Geheimnisse (Gerät: SecureStore, Schlüssel mit Präfix je Verbindung) */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
