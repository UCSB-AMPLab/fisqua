-- The capture delivery each publication was made from.
--
-- A scanning unit that asks about a volume is told which of its
-- manifests the published volume came from, so that it can tell the
-- pages the public sees from those of a newer handover still under
-- review. `pipeline_publications.delivery_id` keeps it: the id of the
-- delivery that held the volume when the publication was committed. It
-- is NULL for a volume registered without a delivery, and for every
-- publication made before this migration.
--
-- A delivery's key is its workspace and its id together, and SQLite
-- cannot add a foreign key over two columns to a table that exists, so
-- the column carries none. The publishing batch copies the id from the
-- delivery's own row, and deliveries are never deleted.
--
-- The migration is additive: no table is rebuilt and no row is changed.
--
-- Version: v0.12.0

ALTER TABLE pipeline_publications ADD COLUMN delivery_id TEXT;
