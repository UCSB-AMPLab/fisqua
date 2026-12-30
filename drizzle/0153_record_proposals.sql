-- Record proposals as tasks, a place's uncertainty and written location,
-- and the program's own user.
--
-- A person in a member workspace proposes a new shared authority record
-- (a person, a family, a corporate body or a place), or a change to one,
-- from the description editor. The proposal is a task of the kind
-- `authorities.proposal` in the standing project of the federation's
-- lead workspace, which the federation's stewards review. `tasks` has no
-- column for the proposal, so this migration adds a table for the kind,
-- one row per task:
--
--   - `proposal_tasks`: the task (`task_id`, its primary key and a
--     foreign key to `tasks`), the workspace the task is in (the lead's,
--     `tenant_id`), the workspace of the person who proposed it
--     (`proposer_tenant_id`), whether it proposes a new record or a
--     change to one (`kind`), the record type (`entity` or `place`), the
--     record (`record_id`: the record a change is to; for a new record,
--     NULL until approval creates it), the proposal as filed or as last
--     resubmitted (`payload`, JSON, checked by `json_valid`), the cited
--     description, and when it was filed. A description cited by an open
--     proposal is refused deletion by the app; once the proposal is
--     closed, deleting the description sets the column to NULL, and the
--     payload keeps the citation's reference code and title.
--   - An index on (proposer's workspace, cited description), which the
--     description editor reads to show the proposals waiting on a
--     description, and one on (record type, record), which a record's
--     page reads to show the change proposals waiting on it.
--   - A trigger that keeps a row's task, workspaces, kind, record type
--     and cited description as they were filed (the description may only
--     go to NULL, when it is deleted), and lets `record_id` be set once,
--     from NULL, when approval creates the record. The payload
--     may change while the task is open, when the proposer resubmits a
--     proposal sent back to them. A task is never deleted, so a row
--     never needs deleting either.
--
-- Two nullable columns on `places`:
--
--   - `uncertainty_m`: the radius, in metres, of the circle the place is
--     somewhere within, drawn on the map around its coordinates; NULL
--     when none is recorded.
--   - `location_text`: where the place is, in words, for a place whose
--     coordinates are not known; NULL otherwise.
--
-- One nullable column on `notification_outbox`: `detail`, JSON, the
-- ruling a `proposal_ruled` row tells (its outcome, its note and the
-- record's name as it stood), written with the row, so a later
-- resubmission or merge changes nothing in what the proposer reads.
--
-- And one row in `users`: the program's own user, named "Fisqua". It
-- stands as the creator of projects the program makes, such as a
-- workspace's standing project when a member's proposal is the first
-- task filed into it, so no person becomes the Lead of a project in
-- another workspace. It is homed in the platform workspace, holds no
-- role, has an address that cannot receive mail, and its digest is off,
-- so nobody signs in as it and it is never sent anything.
--
-- The migration is additive: CREATE TABLE, CREATE INDEX, CREATE TRIGGER,
-- ADD COLUMN and one INSERT into `users`. It updates no existing row.
--
-- Version: v0.12.0

CREATE TABLE proposal_tasks (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  proposer_tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('new', 'change')),
  record_type TEXT NOT NULL CHECK (record_type IN ('entity', 'place')),
  record_id TEXT,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  cited_description_id TEXT REFERENCES descriptions(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  CHECK (kind = 'new' OR record_id IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX proposal_tasks_cited_idx ON proposal_tasks(proposer_tenant_id, cited_description_id);
--> statement-breakpoint
CREATE INDEX proposal_tasks_record_idx ON proposal_tasks(record_type, record_id);
--> statement-breakpoint
CREATE TRIGGER proposal_tasks_identity_fixed
BEFORE UPDATE ON proposal_tasks
WHEN NEW.task_id IS NOT OLD.task_id
  OR NEW.tenant_id IS NOT OLD.tenant_id
  OR NEW.proposer_tenant_id IS NOT OLD.proposer_tenant_id
  OR NEW.kind IS NOT OLD.kind
  OR NEW.record_type IS NOT OLD.record_type
  OR (NEW.cited_description_id IS NOT OLD.cited_description_id AND NEW.cited_description_id IS NOT NULL)
  OR (OLD.record_id IS NOT NULL AND NEW.record_id IS NOT OLD.record_id)
BEGIN
  SELECT RAISE(ABORT, 'a proposal keeps its task, workspaces, kind, record and cited description');
END;
--> statement-breakpoint
ALTER TABLE places ADD COLUMN uncertainty_m REAL CHECK (uncertainty_m IS NULL OR uncertainty_m > 0);
--> statement-breakpoint
ALTER TABLE places ADD COLUMN location_text TEXT;
--> statement-breakpoint
ALTER TABLE notification_outbox ADD COLUMN detail TEXT CHECK (detail IS NULL OR json_valid(detail));
--> statement-breakpoint
INSERT INTO users (id, tenant_id, email, name, digest_frequency, created_at, updated_at)
SELECT 'f15c0a00-0000-4000-8000-000000000001', id, 'fisqua@system.invalid', 'Fisqua', 'off', 1765584000000, 1765584000000
FROM tenants WHERE kind = 'platform' LIMIT 1;
