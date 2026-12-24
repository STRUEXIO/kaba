-- 0.23 Teams: board_member wird durch Freigaben mit Herkunft (board_grant) und persönliche
-- Einstellungen (board_user_pref) abgelöst. Die effektive Rolle liefert die Sicht board_access.
-- Vor der Umschaltung werden alte und neue effektive Rechte verglichen; jede Abweichung bricht ab.
-- Die alte Tabelle bleibt als board_member_legacy für den Rückfall erhalten (wird nicht mehr beschrieben).

CREATE VIEW "board_access" AS
SELECT s.board_id, s.user_id,
  (CASE max(s.rank) WHEN 4 THEN 'owner' WHEN 3 THEN 'editor' WHEN 2 THEN 'commenter' ELSE 'viewer' END) AS role
FROM (
  -- direkt an die Person; Besitzer nur, solange sie zum Team des Boards gehört (sonst höchstens Bearbeiter)
  SELECT g.board_id, g.user_id,
    (CASE g.role
      WHEN 'owner' THEN (CASE WHEN b.team_id IS NULL OR EXISTS (
        SELECT 1 FROM team_member tm WHERE tm.team_id = b.team_id AND tm.user_id = g.user_id) THEN 4 ELSE 3 END)
      WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END) AS rank
  FROM board_grant g JOIN board b ON b.id = g.board_id
  WHERE g.source = 'user'
  UNION ALL
  -- über eine Gruppe desselben Teams; zählt nur für aktive Teammitglieder
  SELECT g.board_id, gm.user_id,
    (CASE g.role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END) AS rank
  FROM board_grant g
  JOIN board b ON b.id = g.board_id
  JOIN team_group tg ON tg.id = g.group_id AND tg.team_id = b.team_id
  JOIN group_member gm ON gm.group_id = tg.id
  JOIN team_member tm ON tm.team_id = tg.team_id AND tm.user_id = gm.user_id
  WHERE g.source = 'group'
  UNION ALL
  -- über einen Gastlink: Rolle und Gültigkeit kommen vom Link
  SELECT g.board_id, g.user_id,
    (CASE sl.role WHEN 'editor' THEN 3 WHEN 'commenter' THEN 2 ELSE 1 END) AS rank
  FROM board_grant g JOIN share_link sl ON sl.id = g.link_id AND sl.board_id = g.board_id
  WHERE g.source = 'link' AND (sl.expires_at IS NULL OR sl.expires_at > now())
) s
JOIN board bb ON bb.id = s.board_id
WHERE bb.team_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM team_access_block x WHERE x.team_id = bb.team_id AND x.user_id = s.user_id)
GROUP BY s.board_id, s.user_id;
--> statement-breakpoint
-- Direkte Freigaben: alle Mitgliedschaften ohne Link sowie über einen Link Beigetretene, deren Rolle
-- inzwischen von Hand geändert wurde (die effektive Rolle bleibt so erhalten)
INSERT INTO board_grant (board_id, source, role, user_id, created_at)
SELECT m.board_id, 'user', m.role, m.user_id, m.created_at
FROM board_member m LEFT JOIN share_link sl ON sl.id = m.via_link_id
WHERE m.via_link_id IS NULL OR sl.id IS NULL OR m.role <> sl.role
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Linkbeitritte als eigene Quelle (Rolle, Widerruf und Ablauf folgen weiter dem Link)
INSERT INTO board_grant (board_id, source, role, user_id, link_id, created_at)
SELECT m.board_id, 'link', m.role, m.user_id, m.via_link_id, m.created_at
FROM board_member m JOIN share_link sl ON sl.id = m.via_link_id
WHERE m.role = sl.role
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO board_user_pref (board_id, user_id, favorite_at)
SELECT board_id, user_id, favorite_at FROM board_member WHERE favorite_at IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n
  FROM (
    SELECT m.board_id, m.user_id, m.role
    FROM board_member m LEFT JOIN share_link sl ON sl.id = m.via_link_id
    -- über abgelaufene Links Beigetretene hätte die Aufräumaufgabe ohnehin entfernt
    WHERE NOT (m.via_link_id IS NOT NULL AND m.role = sl.role AND sl.expires_at IS NOT NULL AND sl.expires_at <= now())
  ) old
  FULL JOIN board_access a ON a.board_id = old.board_id AND a.user_id = old.user_id
  WHERE old.role IS DISTINCT FROM a.role;
  IF n > 0 THEN
    RAISE EXCEPTION 'Migration 0022: % abweichende effektive Boardrechte – Umstellung abgebrochen, nichts geändert', n;
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "board_member" RENAME TO "board_member_legacy";
