import { trK } from './locale.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { BackupStatus } from '@kaba/shared';
import { config } from './config.js';

/** Liest den Status des Backup-Containers. null, wenn kein Backup-Verzeichnis eingebunden ist. */
export async function readBackupStatus(): Promise<BackupStatus | null> {
  let raw: string;
  try {
    raw = await readFile(path.join(config.backupDir, 'status.json'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      // Verzeichnis da, aber noch keine Sicherung gelaufen?
      try {
        await readFile(path.join(config.backupDir, '.kaba-backup'), 'utf8');
        return { ok: false, time: null };
      } catch {
        return null;
      }
    }
    return null;
  }
  try {
    const s = JSON.parse(raw) as Partial<BackupStatus>;
    return {
      ok: s.ok === true,
      time: typeof s.time === 'string' ? s.time : null,
      database: s.database,
      databaseBytes: Number(s.databaseBytes) || undefined,
      files: s.files,
      filesBytes: Number(s.filesBytes) || undefined,
      keepDays: Number(s.keepDays) || undefined,
      schedule: s.schedule,
      error: s.error || undefined,
    };
  } catch {
    return { ok: false, time: null, error: trK("status.json ist nicht lesbar") };
  }
}
