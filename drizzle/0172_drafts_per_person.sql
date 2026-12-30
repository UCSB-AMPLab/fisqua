-- One draft of a record per person.
--
-- `drafts` keeps the unsaved edits of a record's form. Its unique index
-- (`drafts_record_idx`, migration 0050) was on the workspace and the
-- record, so a workspace had one draft of each record: when a second
-- person edited it, their draft replaced the first person's. The index
-- now includes the person, and each has their own.
--
-- The new key is weaker than the old one, so no row can break it. No
-- row is written. Code that finds a draft by workspace and record still
-- runs under the new index, so the migration goes before the code; the
-- new code names the four columns of the index and needs it.
--
-- Version: v0.12.0

DROP INDEX drafts_record_idx;

CREATE UNIQUE INDEX drafts_record_idx ON drafts(tenant_id, record_id, record_type, user_id);
