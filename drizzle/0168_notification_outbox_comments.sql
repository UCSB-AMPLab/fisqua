-- The notification outbox names a comment thread.
--
-- This migration rebuilds `notification_outbox` so that a row can name
-- the first comment of a thread on a record, besides a decision or a
-- task. `comment_id` is a foreign key to `comments(id)` ON DELETE
-- CASCADE: a record's threads are deleted with it, and a notification
-- of a thread that is gone has nothing to say. The CHECK requires
-- exactly one of the three on every row. `kind` keeps no CHECK, as
-- before: the set of kinds is the code's (`NOTIFICATION_KINDS` in
-- `app/db/schema.ts`).
--
-- The table is rebuilt as 0149 did it, with the `detail` column that
-- 0153 added. No table references it and it has no trigger, so the DROP
-- changes nothing else. This file comes after 0167, which rebuilds
-- `comments`: in the other order, dropping the old `comments` would
-- delete the rows that name one.
--
-- The Worker that runs between this migration and the deploy keeps
-- working: its inserts name a decision or a task, and no `comment_id`.
--
-- Version: v0.12.0

CREATE TABLE notification_outbox_next (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  decision_id TEXT REFERENCES pending_decisions(id) ON DELETE RESTRICT,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  detail TEXT CHECK (detail IS NULL OR json_valid(detail)),
  CHECK ((decision_id IS NOT NULL) + (task_id IS NOT NULL) + (comment_id IS NOT NULL) = 1)
);
--> statement-breakpoint
INSERT INTO notification_outbox_next (id, user_id, kind, decision_id, task_id, comment_id, actor_user_id, created_at, sent_at, detail)
SELECT id, user_id, kind, decision_id, task_id, NULL, actor_user_id, created_at, sent_at, detail
FROM notification_outbox;
--> statement-breakpoint
DROP TABLE notification_outbox;
--> statement-breakpoint
ALTER TABLE notification_outbox_next RENAME TO notification_outbox;
--> statement-breakpoint
CREATE INDEX idx_notification_outbox_pending
  ON notification_outbox (user_id, sent_at);
--> statement-breakpoint
CREATE INDEX idx_notification_outbox_comment
  ON notification_outbox (comment_id) WHERE comment_id IS NOT NULL;
