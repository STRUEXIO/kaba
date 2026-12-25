import { trK } from '../locale';
import type { MobileConfig } from '@kaba/shared/native';
import type { LoginResult } from './auth';
import type { Connection, ConnectionRepo, Fetch, SecretStore } from './types';

/** SecureStore erlaubt nur [A-Za-z0-9._-] in Schlüsseln */
export const tokenKey = (connectionId: string) => `kaba.c.${connectionId}.token`;

export class ConnectionError extends Error {}

export interface ManagerDeps {
  repo: ConnectionRepo;
  secrets: SecretStore;
  fetch: Fetch;
  newId: () => string;
  now?: () => Date;
  /** Lokale Daten einer Verbindung löschen (Cache, Outbox, Dateien) – beim Entfernen */
  wipe?: (connectionId: string) => Promise<void>;
}

/**
 * Verwaltet Verbindungen. Jede Verbindung ist ein eigener Kontext: eigener Token, eigene Daten.
 * Nichts hier kennt eine „aktuelle Instanz“ außer `activeId`, und kein Auftrag liest sie nachträglich.
 */
export class ConnectionManager {
  constructor(private d: ManagerDeps) {}
  private now = () => (this.d.now ?? (() => new Date()))().toISOString();

  list = () => this.d.repo.list();
  token = (id: string) => this.d.secrets.get(tokenKey(id));
  activeId = () => this.d.repo.getActiveId();

  async get(id: string): Promise<Connection | null> {
    return (await this.d.repo.list()).find((c) => c.id === id) ?? null;
  }

  /**
   * Nach erfolgreicher Anmeldung speichern. Gleiche Instanz + gleiches Konto → bestehende Verbindung
   * wird wieder angemeldet (keine Dopplung). Gleiche Instanz, anderes Konto → eigene Verbindung.
   */
  async addSignedIn(baseUrl: string, config: MobileConfig, login: LoginResult): Promise<{ connection: Connection; existed: boolean }> {
    const all = await this.d.repo.list();
    const same = all.find((c) => c.instanceId === config.instanceId && c.account.id === login.user.id);
    const connection: Connection = same
      ? { ...same, instanceName: config.instanceName, accent: accentOf(config), account: login.user, signedIn: true, lastUsedAt: this.now() }
      : {
          id: this.d.newId(),
          baseUrl,
          instanceId: config.instanceId,
          instanceName: config.instanceName,
          accent: accentOf(config),
          account: login.user,
          signedIn: true,
          label: null,
          createdAt: this.now(),
          lastUsedAt: this.now(),
        };
    // Erst das Geheimnis, dann die Verbindung: nie eine „angemeldete“ Verbindung ohne Token
    await this.d.secrets.set(tokenKey(connection.id), login.token);
    await this.d.repo.put(connection);
    await this.d.repo.setActiveId(connection.id);
    return { connection, existed: !!same };
  }

  /** Erneute Anmeldung einer bestehenden Verbindung: nur dasselbe Konto (ausstehende Daten gehören ihm) */
  async reSignIn(id: string, config: MobileConfig, login: LoginResult): Promise<Connection> {
    const c = await this.get(id);
    if (!c) throw new ConnectionError(trK("Verbindung nicht gefunden."));
    if (config.instanceId !== c.instanceId) throw new ConnectionError(trK("Unter dieser Adresse läuft inzwischen eine andere KaBa-Installation."));
    if (login.user.id !== c.account.id) {
      throw new ConnectionError(trK("Diese Verbindung gehört zu {0}. Für ein anderes Konto bitte „Weiteres Konto hinzufügen“ wählen.", c.account.email));
    }
    await this.d.secrets.set(tokenKey(id), login.token);
    const next = { ...c, account: login.user, signedIn: true, lastUsedAt: this.now() };
    await this.d.repo.put(next);
    return next;
  }

  async activate(id: string): Promise<void> {
    const c = await this.get(id);
    if (!c) throw new ConnectionError(trK("Verbindung nicht gefunden."));
    await this.d.repo.put({ ...c, lastUsedAt: this.now() });
    await this.d.repo.setActiveId(id);
  }

  /** Sitzung abgelaufen oder widerrufen (401): Token weg, Verbindung und lokale Daten bleiben */
  async markSignedOut(id: string): Promise<void> {
    const c = await this.get(id);
    await this.d.secrets.delete(tokenKey(id));
    if (c) await this.d.repo.put({ ...c, signedIn: false });
  }

  /** Abmelden: Sitzung auf dem Server beenden (wenn erreichbar), Verbindung bleibt gespeichert */
  async signOut(id: string): Promise<void> {
    const c = await this.get(id);
    const token = await this.token(id);
    if (c && token) {
      await this.d
        .fetch(`${c.baseUrl}/api/mobile/logout`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}', redirect: 'manual' })
        .catch(() => undefined);
    }
    await this.markSignedOut(id);
  }

  /** Verbindung vom Gerät entfernen: abmelden und alle lokalen Daten dieser Verbindung löschen */
  async remove(id: string): Promise<void> {
    await this.signOut(id);
    await this.d.wipe?.(id);
    await this.d.repo.remove(id);
    if ((await this.d.repo.getActiveId()) === id) {
      const rest = (await this.d.repo.list()).sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
      await this.d.repo.setActiveId(rest[0]?.id ?? null);
    }
  }

  async rename(id: string, label: string | null): Promise<void> {
    const c = await this.get(id);
    if (c) await this.d.repo.put({ ...c, label: label?.trim() || null });
  }
}

const accentOf = (config: MobileConfig): string | null => {
  const a = (config.branding as { accent?: unknown } | null)?.accent;
  return typeof a === 'string' && /^#[0-9a-f]{6}$/i.test(a) ? a : null;
};

/** Anzeige im Instanzwechsler: eigener Name, sonst Instanzname */
export const displayName = (c: Connection) => c.label ?? c.instanceName;
export const hostOf = (c: Connection) => new URL(c.baseUrl).host;
