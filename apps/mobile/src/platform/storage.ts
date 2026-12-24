import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import type { Connection, ConnectionRepo, SecretStore } from '../core/types';

/**
 * Lokale Datenbank. Daten einer Verbindung tragen immer ihre connection_id; Version im Schema,
 * damit spätere Migrationen (Outbox, Cache) auch mit gefüllten Tabellen getestet werden können.
 */
const db = SQLite.openDatabaseSync('kaba.db');
db.execSync(`
  pragma journal_mode = wal;
  create table if not exists meta (key text primary key, value text);
  create table if not exists connection (id text primary key, data text not null);
  insert or ignore into meta (key, value) values ('schema', '1');
`);

export const sqliteRepo: ConnectionRepo = {
  async list() {
    const rows = await db.getAllAsync<{ data: string }>('select data from connection');
    return rows.map((r) => JSON.parse(r.data) as Connection);
  },
  async put(c) {
    await db.runAsync('insert into connection (id, data) values (?, ?) on conflict(id) do update set data = excluded.data', c.id, JSON.stringify(c));
  },
  async remove(id) {
    await db.runAsync('delete from connection where id = ?', id);
  },
  async getActiveId() {
    const row = await db.getFirstAsync<{ value: string }>("select value from meta where key = 'active'");
    return row?.value || null;
  },
  async setActiveId(id) {
    await db.runAsync("insert into meta (key, value) values ('active', ?) on conflict(key) do update set value = excluded.value", id ?? '');
  },
};

/** Sitzungen nur auf diesem Gerät, nicht in Backups oder auf andere Geräte übertragbar */
const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

export const secureSecrets: SecretStore = {
  get: (k) => SecureStore.getItemAsync(k, OPTS),
  set: (k, v) => SecureStore.setItemAsync(k, v, OPTS),
  delete: (k) => SecureStore.deleteItemAsync(k, OPTS),
};

/** Alle lokalen Daten einer Verbindung löschen (wächst mit Cache, Outbox und Dateien) */
export async function wipeConnection(connectionId: string): Promise<void> {
  void connectionId;
}
