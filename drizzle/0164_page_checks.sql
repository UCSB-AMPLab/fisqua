-- Page checks, samples, requests for a new capture, and clean-up runs.
--
-- A processed volume is checked page by page before it is published.
-- This migration adds what that needs:
--
--   - `pipeline_page_checks`: one check of a volume's pages, tied to the
--     run that made them. `pages` lists the page keys to look at, or is
--     NULL for every page. A volume has at most one open check per run,
--     neither finished nor superseded. `confirmed_by` is NULL when Fisqua
--     finished the check itself because no page had changed.
--   - `pipeline_page_answers`: the answers of a check, one per page.
--   - `pipeline_page_settings`: the pages to be processed with their full
--     image. The setting names the master image by its SHA-256, so it
--     stops applying when a new capture replaces the page.
--   - `pipeline_sample_volumes`: the sample of a version of a collection's
--     settings with a version of the runner.
--   - `pipeline_capture_requests`: a new capture asked for in a check,
--     one row per page, before the volume is published. `position` is
--     the page's number in that check, and `taken_back` is 1 for a
--     request withdrawn before the unit read it.
--   - `capture_preview_cleanups`: the runs that delete the capture
--     previews of published volumes, kept apart from `pipeline_runs`,
--     whose CHECK on `kind` cannot change without rebuilding it.
--   - `capture_review_runs.purge_attempts`: how many clean-up runs have
--     tried to delete the row's previews.
--   - `pipeline_run_volumes.page_digests`: the SHA-256 of each processed
--     page, as the runner reported it; NULL for earlier runners.
--   - `pipeline_volumes.reopened_from` and `reopened_before`: the state a
--     reopened volume came from, and the time of the reopening before
--     this one. A volume already reopened came from `published`, the only
--     state it could be reopened from.
--   - `pipeline_volumes.reopened_pages`: for a volume reopened from
--     `prepared`, the pages it was processed with and their rotations.
--   - an index of a delivery's images by page key.
--
-- The migration is additive: no table is rebuilt, and only the reopened
-- volumes' new column is filled in.
--
-- Version: v0.12.0

CREATE TABLE pipeline_page_checks (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE RESTRICT,
  pages TEXT CHECK (pages IS NULL OR json_valid(pages)),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('accepted','process_again','recapture')),
  confirmed_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  confirmed_at INTEGER,
  finished_at INTEGER,
  superseded_at INTEGER,
  created_at INTEGER NOT NULL,
  CHECK ((outcome IS NULL) = (finished_at IS NULL)),
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK (confirmed_at IS NULL OR finished_at IS NOT NULL),
  CHECK (finished_at IS NULL OR superseded_at IS NULL)
);
CREATE UNIQUE INDEX pipeline_page_checks_open_idx
  ON pipeline_page_checks (run_id, pipeline_volume_id) WHERE finished_at IS NULL AND superseded_at IS NULL;
CREATE INDEX pipeline_page_checks_volume_idx ON pipeline_page_checks (tenant_id, pipeline_volume_id, created_at);

CREATE TABLE pipeline_page_answers (
  check_id TEXT NOT NULL REFERENCES pipeline_page_checks(id) ON DELETE RESTRICT,
  page_key TEXT NOT NULL,
  answer TEXT NOT NULL CHECK (answer IN ('fine','defect','full_image','crop_again','recapture')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('blur','glare','shadow','focus','exposure','dirt','framing','obstruction','other')),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 2000),
  answered_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  answered_at INTEGER NOT NULL,
  PRIMARY KEY (check_id, page_key),
  CHECK ((answer = 'recapture') = (reason IS NOT NULL)),
  CHECK (answer <> 'defect' OR note IS NOT NULL),
  CHECK (reason IS NOT 'other' OR note IS NOT NULL)
);

