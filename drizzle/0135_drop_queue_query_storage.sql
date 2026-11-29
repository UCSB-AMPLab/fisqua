-- The decisions queue without cataloguing queries
--
-- This migration drops what 0131 added to hold cataloguing queries, so
-- the queue keeps authority proposals and duplicate pairs only.
-- Cataloguing queries leave the queue for the platform's task system.
--
-- WHAT
-- ----
-- `decision_assignments` is dropped with its three indexes.
--
-- `pending_decisions` loses the seven columns 0131 added
-- (`filed_by_label`, `filed_via_user_id`, `ruling_payload`,
-- `superseded_by`, `ruling_group_id`, `group_key`, `answered_by`) and
-- the two indexes on them (`idx_pending_decisions_group_key`,
-- `idx_pending_decisions_ruling_group`). The table then holds the
-- columns of 0069 and 0071's `filed_by_user_id`, as before 0131.
--
-- `changelog.decision_id` and `changelog_decision_idx` stay: the column
-- is nullable, every row reads NULL, and the task system will name the
-- ruling a change file carries out there.
--
-- HOW
-- ---
-- ALTER TABLE ... DROP COLUMN, not a rebuild of `pending_decisions`.
-- SQLite allows each of the seven drops: no column is a primary key,
-- unique, or named by a view, a trigger, a generated column or another
-- column's CHECK, once its two indexes are dropped first. The foreign
-- key of `filed_via_user_id` and `answered_by` and the CHECKs of
-- `filed_by_label` and `ruling_payload` are each the column's own and go
-- with it. Two tests apply every migration file in order, with a seeded
-- queue and foreign keys on, and this one after them: one under Node's
-- SQLite, one under workerd's D1. The D1 test sends each file as one
-- batch, one transaction as wrangler applies a file, and checks that
-- this file sent with a failing statement after its last rolls back
-- whole.
--
-- A rebuild (CREATE pending_decisions_new, copy, DROP, RENAME) is not
-- possible here. `comments.decision_id`, `notification_outbox.decision_id`
-- and `external_authority_links.decision_id` reference the table ON
-- DELETE RESTRICT, and D1 applies a file in one transaction in which
-- `PRAGMA foreign_keys=OFF` is a no-op; RESTRICT is checked at once even
-- when foreign keys are deferred, so the DROP TABLE would fail on the
-- first decision with a comment. For the same reason the rebuild
-- pattern is never used on a populated table with children. DROP COLUMN
-- deletes no row, so no RESTRICT or CASCADE action runs, and every row
-- that names a decision keeps naming it.
--
-- The duplicate-recheck triggers of 0129, the queue index of 0069 and
-- the pair key of 0073 name none of the dropped columns and stay as
-- they are.
--
-- WHAT IT WRITES
-- --------------
-- No row is added, changed or removed; each DROP COLUMN rewrites the
-- table's rows without the column. Production never had 0131, and
-- staging, which has, holds no cataloguing query, so no row holds a
-- query kind or a value in any dropped column, and `decision_assignments`
-- is empty. Status `answered`, which 0131 added in the app's schema
-- only (SQL has no CHECK on status), was written by no code, so no row
-- carries it; the app's schema returns to `open` and `ruled`.
--
-- Version: v0.10.0

DROP INDEX idx_decision_assignments_one_active;
--> statement-breakpoint
DROP INDEX idx_decision_assignments_assignee;
--> statement-breakpoint
DROP INDEX idx_decision_assignments_decision;
--> statement-breakpoint
DROP TABLE decision_assignments;
--> statement-breakpoint
DROP INDEX idx_pending_decisions_group_key;
--> statement-breakpoint
DROP INDEX idx_pending_decisions_ruling_group;
--> statement-breakpoint
ALTER TABLE pending_decisions DROP COLUMN filed_by_label;
--> statement-breakpoint
ALTER TABLE pending_decisions DROP COLUMN filed_via_user_id;
--> statement-breakpoint
ALTER TABLE pending_decisions DROP COLUMN ruling_payload;
--> statement-breakpoint
ALTER TABLE pending_decisions DROP COLUMN superseded_by;
--> statement-breakpoint
ALTER TABLE pending_decisions DROP COLUMN ruling_group_id;
--> statement-breakpoint
ALTER TABLE pending_decisions DROP COLUMN group_key;
--> statement-breakpoint
ALTER TABLE pending_decisions DROP COLUMN answered_by;
