-- Append-only tables refuse a replacing insert.
--
-- Six tables keep their rows for good: `audit_log`,
-- `authority_operations`, `changelog` (the stewardship journal),
-- `task_records` and `task_events` refuse every UPDATE and DELETE, and
-- `tasks` refuses every DELETE and any change to a task's identity, each
-- with a BEFORE UPDATE or BEFORE DELETE trigger that raises ABORT. Those
-- triggers do not stop `INSERT OR REPLACE`. When the insert's key is
-- taken, SQLite removes the existing row and writes the new one, and
-- with recursive triggers off (SQLite's default, and D1's) it runs no
-- DELETE trigger for the removed row. A row could be overwritten under
-- its own key and no trigger would fire.
--
-- This migration adds one BEFORE INSERT trigger per table,
-- `<table>_no_replace`, which refuses an insert whose primary key is
-- already in the table, with the message the table's UPDATE trigger
-- uses (`tasks`, which has no such trigger, uses its DELETE trigger's).
-- It is the trigger `preservation_events` has carried since migration
-- 0130, and checks the key alone. These six tables have rowids, but no
-- code names a rowid when it writes them, and SQLite leaves NEW.rowid
-- undefined in a BEFORE INSERT when the insert omits it, so a check on
-- the rowid could match a row that holds -1 and refuse every append.
--
-- What the trigger refuses: INSERT OR REPLACE on an existing key; an
-- upsert (`ON CONFLICT DO UPDATE`), which the UPDATE triggers already
-- refused; and INSERT OR IGNORE or `ON CONFLICT DO NOTHING` on an
-- existing key, which fails instead of skipping the row, since a trigger
-- cannot tell the conflict clauses apart. The refusal aborts the whole
-- statement. Code that must skip rows already written leaves them out of
-- its SELECT with `WHERE NOT EXISTS`, as the authority backfill does. A
-- plain insert of a new key is unaffected, and a plain insert of an
-- existing key still fails, with the table's message instead of a
-- UNIQUE constraint error.
--
-- None of these tables has a UNIQUE constraint beyond its primary key.
-- Each check is a lookup on the primary key's index.
--
-- The migration only adds triggers. It writes no row. The only way past
-- a trigger is DROP TRIGGER in a migration.
--
-- Version: v0.11.1
CREATE TRIGGER IF NOT EXISTS audit_log_no_replace
BEFORE INSERT ON audit_log
WHEN EXISTS (SELECT 1 FROM audit_log WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS authority_operations_no_replace
BEFORE INSERT ON authority_operations
WHEN EXISTS (SELECT 1 FROM authority_operations WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'authority_operations is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS changelog_no_replace
BEFORE INSERT ON changelog
WHEN EXISTS (SELECT 1 FROM changelog WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'changelog is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS tasks_no_replace
BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM tasks WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'tasks are kept');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_records_no_replace
BEFORE INSERT ON task_records
WHEN EXISTS (SELECT 1 FROM task_records WHERE task_id = NEW.task_id AND record_type = NEW.record_type AND record_id = NEW.record_id)
BEGIN
  SELECT RAISE(ABORT, 'task_records is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS task_events_no_replace
BEFORE INSERT ON task_events
WHEN EXISTS (SELECT 1 FROM task_events WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'task_events is append-only');
END;
