-- Links between related descriptions.
--
-- A description can be related to another description in the same
-- workspace: the unit that ISAD(G) 3.5.3 and DACS 6.3 call related
-- materials, when it is catalogued in Fisqua. Until now the only way to
-- record it was the related materials text. This migration adds
-- `description_links`, one row per pair:
--
--   - the workspace (`tenant_id`), which both descriptions belong to;
--   - the two descriptions, the lower id first (`description_a_id <
--     description_b_id`, which a CHECK enforces), so a pair is stored
--     once and in one direction, and a link from a description to
--     itself cannot be stored. Deleting either description deletes the
--     row;
--   - who made the link (`created_by`; NULL once that user is deleted)
--     and when.
--
-- There is one kind of link, "related", and it holds both ways: both
-- descriptions read the same row. A unique index on the pair refuses a
-- second row for it and serves the reads by the first description; an
-- index on the second description serves the reads from that side.
--
-- The migration is additive: CREATE TABLE and CREATE INDEX. It updates
-- no existing row.
--
-- Version: v0.12.0

CREATE TABLE description_links (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  description_a_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE,
  description_b_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  CHECK (description_a_id < description_b_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX description_links_pair_idx ON description_links(description_a_id, description_b_id);
--> statement-breakpoint
CREATE INDEX description_links_b_idx ON description_links(description_b_id);
