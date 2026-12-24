ALTER TABLE "board" ADD COLUMN "owner_missing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "board" ADD COLUMN "owner_missing_user" text;--> statement-breakpoint
ALTER TABLE "board" ADD CONSTRAINT "board_owner_missing_user_user_id_fk" FOREIGN KEY ("owner_missing_user") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- 0.24: board_access berücksichtigt Boards ohne aktiven Besitzer (sonst unverändert gegenüber 0022)
CREATE OR REPLACE VIEW "board_access" AS
SELECT s.board_id, s.user_id,
  -- Notfallsperre: ohne aktiven Besitzer nur lesen, bis die Teamverwaltung wiederherstellt (L03)
  (CASE WHEN bool_or(bb.owner_missing_since IS NOT NULL) THEN 'viewer'
        ELSE (CASE max(s.rank) WHEN 4 THEN 'owner' WHEN 3 THEN 'editor' WHEN 2 THEN 'commenter' ELSE 'viewer' END) END) AS role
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
