-- The task envelope: tasks, the records they cover, their events, and
-- the task a journal row records.
--
-- This migration adds the tables every kind of task shares (`tasks`,
-- `task_records`, `task_events`), the volunteers switch on `tenants`, and
-- the task and reviewer columns on `changelog`. A task is one piece of
-- work in any module: who does it, who reviews it, whether review
-- applies, the outcome of the review and the credit. The kind of work is
-- a contract in the app, so a new kind needs no migration.
--
-- WHAT
-- ----
--   - `tasks`: one row per task. `kind` is `<module>.<name>`, open text
--     validated by the app's registry, as `external_authority_links.scheme`
--     is: a CHECK listing the kinds would need a rebuild of a populated
--     table to widen. `subject_type` and `subject_id` name the subject in
--     its module's own key and carry no foreign key, because a subject can
--     sit in any module's table (a volume, an entry, a capture delivery, a
--     pair of authority records encoded `<id_a>:<id_b>`). The envelope's
--     `state` is the same for every kind; the subject keeps its own state
--     in its own table. `write_id` names the request that last wrote the
--     row, so a write made against a stale read changes nothing.
--     `steward_required` is set when the work is submitted on a shared
--     record or another workspace's material by someone who is not a
--     steward: only a federation steward may then review it. It stays
--     set when a steward takes the task from the pool of stewards
--     (`reviewer_pool`), which a pool always implies.
--   - `task_records`: the records a task covers, with the access the task
--     gives on each (`work` or `read`). Written once, when the task is
--     filed.
--   - `task_events`: the append-only log of every filing, assignment,
--     release, start, submission, review and withdrawal, with its actor,
--     the person it names and the note. `result` keeps the doer's result
--     on `submitted` and the reviewer's on `edited`.
--
-- Task ids are UUIDs in the same space as `pending_decisions.id`. When
-- the decisions queue moves to tasks, each task takes the id of the
-- decision it replaces, so the `changelog.decision_id` rows already
-- written resolve to the task without any change to `changelog`.
--
-- Tasks, task records and task events cannot be deleted; a closed task
-- (`done`, `withdrawn`) cannot be changed; a task keeps its kind, subject
-- and origin. People named on tasks and events are RESTRICTed, as in
-- `decision_assignments`: a person who did or reviewed work cannot be
-- hard-deleted from under the credit.
--
-- On `tenants`: `volunteers_enabled`, off by default, with a CHECK that
-- it is on only when the work system (`crowdsourcing_enabled`) is on.
-- Every existing tenant reads 0, which the CHECK accepts. The work
-- system keeps the column `crowdsourcing_enabled`: a RENAME COLUMN would
-- break the worker that runs between this migration and the deploy.
--
-- On `changelog`: `task_id` names the task whose work the row records,
-- and `reviewed_by` the person who approved that work, NULL when review
-- was waived; `user_id` on such a row is the doer. `task_id` has no
-- foreign key, as `run_id` and `decision_id` have none: a journal row
-- stays readable whatever happens to the task. `reviewed_by` references
-- `users(id)` with no ON DELETE action, as `user_id` does. An ON DELETE
-- SET NULL would UPDATE `changelog`, which `changelog_no_update` refuses;
-- with no action, deleting a user who reviewed a journalled change is
-- refused, as deleting one who made it already is.
--
-- The migration is additive: ADD COLUMN, CREATE TABLE, CREATE INDEX and
-- CREATE TRIGGER. It writes no row. An ADD COLUMN and a CREATE INDEX
-- update no `changelog` row, so the append-only triggers of 0063 do not
-- fire (0127 and 0131 are the precedents).
--
-- Version: v0.10.0
ALTER TABLE tenants ADD COLUMN volunteers_enabled INTEGER NOT NULL DEFAULT 0 CHECK (volunteers_enabled = 0 OR crowdsourcing_enabled = 1);
--> statement-breakpoint
CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind GLOB '[a-z]*.[a-z]*'),
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  volume_description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT,
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('person', 'program', 'member_proposal', 'thread')),
  origin_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  origin_label TEXT,
  origin_ref TEXT,
  assignee_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  assigned_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  assigned_at INTEGER,
  reviewer_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  reviewer_pool TEXT CHECK (reviewer_pool IS NULL OR reviewer_pool = 'federation_stewards'),
  review_required INTEGER CHECK (review_required IS NULL OR review_required IN (0, 1)),
  review_outcome TEXT CHECK (review_outcome IS NULL OR review_outcome IN ('approved', 'edited', 'sent_back')),
  steward_required INTEGER NOT NULL DEFAULT 0 CHECK (steward_required IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'backlog' CHECK (state IN ('backlog', 'assigned', 'in_progress', 'in_review', 'sent_back', 'done', 'withdrawn')),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  write_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  CHECK ((origin_kind = 'program') = (origin_label IS NOT NULL)),
  CHECK (origin_kind = 'program' OR origin_user_id IS NOT NULL),
  CHECK (origin_kind NOT IN ('member_proposal', 'thread') OR origin_ref IS NOT NULL),
  CHECK (state <> 'backlog' OR assignee_id IS NULL),
  CHECK (state NOT IN ('assigned', 'in_progress', 'in_review', 'sent_back', 'done') OR assignee_id IS NOT NULL),
  CHECK (assignee_id IS NULL OR (assigned_by IS NOT NULL AND assigned_at IS NOT NULL)),
  CHECK (reviewer_id IS NULL OR reviewer_pool IS NULL),
  CHECK (reviewer_pool IS NULL OR steward_required = 1),
  CHECK (reviewer_id IS NULL OR assignee_id IS NULL OR reviewer_id <> assignee_id),
  CHECK (state NOT IN ('in_review', 'done') OR review_required IS NOT NULL),
  CHECK (state <> 'in_review' OR review_required = 1),
  CHECK (state <> 'done' OR review_required = 0 OR review_outcome IS 'approved' OR review_outcome IS 'edited'),
  CHECK (state <> 'sent_back' OR review_outcome IS 'sent_back'),
  CHECK ((state IN ('done', 'withdrawn')) = (closed_at IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX tasks_board_idx ON tasks(tenant_id, state, kind);
--> statement-breakpoint
CREATE INDEX tasks_assignee_idx ON tasks(assignee_id, state);
--> statement-breakpoint
CREATE INDEX tasks_reviewer_idx ON tasks(reviewer_id, state);
--> statement-breakpoint
CREATE INDEX tasks_pool_idx ON tasks(tenant_id, reviewer_pool, state) WHERE reviewer_pool IS NOT NULL;
--> statement-breakpoint
CREATE INDEX tasks_project_idx ON tasks(project_id, state);
--> statement-breakpoint
CREATE INDEX tasks_subject_idx ON tasks(subject_type, subject_id);
--> statement-breakpoint
CREATE INDEX tasks_volume_idx ON tasks(volume_description_id) WHERE volume_description_id IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER tasks_no_delete
BEFORE DELETE ON tasks
BEGIN
  SELECT RAISE(ABORT, 'tasks are kept');
END;
--> statement-breakpoint
CREATE TRIGGER tasks_closed_final
BEFORE UPDATE ON tasks
WHEN OLD.state IN ('done', 'withdrawn')
BEGIN
  SELECT RAISE(ABORT, 'a closed task is final');
END;
--> statement-breakpoint
CREATE TRIGGER tasks_identity_fixed
BEFORE UPDATE ON tasks
WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.kind IS NOT OLD.kind OR NEW.subject_type IS NOT OLD.subject_type OR NEW.subject_id IS NOT OLD.subject_id OR NEW.origin_kind IS NOT OLD.origin_kind OR NEW.origin_user_id IS NOT OLD.origin_user_id OR NEW.origin_label IS NOT OLD.origin_label OR NEW.origin_ref IS NOT OLD.origin_ref OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'a task keeps its kind, subject and origin');
END;
--> statement-breakpoint
CREATE TABLE task_records (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  access TEXT NOT NULL CHECK (access IN ('work', 'read')),
  PRIMARY KEY (task_id, record_type, record_id)
);
--> statement-breakpoint
CREATE INDEX task_records_record_idx ON task_records(record_type, record_id);
--> statement-breakpoint
CREATE TRIGGER task_records_no_update
BEFORE UPDATE ON task_records
BEGIN
  SELECT RAISE(ABORT, 'task_records is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER task_records_no_delete
BEFORE DELETE ON task_records
BEGIN
  SELECT RAISE(ABORT, 'task_records is immutable');
END;
--> statement-breakpoint
CREATE TABLE task_events (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  event TEXT NOT NULL CHECK (event IN ('filed', 'assigned', 'released', 'started', 'submitted', 'approved', 'edited', 'sent_back', 'withdrawn', 'reviewer_set')),
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  actor_label TEXT,
  named_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  from_state TEXT,
  to_state TEXT NOT NULL,
  note TEXT,
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  created_at INTEGER NOT NULL,
  CHECK ((actor_user_id IS NULL) <> (actor_label IS NULL)),
  CHECK (event NOT IN ('sent_back', 'edited', 'withdrawn') OR note IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX task_events_task_idx ON task_events(task_id, created_at);
--> statement-breakpoint
CREATE TRIGGER task_events_no_update
BEFORE UPDATE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER task_events_no_delete
BEFORE DELETE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events is immutable');
END;
--> statement-breakpoint
ALTER TABLE changelog ADD COLUMN task_id TEXT;
--> statement-breakpoint
CREATE INDEX changelog_task_idx ON changelog(task_id);
--> statement-breakpoint
ALTER TABLE changelog ADD COLUMN reviewed_by TEXT REFERENCES users(id);
