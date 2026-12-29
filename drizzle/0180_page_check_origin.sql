-- Changes marked on the pages of a published volume.
--
-- A steward who finds a fault in a published volume marks the pages to be
-- captured or processed again and sends the changes together. The marks
-- are kept as the answers of a page check that no run opened. This
-- migration adds what tells the two checks apart, and what gives an
-- opening its decision back when a new capture is no longer asked for:
--
--   - `pipeline_page_checks.origin`: `run` for the check of a run's
--     pages, as every row so far is, and `change` for the changes marked
--     on a published volume.
--   - A unique index on the volume, for the checks of origin `change`
--     that are neither finished nor discarded: the changes not yet sent
--     are one list, shared by everyone who may send them.
--   - `capture_qc_prior_decisions`: the decision an opening had when a
--     request for a new capture replaced it with a rejection, with its
--     note, its problem, its person and its time. The withdrawal of the
--     last request the unit has not read writes it back.
--
-- The migration is additive and writes no row. The former code still runs
-- under it: it never names the column, and every row it writes takes the
-- default.
--
-- Version: v0.12.0

ALTER TABLE pipeline_page_checks ADD COLUMN origin TEXT NOT NULL DEFAULT 'run' CHECK (origin IN ('run','change'));
CREATE UNIQUE INDEX pipeline_page_checks_change_idx
  ON pipeline_page_checks (tenant_id, pipeline_volume_id) WHERE origin = 'change' AND finished_at IS NULL AND superseded_at IS NULL;
CREATE TABLE capture_qc_prior_decisions (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL,
  captua_record_id INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected','excluded','missing_page')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('blur','glare','shadow','focus','exposure','dirt','framing','obstruction','other')),
  side TEXT CHECK (side IS NULL OR side IN ('left','right','both')),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 2000),
  problem TEXT CHECK (problem IS NULL OR problem IN ('blur','glare','shadow','focus','exposure','dirt','framing','obstruction','damaged','repeated','out_of_order','missing','blank','other')),
  decided_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  decided_by_name TEXT NOT NULL CHECK (length(decided_by_name) BETWEEN 1 AND 256),
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, delivery_id, captua_record_id),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT
);
