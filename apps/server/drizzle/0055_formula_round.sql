-- 0.85 (N04): Nachkommastellen berechneter Felder sind ab jetzt nur Anzeige. Damit bestehende Ergebnisse
-- sich nicht still ändern, übernehmen vorhandene Zahlenformeln mit Nachkommastellen diese als ausdrückliches
-- Runden vor dem Weiterrechnen („round“). Beträge runden wie bisher auf den Cent.
UPDATE "custom_field"
SET "config" = jsonb_set("config", '{formula,round}', "config"->'decimals', true)
WHERE "type" = 'formula'
  AND "config"->'formula' IS NOT NULL
  AND "config"->'formula'->>'result' = 'number'
  AND jsonb_typeof("config"->'decimals') = 'number'
  AND NOT ("config"->'formula' ? 'round');
