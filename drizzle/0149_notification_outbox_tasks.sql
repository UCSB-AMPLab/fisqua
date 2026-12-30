-- The notification outbox names a task as well as a decision.
--
-- This migration rebuilds `notification_outbox` so that a row can name
-- a task. `decision_id` becomes nullable and `task_id` joins it, a
-- foreign key to `tasks(id)` ON DELETE RESTRICT, as `decision_id` is
-- to `pending_decisions(id)`: a task is never deleted, and neither is a
-- decision carrying its case file. A CHECK requires exactly one of the
-- two on every row. `kind` keeps no CHECK, as before: the set of kinds
-- is the code's (`NOTIFICATION_KINDS` in `app/db/schema.ts`).
--
-- SQLite cannot make a column nullable or add a table CHECK in place,
-- so the table is rebuilt: a new table with the new columns, every row
-- copied across with its values unchanged and `task_id` NULL, the old
-- table dropped, the new one renamed, and the pending index created
-- again as 0074 has it. The rebuild is safe here for three reasons.
-- No table references `notification_outbox`, so the DROP runs no
-- RESTRICT or CASCADE action on another table. The table has no
-- trigger, so there is none to recreate. And the Worker that still runs
-- between this migration and the deploy keeps working: its inserts
-- name only columns that are all still here, and always set
-- `decision_id`, so they satisfy the CHECK.
--
-- Version: v0.12.0

CREATE TABLE notification_outbox_next (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  decision_id TEXT REFERENCES pending_decisions(id) ON DELETE RESTRICT,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  actor_user_id TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  CHECK ((decision_id IS NULL) != (task_id IS NULL))
);
--> statement-breakpoint
INSERT INTO notification_outbox_next (id, user_id, kind, decision_id, task_id, actor_user_id, created_at, sent_at)
SELECT id, user_id, kind, decision_id, NULL, actor_user_id, created_at, sent_at
FROM notification_outbox;
--> statement-breakpoint
DROP TABLE notification_outbox;
--> statement-breakpoint
ALTER TABLE notification_outbox_next RENAME TO notification_outbox;
--> statement-breakpoint
CREATE INDEX idx_notification_outbox_pending
  ON notification_outbox (user_id, sent_at);
