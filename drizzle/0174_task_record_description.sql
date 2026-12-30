-- The description a covered link belongs to.
--
-- A query about a name can be on a description's link to a person, which
-- its task covers by the link's id (`task_records`, type `entity-link`).
-- A description with an open query is not deleted. When the link is
-- removed and made again it has another id, and nothing then said which
-- description the query was about. This migration adds
-- `task_records.description_id`, set on a covered link as the query is
-- filed, and an index for the check.
--
-- The migration is additive. `task_records` is append-only, so the rows
-- there are keep a null `description_id`, and their description is still
-- found by the link's id. The code before it still runs under it.
--
-- Version: v0.12.0

ALTER TABLE task_records ADD COLUMN description_id TEXT;

CREATE INDEX task_records_description_idx ON task_records(description_id) WHERE description_id IS NOT NULL;
