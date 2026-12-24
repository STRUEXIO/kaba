ALTER TABLE "board_event" ADD COLUMN "seq" bigint;--> statement-breakpoint
CREATE UNIQUE INDEX "board_event_board_seq_idx" ON "board_event" USING btree ("board_id","seq");--> statement-breakpoint
CREATE SEQUENCE IF NOT EXISTS "board_event_seq_seq";--> statement-breakpoint
UPDATE "board_event" SET "seq" = "id" WHERE "seq" IS NULL;--> statement-breakpoint
SELECT setval('board_event_seq_seq', GREATEST((SELECT coalesce(max("id"), 0) FROM "board_event"), 1));--> statement-breakpoint
CREATE OR REPLACE FUNCTION kaba_board_event_commit() RETURNS trigger AS $$
BEGIN
  -- Läuft beim Commit (deferred): Sperre pro Board bis zum Ende der Transaktion,
  -- dadurch entspricht seq pro Board genau der Commit-Reihenfolge.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.board_id::text, 7));
  UPDATE board_event SET seq = nextval('board_event_seq_seq') WHERE id = NEW.id;
  PERFORM pg_notify('kaba_events', NEW.board_id::text);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS board_event_commit ON "board_event";--> statement-breakpoint
CREATE CONSTRAINT TRIGGER board_event_commit AFTER INSERT ON "board_event"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kaba_board_event_commit();
