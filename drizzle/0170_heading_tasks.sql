-- Headings from a subject index as tasks.
--
-- A subject index names people, corporate bodies, families, places and
-- topics. Each heading a load brings is a task of the kind
-- `authorities.heading`: someone decides whether it needs a new record,
-- is a record that exists, stays a topic, or is not needed. `tasks` has
-- no column for the heading, so this migration adds a table for the
-- kind, one row per task:
--
--   - `heading_tasks`: the task (`task_id`, its primary key and a
--     foreign key to `tasks`), its workspace, the heading as the index
--     has it, the type and the name the load proposes, the filing name
--     (`sort_name`) and the role when it gives them, the reference code
--     of the manuscript the index cites as the load gives it
--     (`cited_ref`) and the description of the workspace that has that
--     code, when one does (`cited_description_id`), the outside records
--     the load suggests as matches (`external_candidates`, a JSON list),
--     whether the load marks its proposal as uncertain, and when the row
--     was made. `record_type` and `record_id` name the record the answer
--     made or linked; they are NULL until then, and stay NULL for a
--     topic and for a heading that is not needed.
--   - An index on the cited description, so that a description's
--     deletion, which sets the column to NULL, reads only its own rows.
--     The code stays in `cited_ref`.
--   - A trigger that keeps every other column as it was filed, lets the
--     cited description only go to NULL, and lets the record be set once.
--   - A unique index on the workspace of a project marked
--     `{"standing": "headings"}`: a workspace has one project for its
--     headings, as `projects_standing_idx` keeps one for authority work
--     and one for capture QC. No project carries the mark before this
--     migration, and settings that are not valid JSON are left out.
--
-- A task is never deleted, so a row never needs deleting either. A
-- task's id may be the id of the row of `pending_decisions` it replaces.
--
-- The migration is additive: CREATE TABLE, CREATE INDEX, CREATE TRIGGER
-- and CREATE UNIQUE INDEX. It writes no row.
--
-- Version: v0.12.0

CREATE TABLE heading_tasks (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  heading TEXT NOT NULL CHECK (length(trim(heading)) > 0),
  proposed_type TEXT NOT NULL CHECK (proposed_type IN ('topic', 'corporate', 'person', 'family', 'place')),
  proposed_name TEXT NOT NULL,
  sort_name TEXT,
  proposed_role TEXT,
  cited_ref TEXT,
  cited_description_id TEXT REFERENCES descriptions(id) ON DELETE SET NULL,
  external_candidates TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(external_candidates)),
  uncertain INTEGER NOT NULL DEFAULT 0 CHECK (uncertain IN (0, 1)),
  record_type TEXT CHECK (record_type IS NULL OR record_type IN ('entity', 'place')),
  record_id TEXT,
  created_at INTEGER NOT NULL,
  CHECK ((record_type IS NULL) = (record_id IS NULL))
);
--> statement-breakpoint
CREATE INDEX heading_tasks_cited_idx ON heading_tasks(cited_description_id);
--> statement-breakpoint
CREATE TRIGGER heading_tasks_identity_fixed
BEFORE UPDATE ON heading_tasks
WHEN NEW.task_id IS NOT OLD.task_id
  OR NEW.tenant_id IS NOT OLD.tenant_id
  OR NEW.heading IS NOT OLD.heading
  OR NEW.proposed_type IS NOT OLD.proposed_type
  OR NEW.proposed_name IS NOT OLD.proposed_name
  OR NEW.sort_name IS NOT OLD.sort_name
  OR NEW.proposed_role IS NOT OLD.proposed_role
  OR NEW.cited_ref IS NOT OLD.cited_ref
  OR (NEW.cited_description_id IS NOT OLD.cited_description_id AND NEW.cited_description_id IS NOT NULL)
  OR NEW.external_candidates IS NOT OLD.external_candidates
  OR NEW.uncertain IS NOT OLD.uncertain
  OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.record_id IS NOT NULL AND (NEW.record_id IS NOT OLD.record_id OR NEW.record_type IS NOT OLD.record_type))
BEGIN
  SELECT RAISE(ABORT, 'a heading keeps what the index gave and the record its answer named');
END;
--> statement-breakpoint
CREATE UNIQUE INDEX projects_headings_idx ON projects(tenant_id)
  WHERE CASE WHEN json_valid(settings) THEN json_extract(settings, '$.standing') END = 'headings';
