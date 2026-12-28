-- The version of a capture QC review's drafts.
--
-- A review's drafts (`capture_qc_drafts`, `capture_qc_requests` not yet
-- sent) are written and cleared through the drafts route while the
-- review lasts, and copied into the set when it is sent to the scanner.
-- The send reads the drafts (for its audit row and its check that every
-- opening is decided) before its batch, so a draft written or cleared in
-- between must make the batch refuse. This migration adds
-- `capture_qc_draft_versions`: one row per delivery whose drafts were
-- ever written, with a counter that every draft write and every clear
-- of drafts raises by one. The send reads the counter with the drafts
-- and its batch requires the same value; a delivery with no row reads
-- as version 0.
--
-- The migration is additive: a new table, no existing row changed.
--
-- Version: v0.12.0

CREATE TABLE capture_qc_draft_versions (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  PRIMARY KEY (tenant_id, delivery_id),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT
);