CREATE TABLE pipeline_page_settings (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  page_key TEXT NOT NULL,
  image_sha256 TEXT NOT NULL CHECK (length(image_sha256) = 64 AND image_sha256 NOT GLOB '*[^0-9a-f]*'),
  setting TEXT NOT NULL CHECK (setting IN ('full_image')),
  check_id TEXT NOT NULL REFERENCES pipeline_page_checks(id) ON DELETE RESTRICT,
  set_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  set_at INTEGER NOT NULL,
  PRIMARY KEY (pipeline_volume_id, page_key)
);

CREATE TABLE pipeline_sample_volumes (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  declaration_id TEXT NOT NULL REFERENCES pipeline_recipe_declarations(id) ON DELETE RESTRICT,
  script_version TEXT NOT NULL,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  added_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  added_at INTEGER NOT NULL,
  removed_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  removed_at INTEGER,
  PRIMARY KEY (declaration_id, script_version, pipeline_volume_id),
  CHECK ((removed_by IS NULL) = (removed_at IS NULL))
);
CREATE INDEX pipeline_sample_volumes_volume_idx ON pipeline_sample_volumes (tenant_id, pipeline_volume_id);

CREATE TABLE pipeline_capture_requests (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  pipeline_volume_id TEXT NOT NULL REFERENCES pipeline_volumes(id) ON DELETE RESTRICT,
  check_id TEXT NOT NULL REFERENCES pipeline_page_checks(id) ON DELETE RESTRICT,
  page_key TEXT NOT NULL,
  position INTEGER CHECK (position IS NULL OR position >= 1),
  captua_record_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('left','right','single')),
  image_sha256 TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('blur','glare','shadow','focus','exposure','dirt','framing','obstruction','other')),
  note TEXT CHECK (note IS NULL OR length(note) BETWEEN 1 AND 2000),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','met','withdrawn')),
  requested_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  requested_at INTEGER NOT NULL,
  closed_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
  closed_at INTEGER,
  taken_back INTEGER NOT NULL DEFAULT 0 CHECK (taken_back = 0 OR (taken_back = 1 AND state = 'withdrawn')),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT,
  UNIQUE (check_id, page_key),
  CHECK (reason <> 'other' OR note IS NOT NULL),
  CHECK ((state = 'open') = (closed_at IS NULL)),
  CHECK (closed_by IS NULL OR closed_at IS NOT NULL)
);
CREATE INDEX pipeline_capture_requests_state_idx ON pipeline_capture_requests (tenant_id, state, requested_at);
CREATE INDEX pipeline_capture_requests_volume_idx ON pipeline_capture_requests (tenant_id, pipeline_volume_id, state);

CREATE TABLE capture_preview_cleanups (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatched','completed','error')),
  callback_token_hash TEXT NOT NULL,
  token_expires_at INTEGER NOT NULL,
  token_revoked_at INTEGER,
  spec_sha256 TEXT NOT NULL,
  volumes TEXT NOT NULL CHECK (json_valid(volumes)),
  error TEXT CHECK (error IS NULL OR json_valid(error)),
  created_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  completed_at INTEGER,
  CHECK (status NOT IN ('completed','error') OR token_revoked_at IS NOT NULL)
);
CREATE INDEX capture_preview_cleanups_open_idx ON capture_preview_cleanups (token_revoked_at, token_expires_at);

ALTER TABLE capture_review_runs ADD COLUMN purge_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE pipeline_run_volumes ADD COLUMN page_digests TEXT CHECK (page_digests IS NULL OR json_valid(page_digests));

ALTER TABLE pipeline_volumes ADD COLUMN reopened_from TEXT CHECK (reopened_from IS NULL OR reopened_from IN ('published','prepared'));
ALTER TABLE pipeline_volumes ADD COLUMN reopened_before INTEGER;
ALTER TABLE pipeline_volumes ADD COLUMN reopened_pages TEXT CHECK (reopened_pages IS NULL OR json_valid(reopened_pages));
UPDATE pipeline_volumes SET reopened_from = 'published' WHERE reopened_at IS NOT NULL;

CREATE INDEX capture_images_page_idx ON capture_images (tenant_id, delivery_id, page_key);
