-- Standings per workspace, pronouns per person, Lead as the only project role.
--
-- Until this migration a person's place in collaborative cataloguing was
-- spread over two things: the `users.is_cataloguer` flag and the role of
-- each `project_members` row (`lead`, `cataloguer` or `reviewer`, with
-- several rows possible for one person in one project). From here on a
-- person holds one standing (Volunteer, Cataloguer or Reviewer) in each
-- workspace, set by the workspace's Cataloguing admin, and Lead is the
-- only role a project gives. The migration takes these steps, in order:
--
--   1. `users.pronouns`: the person's own choice of she, he or they, or
--      NULL when not set. Fisqua uses it to show pronouns beside the name
--      and to choose the Spanish form of every noun about the person.
--   2. `workspace_standings`, keyed (tenant, user). A row with a NULL
--      `standing` means a Cataloguing admin set "no standing"; no row
--      means nobody has set one. The difference matters for a person who
--      reaches the workspace through a federation grant: with no row
--      Fisqua gives them Cataloguer by the federation's default, and a
--      row, even a NULL one, ends that default.
--   3. The standings, from what each person held. Anyone who is a
--      reviewer in any project of a workspace becomes a Reviewer there;
--      anyone else with a project row in that workspace becomes a
--      Cataloguer. Then anyone with the cataloguer flag and no row yet in
--      their home workspace becomes a Cataloguer there. People of the
--      platform workspace get none. `set_by` is NULL: Fisqua set them.
--   4. `audit_log` rebuilt to accept the new action `set_standing`.
--      SQLite cannot alter a CHECK, so the table is rebuilt as 0124
--      rebuilt it: a new table with the wider CHECK, every row copied
--      unchanged, the old table dropped with its indexes and triggers,
--      the new one renamed, and the three indexes, the two immutability
--      triggers and 0145's `audit_log_no_replace` created again as they
--      were. No table references `audit_log`.
--   5. One `set_standing` row per standing written in step 3, so each
--      person's access history says how they got it. The actor is
--      Fisqua: `actor_user_id` NULL, `actor_user_id_text` 'Fisqua', and
--      the platform workspace as `actor_tenant_id`. `details` is
--      `{ from: 'unset', to, migrated: true }`.
--   6. One `project_members` row per (project, user): the lead row when
--      there is one, else the earliest. Every row that is not `lead`
--      becomes `member`, and a unique index keeps it to one row. There
--      is no CHECK on `role` (adding one needs a rebuild); the app's
--      enum guards it, as it did before.
--
-- `users.is_cataloguer` stays in the table. From this release nothing
-- reads or writes it; a later migration drops it once this one is on
-- production, so that a rollback of the code still finds the column.
--
-- The platform workspace's id is written as a literal; it is
-- `PLATFORM_TENANT_ID` in `app/lib/tenant.ts`.
--
-- Version: v0.12.0
ALTER TABLE users ADD COLUMN pronouns TEXT CHECK (pronouns IS NULL OR pronouns IN ('she','he','they'));
--> statement-breakpoint
CREATE TABLE workspace_standings (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  standing TEXT CHECK (standing IS NULL OR standing IN ('volunteer','cataloguer','reviewer')),
  set_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  set_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
--> statement-breakpoint
INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at)
SELECT p.tenant_id, pm.user_id,
  CASE WHEN MAX(pm.role = 'reviewer') = 1 THEN 'reviewer' ELSE 'cataloguer' END,
  NULL, unixepoch() * 1000
FROM project_members pm
JOIN projects p ON p.id = pm.project_id
WHERE p.tenant_id <> '0391baa2-0bab-44ae-ac08-9fa7eb7c6145'
GROUP BY p.tenant_id, pm.user_id;
--> statement-breakpoint
INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at)
SELECT u.tenant_id, u.id, 'cataloguer', NULL, unixepoch() * 1000
FROM users u
WHERE u.is_cataloguer = 1
  AND u.tenant_id <> '0391baa2-0bab-44ae-ac08-9fa7eb7c6145'
  AND NOT EXISTS (
    SELECT 1 FROM workspace_standings ws WHERE ws.tenant_id = u.tenant_id AND ws.user_id = u.id
  );
--> statement-breakpoint
CREATE TABLE audit_log_next (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_user_id_text TEXT NOT NULL,
  actor_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN (
    'create_tenant','soft_disable_tenant','reset_superadmin','login_as',
    'edit_on_behalf','set_capability','set_quota','scanner_token',
    'set_user_role','set_federation_role','set_project_membership','invite_user',
    'capture_qc_decision','set_standing'
  )),
  target_tenant_id TEXT REFERENCES tenants(id) ON DELETE RESTRICT,
  target_object_kind TEXT,
  target_object_id TEXT,
  impersonation_session_id TEXT,
  details TEXT
);
--> statement-breakpoint
INSERT INTO audit_log_next (
  id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action,
  target_tenant_id, target_object_kind, target_object_id, impersonation_session_id, details
)
SELECT
  id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action,
  target_tenant_id, target_object_kind, target_object_id, impersonation_session_id, details
FROM audit_log;
--> statement-breakpoint
DROP TABLE audit_log;
--> statement-breakpoint
ALTER TABLE audit_log_next RENAME TO audit_log;
--> statement-breakpoint
CREATE INDEX audit_log_target_tenant_idx ON audit_log(target_tenant_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX audit_log_actor_user_idx ON audit_log(actor_user_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX audit_log_created_idx ON audit_log(created_at DESC);
--> statement-breakpoint
CREATE TRIGGER audit_log_no_update
BEFORE UPDATE ON audit_log
WHEN NOT (
  OLD.actor_user_id IS NOT NULL
  AND NEW.actor_user_id IS NULL
  AND OLD.id IS NEW.id
  AND OLD.created_at IS NEW.created_at
  AND OLD.actor_user_id_text IS NEW.actor_user_id_text
  AND OLD.actor_tenant_id IS NEW.actor_tenant_id
  AND OLD.action IS NEW.action
  AND OLD.target_tenant_id IS NEW.target_tenant_id
  AND OLD.target_object_kind IS NEW.target_object_kind
  AND OLD.target_object_id IS NEW.target_object_id
  AND OLD.impersonation_session_id IS NEW.impersonation_session_id
  AND OLD.details IS NEW.details
)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is immutable');
END;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_replace
BEFORE INSERT ON audit_log
WHEN EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
--> statement-breakpoint
INSERT INTO audit_log (
  id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action,
  target_tenant_id, target_object_kind, target_object_id, impersonation_session_id, details
)
SELECT
  lower(hex(randomblob(16))), ws.set_at, NULL, 'Fisqua', '0391baa2-0bab-44ae-ac08-9fa7eb7c6145', 'set_standing',
  ws.tenant_id, 'user', ws.user_id, NULL,
  json_object('from', 'unset', 'to', ws.standing, 'migrated', json('true'))
FROM workspace_standings ws;
--> statement-breakpoint
DELETE FROM project_members
WHERE id NOT IN (
  SELECT (
    SELECT keep.id FROM project_members keep
    WHERE keep.project_id = pair.project_id AND keep.user_id = pair.user_id
    ORDER BY (keep.role = 'lead') DESC, keep.created_at, keep.id
    LIMIT 1
  )
  FROM (SELECT DISTINCT project_id, user_id FROM project_members) pair
);
--> statement-breakpoint
UPDATE project_members SET role = 'member' WHERE role <> 'lead';
--> statement-breakpoint
CREATE UNIQUE INDEX pm_project_user_unique ON project_members (project_id, user_id);
