-- R06: Ganztägige Termine waren lokale Mitternacht (meist Europe/Berlin) als Zeitpunkt.
-- Ab jetzt sind sie ein Kalenderdatum: JJJJ-MM-TT 00:00 UTC. Bestehende Werte auf das Datum in
-- Europe/Berlin umstellen (KaBa-Instanzen bis v0.4 wurden dort betrieben).
UPDATE "card"
SET "due_at" = (("due_at" AT TIME ZONE 'Europe/Berlin')::date)::timestamp AT TIME ZONE 'UTC'
WHERE "due_at" IS NOT NULL AND "due_has_time" = false
  AND ("due_at" AT TIME ZONE 'UTC')::time <> '00:00:00';--> statement-breakpoint
UPDATE "card"
SET "start_at" = (("start_at" AT TIME ZONE 'Europe/Berlin')::date)::timestamp AT TIME ZONE 'UTC'
WHERE "start_at" IS NOT NULL
  AND ("start_at" AT TIME ZONE 'UTC')::time <> '00:00:00';
