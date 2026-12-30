-- Descriptions whose IIIF manifest is still to be written, and the manifests themselves.
--
-- Fisqua creates descriptions from a volume's approved entries in one
-- batch, and writes each description's manifest to the manifest bucket
-- once that batch has committed. A manifest write can fail after the
-- descriptions exist. Each description created this way is written with
-- `manifest_pending = 1`, and the flag is cleared when its manifest is
-- written, so a description whose manifest was not written stays listed
-- and its manifest can be written again from the rows it was built from.
-- Every other description reads 0.
--
-- Version: v0.12.0
ALTER TABLE descriptions ADD COLUMN manifest_pending INTEGER NOT NULL DEFAULT 0;

-- Each manifest still to be written, as the batch that created its
-- description built it: the description creation task it came from, the
-- destination it was built for (the storage endpoint, the bucket, the key
-- prefix under it, and the public address the manifest's id is built
-- under), its object key
-- under that prefix, and the manifest itself. After the batch commits,
-- each body is written to its key and its row deleted. A write that
-- fails leaves its row, so the same manifest can be written again later
-- from what is stored here, whatever has changed in the volume or its
-- entries since; it is written only to the destination it was built
-- for. The reason the last write was not made is kept with the row
-- (`last_error`), so it stays visible, with when a write was last tried
-- (`attempted_at`; NULL until then) and how many attempts have been
-- recorded (`attempt_seq`, raised by each). Retries take rows never tried
-- first, then those tried longest ago, then by key
-- (`pending_manifests_order_idx`). A run records an attempt only on a row
-- still at the revision and `attempt_seq` it read, so it never replaces
-- an attempt another run recorded meanwhile. `revision` identifies the
-- stored manifest: it is set afresh whenever a row is inserted, and any
-- statement that changes a row's destination, key or body sets it
-- afresh, so a writer can check that the row it recorded is the one it
-- wrote. The row goes with its description.
CREATE TABLE pending_manifests (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  description_id TEXT PRIMARY KEY NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE,
  task_id TEXT,
  endpoint TEXT NOT NULL,
  bucket TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  base_url TEXT NOT NULL,
  object_key TEXT NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body)),
  last_error TEXT,
  attempted_at INTEGER,
  attempt_seq INTEGER NOT NULL DEFAULT 0,
  revision TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  created_at INTEGER NOT NULL
);
CREATE INDEX pending_manifests_tenant_idx ON pending_manifests(tenant_id, created_at);
CREATE INDEX pending_manifests_task_idx ON pending_manifests(task_id);
CREATE INDEX pending_manifests_order_idx ON pending_manifests(tenant_id, attempted_at, object_key);

-- One lease per manifest key while Fisqua writes to it. Every manifest
-- write of Fisqua's (after an approval, and every retry) takes the key's
-- lease first: a row inserted, or an expired one taken over, carrying the
-- writer's token, which the writer reads back before it writes. Under the
-- lease the writer checks again that the description still exists, is
-- still pending, still holds the key's code and still has the same stored
-- manifest (its revision) for the same destination, and that enough of
-- the lease is left for the write to finish; then it writes, records the
-- write, and deletes the lease. A writer that cannot take the lease
-- leaves its manifest stored for later.
-- A lease that outlives `expires_at` can be taken over. The media
-- pipeline's own manifest writes do not take part.
CREATE TABLE manifest_write_leases (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  object_key TEXT NOT NULL,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, object_key)
);
