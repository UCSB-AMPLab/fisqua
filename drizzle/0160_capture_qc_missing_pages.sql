-- Missing pages, missing-opening requests, the handover's contract
-- version, and retake requests from page flags.
--
-- Capture QC and the splitting screen's page flags share one problem
-- vocabulary: the nine image-quality codes the exchange contract names
-- for a rejection, the sequence-or-content codes (damaged, repeated,
-- out_of_order, missing, blank), and other. In capture QC a missing page
-- reaches the scanner as the contract's `missing_page` decision, or as a
-- `missing_opening` request for an opening never captured (contract
-- §10.4). This migration:
--
--   - rebuilds `capture_qc_decisions`, and `capture_qc_rotations` that
--     refers to it, as migration 0111 did: the decision may also be
--     `missing_page`, which carries `side` `left` or `right` and no
--     reason, and each decision gains `problem`, the vocabulary code the
--     reviewer chose (NULL for decisions made before). Rows are copied
--     whole; neither table has a child with an ON DELETE action, so no
--     row elsewhere is touched;
--   - adds `capture_qc_requests`: one row per missing-opening request,
--     on the delivery it was made on: after which record, how many
--     openings (NULL: one placeholder), what is expected (optional, 1 to
--     256 characters), a note (1 to 2,000 characters), who asked, by id
--     and by the name the unit is told, and when. `sent_at` is NULL while
--     the request is a draft of a review, and the time of the send once
--     the unit can read it;
--   - adds `capture_deliveries.contract_minor`, the minor version of the
--     contract the handover was made under, written at registration.
--     Deliveries before this migration keep NULL, which counts as below
--     1.9: they get no missing-page decision or request until the next
--     handover;
--   - adds `retake_requests`: a page flag resolved as a retake request
--     files one row (the volume and page of the splitting screen, the
--     flag, the problem code and an optional note, `other` needing one,
--     who asked and when), open until it is met or withdrawn
--     (`closed_at` set exactly when it is no longer open). Retakes lists
--     the open ones; capture QC, its hold and intake do not read them.
--
-- Version: v0.12.0

CREATE TABLE capture_qc_decisions_hold AS SELECT * FROM capture_qc_decisions;
--> statement-breakpoint
CREATE TABLE capture_qc_rotations_hold AS SELECT * FROM capture_qc_rotations;
--> statement-breakpoint
DROP TABLE capture_qc_rotations;
--> statement-breakpoint
DROP TABLE capture_qc_decisions;
--> statement-breakpoint
CREATE TABLE capture_qc_decisions (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL,
  captua_record_id INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved','rejected','excluded','missing_page')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('blur','glare','shadow','focus','exposure','dirt','framing','obstruction','other')),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 2000),
  decided_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  decided_by_name TEXT NOT NULL CHECK (length(decided_by_name) BETWEEN 1 AND 256),
  decided_at INTEGER NOT NULL,
  set_revision INTEGER NOT NULL DEFAULT 0,
  side TEXT CHECK (side IS NULL OR side IN ('left','right','both')),
  problem TEXT CHECK (problem IS NULL OR problem IN ('blur','glare','shadow','focus','exposure','dirt','framing','obstruction','damaged','repeated','out_of_order','missing','blank','other')),
  PRIMARY KEY (tenant_id, delivery_id, captua_record_id),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_qc_sets(tenant_id, delivery_id) ON DELETE RESTRICT,
  CHECK ((decision = 'rejected') = (reason IS NOT NULL)),
  CHECK (reason IS NOT 'other' OR note IS NOT NULL),
  CHECK (side IS NULL OR decision = 'rejected' OR (decision = 'missing_page' AND side IN ('left','right'))),
  CHECK (decision <> 'missing_page' OR side IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE capture_qc_rotations (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL,
  captua_record_id INTEGER NOT NULL,
  capture_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('left','right','single')),
  quarter_turns INTEGER NOT NULL CHECK (quarter_turns BETWEEN 1 AND 3),
  PRIMARY KEY (tenant_id, delivery_id, captua_record_id, capture_id, role),
  FOREIGN KEY (tenant_id, delivery_id, captua_record_id)
    REFERENCES capture_qc_decisions(tenant_id, delivery_id, captua_record_id) ON DELETE RESTRICT
);
--> statement-breakpoint
INSERT INTO capture_qc_decisions (tenant_id, delivery_id, captua_record_id, decision, reason, note,
  decided_by, decided_by_name, decided_at, set_revision, side, problem)
SELECT tenant_id, delivery_id, captua_record_id, decision, reason, note,
  decided_by, decided_by_name, decided_at, set_revision, side, NULL
FROM capture_qc_decisions_hold;
--> statement-breakpoint
INSERT INTO capture_qc_rotations (tenant_id, delivery_id, captua_record_id, capture_id, role, quarter_turns)
SELECT tenant_id, delivery_id, captua_record_id, capture_id, role, quarter_turns
FROM capture_qc_rotations_hold;
--> statement-breakpoint
DROP TABLE capture_qc_rotations_hold;
--> statement-breakpoint
DROP TABLE capture_qc_decisions_hold;
--> statement-breakpoint
CREATE TABLE capture_qc_requests (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind = 'missing_opening'),
  after_record_id INTEGER NOT NULL,
  count INTEGER CHECK (count IS NULL OR count BETWEEN 1 AND 100),
  expected TEXT CHECK (expected IS NULL OR length(expected) BETWEEN 1 AND 256),
  note TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 2000),
  requested_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  requested_by_name TEXT NOT NULL CHECK (length(requested_by_name) BETWEEN 1 AND 256),
  requested_at INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX capture_qc_requests_delivery_idx ON capture_qc_requests (tenant_id, delivery_id);
--> statement-breakpoint
ALTER TABLE capture_deliveries ADD COLUMN contract_minor INTEGER CHECK (contract_minor IS NULL OR contract_minor >= 0);
--> statement-breakpoint
CREATE TABLE retake_requests (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES volume_pages(id) ON DELETE CASCADE,
  qc_flag_id TEXT REFERENCES qc_flags(id) ON DELETE SET NULL,
  problem TEXT NOT NULL CHECK (problem IN ('blur','glare','shadow','focus','exposure','dirt','framing','obstruction','damaged','repeated','out_of_order','missing','blank','other')),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 2000),
  requested_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  requested_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','met','withdrawn')),
  closed_at INTEGER,
  CHECK (problem <> 'other' OR note IS NOT NULL),
  CHECK ((state = 'open') = (closed_at IS NULL))
);
--> statement-breakpoint
CREATE INDEX retake_requests_tenant_state_idx ON retake_requests (tenant_id, state, requested_at);
--> statement-breakpoint
CREATE INDEX retake_requests_volume_idx ON retake_requests (volume_id);
