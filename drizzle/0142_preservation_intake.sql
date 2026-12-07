-- Preservation intake: the preservation run as a kind of pipeline run,
-- and the tables that follow it.
--
-- When capture QC's hold on a capture volume lifts, Fisqua starts a
-- `preserve_volume` run that writes the capture round as the next
-- version of the volume's OCFL object in the federation's preservation
-- bucket and its second copy, and reports back
-- (`app/lib/preservation/intake.server.ts`). Like the review run it is a
-- row of `pipeline_runs` (spec, callback token, one chunk, expiry),
-- started by the scheduled tick with no person behind it. What the run
-- registers goes into the tables of migration 0141 as they are: the
-- object, its version (with the delivery it came from in
-- `preservation_versions.delivery_id`), its copies and its events (the
-- round's master set in the `version-added` event's detail), so this
-- migration adds no column to them. It:
--
--   - lets `pipeline_runs.kind` take `preserve_volume`, and gives it, as
--     the review run has, no purpose and no required user;
--   - adds `preservation_intake_runs`, one row per preservation run: the
--     volume and delivery it preserves, the federation, the OCFL id of
--     the object and the version the run writes (a copy-only run: the
--     version whose second copy it makes), a copy-only flag and its
--     attempt number, the revision of the delivery's capture QC set it
--     started from (`qc_revision`, 0 for none), the SHA-256 of the spec and of the round's master
--     SHA-256s, what the report must match (`expect`), its state, the
--     report's idempotency fields and stored response
--     (`dispatch_unknown` is a run whose dispatch got no answer: it holds
--     the volume until its callback arrives or, its token expired, it is
--     held for review; `second_copy_waiting` is a later version whose
--     second copy failed while the registry held no Dropbox copy of the
--     version before it, which waits without spending a copy retry), the
--     last error, the report's warnings (a JSON
--     array of strings, such as a staging cleanup left incomplete, which
--     change nothing registered), and when it was made and reported. A
--     run whose canonical copy failed part-way is `needs_review`: a
--     partial version may sit in the object's root, and no run of the
--     volume starts until an operator records it cleared (`cleared_at`,
--     `cleared_by`, `fisqua preservation intake-cleared`). The object
--     is named by its OCFL id, not by a key: a run of a new object's v1
--     starts before the object is registered;
--   - adds `preservation_volume_holders`, one row per capture volume
--     that has had a preservation run: the run that holds the volume,
--     which is the run that claimed it last. The claim batch sets it and
--     closes every other open run of the volume; only the holder's report
--     is taken;
--   - adds `preservation_copy_retry_requests`, one row per operator
--     request to retry the second copy of an object's version (`fisqua
--     preservation retry-copy`), keyed to that version of an object of
--     its own workspace and federation; a request starts the version's
--     copy attempts again;
--   - adds `capture_deliveries.preservation_considered_at`,
--     `preservation_considered_reason` and
--     `preservation_considered_revision`: when, why, and at which revision
--     of the delivery's capture QC set the tick found nothing to preserve
--     for it (its round already the object's head, or a refusal of its
--     own), so later ticks leave it out until that set's revision moves.
--
-- SQLite cannot change a CHECK in place, so `pipeline_runs` is rebuilt.
-- Five tables reference it with ON DELETE RESTRICT: the four 0102 rebuilt
-- (`pipeline_run_chunks`, `pipeline_run_volumes`, `pipeline_review_items`
-- and `pipeline_publications`, which also references
-- `pipeline_run_volumes`) and `capture_review_runs` (0103). RESTRICT acts
-- at once, so all six are rebuilt together, as 0102 did: each is copied
-- to a plain holding table; the children are dropped, then the parent;
-- each is created again, parent first, with its definition as the
-- migrations up to 0141 left it except for the three changes to
-- `pipeline_runs` (`pipeline_run_volumes` with 0103's `review_purge` in
-- the place ADD COLUMN put it); each is filled from its holding table
-- with explicit column lists; and the holding tables are dropped. Every
-- index is created again under its own name, 0112's two included. The
-- `tenants_slug_frozen` trigger (0091) reads `pipeline_run_volumes` by
-- name and is untouched. The file runs as one D1 transaction, so a
-- failure leaves the tables as they were.
--
-- Version: v0.11.0

CREATE TABLE pipeline_runs_hold AS SELECT * FROM pipeline_runs;
--> statement-breakpoint
CREATE TABLE pipeline_run_chunks_hold AS SELECT * FROM pipeline_run_chunks;
--> statement-breakpoint
CREATE TABLE pipeline_run_volumes_hold AS SELECT * FROM pipeline_run_volumes;
--> statement-breakpoint
CREATE TABLE pipeline_review_items_hold AS SELECT * FROM pipeline_review_items;
--> statement-breakpoint
CREATE TABLE pipeline_publications_hold AS SELECT * FROM pipeline_publications;
--> statement-breakpoint
CREATE TABLE capture_review_runs_hold AS SELECT * FROM capture_review_runs;
--> statement-breakpoint
DROP TABLE capture_review_runs;
--> statement-breakpoint
DROP TABLE pipeline_publications;
--> statement-breakpoint
DROP TABLE pipeline_review_items;
--> statement-breakpoint
DROP TABLE pipeline_run_volumes;
--> statement-breakpoint
DROP TABLE pipeline_run_chunks;
--> statement-breakpoint
DROP TABLE pipeline_runs;
--> statement-breakpoint
CREATE TABLE pipeline_runs (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  federation_id TEXT REFERENCES federations(id) ON DELETE RESTRICT,
  user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('volume_run','item_pdf','review_run','preserve_volume')),
  purpose TEXT CHECK (purpose IS NULL OR purpose IN ('sample','wave')),
  regenerates_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','dispatched','running','completed','halted','error','cancelled')),
  runner_image TEXT NOT NULL CHECK (
    length(runner_image) > 72
    AND substr(runner_image, -72, 8) = '@sha256:'
    AND substr(runner_image, -64) NOT GLOB '*[^0-9a-f]*'),
  script_version TEXT NOT NULL CHECK (length(trim(script_version)) > 0),
  arch TEXT NOT NULL CHECK (arch = 'x64'),
  max_review_frac REAL NOT NULL CHECK (max_review_frac >= 0 AND max_review_frac <= 1),
  spec_key TEXT NOT NULL,
  spec_sha256 TEXT NOT NULL CHECK (length(spec_sha256) = 64),
  spec_url_expires_at INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL CHECK (chunk_count >= 1),
  volume_count INTEGER NOT NULL CHECK (volume_count >= 1),
  volumes_reported INTEGER NOT NULL DEFAULT 0,
  callback_token_hash TEXT NOT NULL CHECK (length(callback_token_hash) = 64),
  token_expires_at INTEGER NOT NULL,
  token_revoked_at INTEGER,
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  completed_at INTEGER,
  CHECK (spec_url_expires_at < token_expires_at),
  CHECK ((status IN ('pending','dispatched','running') AND token_revoked_at IS NULL)
      OR (status IN ('completed','error','cancelled') AND token_revoked_at IS NOT NULL)
      OR status = 'halted'),
  CHECK ((kind IN ('review_run','preserve_volume')) = (purpose IS NULL)),
  CHECK (kind IN ('review_run','preserve_volume') OR user_id IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX pipeline_runs_open_idx ON pipeline_runs (token_revoked_at, token_expires_at);
--> statement-breakpoint
CREATE INDEX pipeline_runs_tenant_idx ON pipeline_runs (tenant_id, created_at);
--> statement-breakpoint
CREATE TABLE pipeline_run_chunks (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','dispatched','failed','not_sent','completed')),
  dispatch_error TEXT CHECK (dispatch_error IS NULL OR json_valid(dispatch_error)),
  claim_id TEXT,
  idempotency_key TEXT,
  body_sha256 TEXT,
  stored_response TEXT,
  attempt TEXT,
  conclusion TEXT CHECK (conclusion IS NULL OR conclusion IN ('success','failure','cancelled')),
  unreported_volume_ids TEXT CHECK (unreported_volume_ids IS NULL OR json_valid(unreported_volume_ids)),
  dispatched_at INTEGER,
  reported_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, chunk_index)
);
--> statement-breakpoint
CREATE INDEX pipeline_run_chunks_tenant_idx ON pipeline_run_chunks (tenant_id, status);
--> statement-breakpoint
CREATE TABLE pipeline_run_volumes (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  declaration_id TEXT NOT NULL REFERENCES pipeline_recipe_declarations(id) ON DELETE RESTRICT,
  job_index INTEGER NOT NULL CHECK (job_index >= 0),
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  reference_code TEXT NOT NULL,
  tile_root TEXT NOT NULL,
  expected_count INTEGER NOT NULL CHECK (expected_count >= 1),
  resolved_recipe TEXT NOT NULL CHECK (json_valid(resolved_recipe)),
  status TEXT NOT NULL DEFAULT 'dispatched'
    CHECK (status IN ('dispatched','prepared','review_pending','aborted','halted')),
  claim_id TEXT,
  idempotency_key TEXT,
  body_sha256 TEXT,
  stored_response TEXT,
  attempt TEXT,
  runner_versions TEXT,
  stages TEXT,
  qc TEXT,
  verification TEXT,
  flags_count INTEGER,
  flags TEXT CHECK (flags IS NULL OR json_valid(flags)),
  flags_truncated INTEGER NOT NULL DEFAULT 0,
  flags_ingested_at INTEGER,
  flags_ingest_attempts INTEGER NOT NULL DEFAULT 0 CHECK (flags_ingest_attempts >= 0),
  tiles_bytes INTEGER,
  ocr_bytes INTEGER,
  elapsed_s REAL,
  manifest_key TEXT,
  report_key TEXT,
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  reported_at INTEGER,
  created_at INTEGER NOT NULL,
  review_purge TEXT CHECK (review_purge IS NULL OR json_valid(review_purge)),
  UNIQUE (run_id, pipeline_volume_id)
);
--> statement-breakpoint
CREATE INDEX pipeline_run_volumes_chunk_idx ON pipeline_run_volumes (run_id, chunk_index, status);
--> statement-breakpoint
CREATE INDEX pipeline_run_volumes_flags_idx ON pipeline_run_volumes (flags_truncated, flags_ingested_at);
--> statement-breakpoint
CREATE INDEX pipeline_run_volumes_tenant_idx ON pipeline_run_volumes (tenant_id, status, reported_at);
--> statement-breakpoint
CREATE INDEX pipeline_run_volumes_volume_idx ON pipeline_run_volumes (pipeline_volume_id, created_at);
--> statement-breakpoint
CREATE TABLE pipeline_review_items (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  page_key TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('preprocess','render','ocr','tile')),
  code TEXT NOT NULL,
  summary TEXT NOT NULL,
  declaration_id TEXT NOT NULL,
  declaration_version INTEGER NOT NULL,
  script_version TEXT NOT NULL,
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('accept','amend','accept_with_record')),
  verdict_note TEXT,
  verdict_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  verdict_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, pipeline_volume_id, page_key, stage, code)
);
--> statement-breakpoint
CREATE INDEX pipeline_review_items_open_idx
  ON pipeline_review_items (tenant_id, pipeline_volume_id) WHERE verdict IS NULL;
--> statement-breakpoint
CREATE TABLE pipeline_publications (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  run_volume_id TEXT NOT NULL REFERENCES pipeline_run_volumes(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('claimed','copying','published','failed','abandoned')),
  claim_id TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  canonical_expect TEXT NOT NULL CHECK (json_valid(canonical_expect)),
  description_before TEXT CHECK (description_before IS NULL OR json_valid(description_before)),
  previous_catalogue_url TEXT,
  previous_manifest_sha256 TEXT,
  previous_manifest_etag TEXT,
  previous_manifest_copy_key TEXT,
  previous_image_roots TEXT CHECK (previous_image_roots IS NULL OR json_valid(previous_image_roots)),
  retirement_status TEXT NOT NULL DEFAULT 'none' CHECK (retirement_status IN ('none','pending')),
  ocr_pages_written INTEGER,
  ocr_bytes_read INTEGER,
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  needs_person INTEGER NOT NULL DEFAULT 0 CHECK (needs_person IN (0,1)),
  resolve_attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER NOT NULL,
  copying_at INTEGER,
  published_at INTEGER,
  finished_at INTEGER,
  previous_ocr_copy_key TEXT,
  previous_ocr_sha256 TEXT CHECK (previous_ocr_sha256 IS NULL OR length(previous_ocr_sha256) = 64),
  CHECK ((status = 'published') = (published_at IS NOT NULL)),
  CHECK (status <> 'copying' OR copying_at IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX pipeline_publications_stalled_idx
  ON pipeline_publications (needs_person, resolve_attempts, status, copying_at, claimed_at)
  WHERE status IN ('claimed','copying');
--> statement-breakpoint
CREATE INDEX pipeline_publications_tenant_idx
  ON pipeline_publications (tenant_id, status, claimed_at);
--> statement-breakpoint
CREATE UNIQUE INDEX pipeline_publications_canonical_key
  ON pipeline_publications (canonical_key) WHERE status IN ('claimed','copying','published');
--> statement-breakpoint
CREATE UNIQUE INDEX pipeline_publications_in_flight
  ON pipeline_publications (pipeline_volume_id) WHERE status IN ('claimed','copying');
--> statement-breakpoint
CREATE UNIQUE INDEX pipeline_publications_published
  ON pipeline_publications (pipeline_volume_id) WHERE status = 'published';
--> statement-breakpoint
CREATE TABLE capture_review_runs (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  review_prefix TEXT NOT NULL CHECK (length(review_prefix) > 1 AND substr(review_prefix, -1) = '/'),
  status TEXT NOT NULL DEFAULT 'dispatched'
    CHECK (status IN ('dispatched','review_ready','aborted','halted')),
  claim_id TEXT,
  idempotency_key TEXT,
  body_sha256 TEXT,
  stored_response TEXT,
  attempt TEXT,
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  tiles_bytes INTEGER,
  report_key TEXT,
  reported_at INTEGER,
  created_at INTEGER NOT NULL,
  purge_status TEXT CHECK (purge_status IS NULL OR purge_status IN ('purged','failed')),
  purged_at INTEGER,
  PRIMARY KEY (tenant_id, run_id, pipeline_volume_id),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((purge_status IS 'purged') = (purged_at IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX capture_review_runs_delivery_idx ON capture_review_runs (tenant_id, delivery_id, created_at);
--> statement-breakpoint
CREATE INDEX capture_review_runs_volume_idx ON capture_review_runs (tenant_id, pipeline_volume_id, created_at);
--> statement-breakpoint
INSERT INTO pipeline_runs (id, tenant_id, federation_id, user_id, kind, purpose, regenerates_run_id, status, runner_image, script_version, arch, max_review_frac, spec_key, spec_sha256, spec_url_expires_at, chunk_count, volume_count, volumes_reported, callback_token_hash, token_expires_at, token_revoked_at, error, created_at, dispatched_at, completed_at)
  SELECT id, tenant_id, federation_id, user_id, kind, purpose, regenerates_run_id, status, runner_image, script_version, arch, max_review_frac, spec_key, spec_sha256, spec_url_expires_at, chunk_count, volume_count, volumes_reported, callback_token_hash, token_expires_at, token_revoked_at, error, created_at, dispatched_at, completed_at FROM pipeline_runs_hold;
--> statement-breakpoint
INSERT INTO pipeline_run_chunks (id, run_id, tenant_id, chunk_index, status, dispatch_error, claim_id, idempotency_key, body_sha256, stored_response, attempt, conclusion, unreported_volume_ids, dispatched_at, reported_at, created_at)
  SELECT id, run_id, tenant_id, chunk_index, status, dispatch_error, claim_id, idempotency_key, body_sha256, stored_response, attempt, conclusion, unreported_volume_ids, dispatched_at, reported_at, created_at FROM pipeline_run_chunks_hold;
--> statement-breakpoint
INSERT INTO pipeline_run_volumes (id, run_id, tenant_id, pipeline_volume_id, declaration_id, job_index, chunk_index, reference_code, tile_root, expected_count, resolved_recipe, status, claim_id, idempotency_key, body_sha256, stored_response, attempt, runner_versions, stages, qc, verification, flags_count, flags, flags_truncated, flags_ingested_at, flags_ingest_attempts, tiles_bytes, ocr_bytes, elapsed_s, manifest_key, report_key, error, reported_at, created_at, review_purge)
  SELECT id, run_id, tenant_id, pipeline_volume_id, declaration_id, job_index, chunk_index, reference_code, tile_root, expected_count, resolved_recipe, status, claim_id, idempotency_key, body_sha256, stored_response, attempt, runner_versions, stages, qc, verification, flags_count, flags, flags_truncated, flags_ingested_at, flags_ingest_attempts, tiles_bytes, ocr_bytes, elapsed_s, manifest_key, report_key, error, reported_at, created_at, review_purge FROM pipeline_run_volumes_hold;
--> statement-breakpoint
INSERT INTO pipeline_review_items (id, tenant_id, pipeline_volume_id, run_id, page_key, stage, code, summary, declaration_id, declaration_version, script_version, verdict, verdict_note, verdict_by, verdict_at, created_at)
  SELECT id, tenant_id, pipeline_volume_id, run_id, page_key, stage, code, summary, declaration_id, declaration_version, script_version, verdict, verdict_note, verdict_by, verdict_at, created_at FROM pipeline_review_items_hold;
--> statement-breakpoint
INSERT INTO pipeline_publications (id, tenant_id, pipeline_volume_id, run_id, run_volume_id, user_id, status, claim_id, canonical_url, canonical_key, manifest_sha256, canonical_expect, description_before, previous_catalogue_url, previous_manifest_sha256, previous_manifest_etag, previous_manifest_copy_key, previous_image_roots, retirement_status, ocr_pages_written, ocr_bytes_read, error, needs_person, resolve_attempts, claimed_at, copying_at, published_at, finished_at, previous_ocr_copy_key, previous_ocr_sha256)
  SELECT id, tenant_id, pipeline_volume_id, run_id, run_volume_id, user_id, status, claim_id, canonical_url, canonical_key, manifest_sha256, canonical_expect, description_before, previous_catalogue_url, previous_manifest_sha256, previous_manifest_etag, previous_manifest_copy_key, previous_image_roots, retirement_status, ocr_pages_written, ocr_bytes_read, error, needs_person, resolve_attempts, claimed_at, copying_at, published_at, finished_at, previous_ocr_copy_key, previous_ocr_sha256 FROM pipeline_publications_hold;
--> statement-breakpoint
INSERT INTO capture_review_runs (tenant_id, run_id, delivery_id, pipeline_volume_id, review_prefix, status, claim_id, idempotency_key, body_sha256, stored_response, attempt, error, tiles_bytes, report_key, reported_at, created_at, purge_status, purged_at)
  SELECT tenant_id, run_id, delivery_id, pipeline_volume_id, review_prefix, status, claim_id, idempotency_key, body_sha256, stored_response, attempt, error, tiles_bytes, report_key, reported_at, created_at, purge_status, purged_at FROM capture_review_runs_hold;
--> statement-breakpoint
DROP TABLE capture_review_runs_hold;
--> statement-breakpoint
DROP TABLE pipeline_publications_hold;
--> statement-breakpoint
DROP TABLE pipeline_review_items_hold;
--> statement-breakpoint
DROP TABLE pipeline_run_volumes_hold;
--> statement-breakpoint
DROP TABLE pipeline_run_chunks_hold;
--> statement-breakpoint
DROP TABLE pipeline_runs_hold;
--> statement-breakpoint
ALTER TABLE capture_deliveries ADD COLUMN preservation_considered_at INTEGER;
--> statement-breakpoint
ALTER TABLE capture_deliveries ADD COLUMN preservation_considered_reason TEXT;
--> statement-breakpoint
ALTER TABLE capture_deliveries ADD COLUMN preservation_considered_revision INTEGER;
--> statement-breakpoint
CREATE TABLE preservation_intake_runs (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  delivery_id TEXT NOT NULL,
  ocfl_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  copy_only INTEGER NOT NULL DEFAULT 0 CHECK (copy_only IN (0, 1)),
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  qc_revision INTEGER NOT NULL DEFAULT 0 CHECK (qc_revision >= 0),
  spec_sha256 TEXT NOT NULL CHECK (length(spec_sha256) = 64),
  masters_set_sha256 TEXT NOT NULL CHECK (length(masters_set_sha256) = 64),
  expect TEXT NOT NULL CHECK (json_valid(expect) AND json_type(expect) = 'object'),
  status TEXT NOT NULL DEFAULT 'dispatched'
    CHECK (status IN ('dispatched','dispatch_unknown','done','second_copy_failed','second_copy_waiting','failed','needs_review','aborted')),
  claim_id TEXT,
  idempotency_key TEXT,
  body_sha256 TEXT,
  stored_response TEXT,
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  reported_at INTEGER,
  warnings TEXT CHECK (warnings IS NULL OR (json_valid(warnings) AND json_type(warnings) = 'array')),
  cleared_at INTEGER,
  cleared_by TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, run_id),
  CHECK (cleared_at IS NULL OR status = 'needs_review'),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX preservation_intake_runs_volume_idx ON preservation_intake_runs (tenant_id, pipeline_volume_id, created_at);
--> statement-breakpoint
CREATE INDEX preservation_intake_runs_delivery_idx ON preservation_intake_runs (tenant_id, delivery_id, created_at);
--> statement-breakpoint
CREATE INDEX preservation_intake_runs_object_idx ON preservation_intake_runs (federation_id, ocfl_id, version, created_at);
--> statement-breakpoint
CREATE INDEX preservation_intake_runs_status_idx ON preservation_intake_runs (status, created_at);
--> statement-breakpoint
CREATE TABLE preservation_volume_holders (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, pipeline_volume_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES preservation_intake_runs(tenant_id, run_id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE preservation_copy_retry_requests (
  id TEXT PRIMARY KEY NOT NULL,
  federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  object_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  actor TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  FOREIGN KEY (federation_id, tenant_id, object_id) REFERENCES preservation_objects(federation_id, tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, object_id, version) REFERENCES preservation_versions(tenant_id, object_id, number) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX preservation_copy_retry_requests_object_idx ON preservation_copy_retry_requests (object_id, version, requested_at);
