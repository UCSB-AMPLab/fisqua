-- Reading and name-form queries become kinds of task.
--
-- A query names the records and fields its doubt sits in, the evidence
-- (HTR lines, crops of the page images, the filer's own reading) and,
-- optionally, the filer's recommendation. `tasks` has no column for any
-- of that, so this migration adds a table for the query kinds, one row
-- per task:
--
--   - `query_tasks`: the task (`task_id`, its primary key and a foreign
--     key to `tasks`), its workspace, the kind of query (`reading` or
--     `name-form`), the area its targets are in (`records` for
--     descriptions, `authorities` for people, places and a link's name
--     as recorded), the payload as filed (JSON, checked by
--     `json_valid`), and the group key a set of queries is ruled under
--     together, or NULL. The task's own `result` holds the ruling; this
--     table holds what the filer gave, and, for a task ruled with the
--     others of its group in one move, the ids of the tasks that move
--     covered (`ruled_with`, JSON), which a change file citing the
--     ruling reads its targets from; a ruling of the task alone sets it
--     back to NULL.
--   - An index on (tenant, area, kind, group key), which the group
--     ruling reads: every open task of one kind and group key in a
--     workspace.
--   - A trigger that keeps a row's task, workspace, kind, area and
--     group key as they were filed, so a group cannot gain or lose a
--     task after filing. A row may be read and, as a task is never
--     deleted, it never needs deleting either; no trigger is added for
--     either.
--
-- The migration also adds `changelog.cited_task_id`, with an index: the
-- query task a change file's row cites, set by the operator's change
-- file when it carries out an approved ruling. It is apart from
-- `changelog.task_id`, which names the task whose own work a row
-- records, with that task's doer and approver; a change file's row is
-- the operator's. `changelog.decision_id` is left as it is, NULL on
-- every row since 0135. Adding a column runs no UPDATE, so the
-- changelog's append-only triggers are untouched.
--
-- Version: v0.12.0

CREATE TABLE query_tasks (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  query_kind TEXT NOT NULL CHECK (query_kind IN ('reading', 'name-form')),
  area TEXT NOT NULL CHECK (area IN ('records', 'authorities')),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  group_key TEXT,
  created_at INTEGER NOT NULL,
  ruled_with TEXT CHECK (ruled_with IS NULL OR json_valid(ruled_with))
);
--> statement-breakpoint
CREATE INDEX query_tasks_group_idx ON query_tasks(tenant_id, area, query_kind, group_key);
--> statement-breakpoint
CREATE TRIGGER query_tasks_identity_fixed
BEFORE UPDATE ON query_tasks
WHEN NEW.task_id IS NOT OLD.task_id
  OR NEW.tenant_id IS NOT OLD.tenant_id
  OR NEW.query_kind IS NOT OLD.query_kind
  OR NEW.area IS NOT OLD.area
  OR NEW.group_key IS NOT OLD.group_key
BEGIN
  SELECT RAISE(ABORT, 'a query task keeps its kind, area and group');
END;
--> statement-breakpoint
ALTER TABLE changelog ADD COLUMN cited_task_id TEXT;
--> statement-breakpoint
CREATE INDEX changelog_cited_task_idx ON changelog(cited_task_id);
