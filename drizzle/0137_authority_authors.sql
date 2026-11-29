-- Who made an entity or a place, and who last changed it.
--
-- This migration adds `created_by` and `updated_by` to `entities` and
-- `places`, as `descriptions` has them: each names a user, is nullable
-- with no default, and is set to NULL when that user is deleted. The app
-- and the command line stamp them on every write made for a person;
-- machine writes and version moves caused by a write to another record
-- leave `updated_by` as it is.
--
-- The migration writes no row. Adding a column updates no row, so the
-- append-only triggers on `changelog` (0063), the full-text triggers on
-- the two tables (0041) and the duplicate-recheck triggers (0129, which
-- fire on updates of named columns) do not fire. Every existing record
-- reads NULL in both columns and keeps it: the stamps are not filled in
-- after the fact.
--
-- Neither column is published: the export formatters and the canonical
-- CSV name their columns one by one.
--
-- Version: v0.10.0
ALTER TABLE entities ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE entities ADD COLUMN updated_by TEXT REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE places ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE places ADD COLUMN updated_by TEXT REFERENCES users(id) ON DELETE SET NULL;
