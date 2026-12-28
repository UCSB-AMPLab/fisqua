-- When the form that wrote a draft was opened.
--
-- A person can have one record open in two tabs, and their draft of it is
-- whichever tab wrote last. A save deletes the draft it supersedes. Until
-- now it could not tell a draft written by a tab opened later, so a save
-- from the older tab deleted it.
--
--   - `drafts.form_opened_at`: when, in milliseconds, the form that wrote
--     the draft was opened. NULL for a draft written before this column,
--     or by a page loaded before it; a save deletes such a draft as before.
--
-- No row is written. The former code still runs under this migration: it
-- never names the column.
--
-- Version: v0.12.0

ALTER TABLE drafts ADD COLUMN form_opened_at INTEGER;
