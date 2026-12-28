-- Meeting retake requests on published volumes.
--
-- A retake request (0160) can be met on a volume Fisqua processed: the
-- volume is reopened, a new image is captured, reviewed and processed,
-- and the volume is published again with the change applied to its
-- cataloguing pages. This migration adds what that needs:
--
--   - `pipeline_volumes.reopened_at`: when a published volume was
--     reopened for a retake; NULL otherwise. A run counts against the
--     volume only when it was created after this time.
--   - `volumes.pages_revision`: raised each time the volume's pages
--     change, so a save made from an older page list can be refused.
--   - `retake_requests`: the kind of request (a replacement or an
--     insertion), the cataloguing page position a missing page follows
--     (0 for before page 1), the entry it joins and that entry's range
--     when it was chosen, what was sent to the unit and by whom, the
--     pages inserted for it, who closed it, and its stage. `state` keeps
--     its three values: a request stays open through every stage until
--     it is met or withdrawn. `queued` is a request sent while a run is
--     open, which goes to the unit once that run's result is published.
--   - `pipeline_published_pages`: the page list each publication was
--     made from, one row per page. Volumes published before this
--     migration have none.
--   - `volume_page_changes`: one row per publication that changed a
--     volume's pages, with the page map and how far the rebuild of the
--     manifests of its descriptions has gone.
--   - `pipeline_publications.superseded_at`: when a later publication of
--     the same volume took this one's place. The unique indexes of 0088
--     allowed one published row per volume for good; they now allow one
--     that is not superseded. A canonical key is held by at most one
--     publication in flight and at most one standing one.
--   - indexes on the tile roots of volumes and runs: each dispatch checks
--     that no other volume uses the roots it writes to.
--
-- The migration is additive: no table is rebuilt and no existing row
-- changes, apart from the defaults of the new columns.
--
-- Version: v0.12.0

ALTER TABLE pipeline_volumes ADD COLUMN reopened_at INTEGER;

ALTER TABLE volumes ADD COLUMN pages_revision INTEGER NOT NULL DEFAULT 0;

ALTER TABLE retake_requests ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('replace','insert'));
ALTER TABLE retake_requests ADD COLUMN gap_after INTEGER CHECK (gap_after IS NULL OR gap_after >= 0);
ALTER TABLE retake_requests ADD COLUMN entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL;
ALTER TABLE retake_requests ADD COLUMN entry_seen TEXT CHECK (entry_seen IS NULL OR json_valid(entry_seen));
ALTER TABLE retake_requests ADD COLUMN sent_at INTEGER;
ALTER TABLE retake_requests ADD COLUMN sent_by TEXT REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE retake_requests ADD COLUMN sent_delivery_id TEXT;
ALTER TABLE retake_requests ADD COLUMN sent_record_id INTEGER;
ALTER TABLE retake_requests ADD COLUMN sent_request_id TEXT;
ALTER TABLE retake_requests ADD COLUMN inserted_page_ids TEXT CHECK (inserted_page_ids IS NULL OR json_valid(inserted_page_ids));
ALTER TABLE retake_requests ADD COLUMN closed_by TEXT REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE retake_requests ADD COLUMN stage TEXT NOT NULL DEFAULT 'waiting' CHECK (stage IN ('waiting','queued','sent','needs_entry'));

CREATE TABLE pipeline_published_pages (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  publication_id TEXT NOT NULL REFERENCES pipeline_publications(id) ON DELETE RESTRICT,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  page_key TEXT NOT NULL,
  captua_record_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('left','right','single')),
  image_sha256 TEXT NOT NULL,
  quarter_turns INTEGER NOT NULL DEFAULT 0 CHECK (quarter_turns IN (0,1,2,3)),
  rotate_deg INTEGER,
  PRIMARY KEY (publication_id, seq)
);
CREATE INDEX pipeline_published_pages_volume_idx ON pipeline_published_pages (tenant_id, pipeline_volume_id);

CREATE TABLE volume_page_changes (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
  publication_id TEXT NOT NULL UNIQUE REFERENCES pipeline_publications(id) ON DELETE RESTRICT,
  page_map TEXT NOT NULL CHECK (json_valid(page_map)),
  state TEXT NOT NULL CHECK (state IN ('manifests','done')),
  cursor TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  CHECK ((state = 'done') = (finished_at IS NOT NULL))
);
CREATE INDEX volume_page_changes_state_idx ON volume_page_changes (state, created_at);
CREATE INDEX volume_page_changes_volume_idx ON volume_page_changes (volume_id);

ALTER TABLE pipeline_publications ADD COLUMN superseded_at INTEGER;
DROP INDEX pipeline_publications_published;
CREATE UNIQUE INDEX pipeline_publications_published
  ON pipeline_publications (pipeline_volume_id) WHERE status = 'published' AND superseded_at IS NULL;
DROP INDEX pipeline_publications_canonical_key;
CREATE UNIQUE INDEX pipeline_publications_canonical_key
  ON pipeline_publications (canonical_key) WHERE status IN ('claimed','copying');
CREATE UNIQUE INDEX pipeline_publications_canonical_published
  ON pipeline_publications (canonical_key) WHERE status = 'published' AND superseded_at IS NULL;

CREATE INDEX pipeline_volumes_tile_root_idx ON pipeline_volumes (tenant_id, current_tile_root);
CREATE INDEX pipeline_run_volumes_tile_root_idx ON pipeline_run_volumes (tenant_id, tile_root);
