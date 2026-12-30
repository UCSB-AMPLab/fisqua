-- The missing-opening requests removed during a capture QC review.
--
-- During a review the doer asks for missing openings and can remove a
-- request again (`capture_qc_requests` with no `sent_at`, deleted when
-- it is removed). The viewer sends each request again until it is
-- answered, so a request sent again late could be saved after the doer
-- removed it, and would then go to the scanner. This migration adds
-- `capture_qc_cleared_requests`: the ids removed from a delivery's
-- drafts, which the drafts route no longer saves. The rows are deleted
-- with the drafts, when the review is sent or withdrawn.
--
-- The migration is additive: a new table, no existing row changed. The
-- code before it still runs under it.
--
-- Version: v0.12.0

CREATE TABLE capture_qc_cleared_requests (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, delivery_id, request_id),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT
);
