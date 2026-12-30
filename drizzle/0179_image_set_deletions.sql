-- The replaced image sets an operator deleted from storage.
--
-- Each time a published volume is processed again, its tiles and page
-- text go to a new folder and the earlier ones stay in the tiles bucket.
-- An operator can delete the earlier ones with `fisqua capture
-- old-tiles`. This migration adds the record of those deletions:
--
--   - `pipeline_image_set_deletions`: the workspace, the volume, the
--     publication that replaced the set and when, the set's folder
--     (`image_root`), the digest of the list the operator confirmed, the
--     files, versions and bytes storage held when the deletion started,
--     and who started and finished it, and when. `finished_at` is NULL
--     from before the first file is deleted until none is left.
--   - A unique index on the workspace and the folder: a set is deleted
--     once.
--
-- The migration is additive and writes no row. The former code still runs
-- under it: it never names the table.
--
-- Version: v0.12.0

CREATE TABLE pipeline_image_set_deletions (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  publication_id TEXT NOT NULL REFERENCES pipeline_publications(id) ON DELETE RESTRICT,
  image_root TEXT NOT NULL,
  replaced_at INTEGER NOT NULL,
  list_sha256 TEXT NOT NULL,
  files INTEGER NOT NULL,
  versions INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  started_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  finished_at INTEGER,
  finished_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  CHECK ((finished_at IS NULL) = (finished_by IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX pipeline_image_set_deletions_root_idx ON pipeline_image_set_deletions (tenant_id, image_root);
