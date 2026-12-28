-- A run can apply a ruling to the records.
--
-- This migration rebuilds `stewardship_runs` with a third kind, `bulk`:
-- the run Fisqua writes when an administrator applies an approved
-- name-form ruling to the records its query covers. It adds `task_id`,
-- the query task whose ruling the run applies. A run that reverts a
-- bulk run holds the same task, so who may open either is decided by the
-- area of the task. The column is NULL on imports and their reversals,
-- and the CHECKs require it so of an import and require a task of a bulk run.
--
-- SQLite cannot change a CHECK in place, so the table is rebuilt.
-- `import_uploads.run_id` references it ON DELETE RESTRICT, and
-- dropping a table deletes its rows first, which RESTRICT refuses at
-- once whatever `defer_foreign_keys` says. So the run of every upload
-- is kept in a holding table, the column is cleared, the table is
-- rebuilt, and the column is written back. `changelog.run_id`,
-- `reverts_run_id` and `reverted_by_run_id` hold run ids without a
-- foreign key, and keep them.
--
-- The rows go through a second holding table and back, and the new table
-- is created under its own name, never renamed: the trigger
-- `volumes_hold_on_insert` names `stewardship_runs`, and SQLite refuses
-- to rename a table while a trigger names one that is missing.
--
-- The file is applied as one transaction, so a statement that fails
-- leaves every run and every upload as it was. The Worker that runs
-- between this migration and the deploy keeps working: it reads and
-- writes the columns by name, and writes no `task_id`.
--
-- Version: v0.12.0

CREATE TABLE import_upload_runs_held AS
SELECT id AS upload_id, run_id FROM import_uploads WHERE run_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE stewardship_runs_held AS SELECT * FROM stewardship_runs;
--> statement-breakpoint
UPDATE import_uploads SET run_id = NULL WHERE run_id IS NOT NULL;
--> statement-breakpoint
DROP TABLE stewardship_runs;
--> statement-breakpoint
CREATE TABLE stewardship_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  federation_id TEXT REFERENCES federations(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('import', 'revert', 'bulk')),
  message TEXT NOT NULL CHECK (length(trim(message)) > 0),
  justification TEXT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'complete', 'error')),
  reverts_run_id TEXT,
  reverted_by_run_id TEXT,
  profile_id TEXT,
  profile_version INTEGER,
  source_artifact TEXT,
  report_artifact TEXT,
  record_counts TEXT,
  workflow_instance_id TEXT,
  current_step TEXT,
  steps_completed INTEGER NOT NULL DEFAULT 0,
  total_steps INTEGER NOT NULL DEFAULT 0,
  current_step_started_at INTEGER,
  current_step_completed_at INTEGER,
  last_heartbeat_at INTEGER,
  error_message TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  accepted_findings TEXT,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  CHECK (kind != 'bulk' OR task_id IS NOT NULL),
  CHECK (kind != 'import' OR task_id IS NULL)
);
--> statement-breakpoint
INSERT INTO stewardship_runs (
  id, tenant_id, federation_id, kind, message, justification, user_id, status,
  reverts_run_id, reverted_by_run_id, profile_id, profile_version, source_artifact,
  report_artifact, record_counts, workflow_instance_id, current_step, steps_completed,
  total_steps, current_step_started_at, current_step_completed_at, last_heartbeat_at,
  error_message, started_at, completed_at, created_at, accepted_findings, task_id
)
SELECT
  id, tenant_id, federation_id, kind, message, justification, user_id, status,
  reverts_run_id, reverted_by_run_id, profile_id, profile_version, source_artifact,
  report_artifact, record_counts, workflow_instance_id, current_step, steps_completed,
  total_steps, current_step_started_at, current_step_completed_at, last_heartbeat_at,
  error_message, started_at, completed_at, created_at, accepted_findings, NULL
FROM stewardship_runs_held;
--> statement-breakpoint
CREATE INDEX stewardship_runs_tenant_idx ON stewardship_runs(tenant_id, created_at);
--> statement-breakpoint
CREATE INDEX stewardship_runs_status_idx ON stewardship_runs(status);
--> statement-breakpoint
CREATE INDEX stewardship_runs_reverts_idx ON stewardship_runs(reverts_run_id);
--> statement-breakpoint
CREATE INDEX stewardship_runs_task_idx ON stewardship_runs(task_id) WHERE task_id IS NOT NULL;
--> statement-breakpoint
UPDATE import_uploads SET run_id = (
  SELECT h.run_id FROM import_upload_runs_held h WHERE h.upload_id = import_uploads.id
)
WHERE id IN (SELECT upload_id FROM import_upload_runs_held);
--> statement-breakpoint
DROP TABLE import_upload_runs_held;
--> statement-breakpoint
DROP TABLE stewardship_runs_held;
