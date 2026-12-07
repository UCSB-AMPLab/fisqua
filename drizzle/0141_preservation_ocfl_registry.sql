-- The preservation registry as OCFL objects and versions.
--
-- WHAT
-- ----
-- Preserved material is stored as OCFL objects (Oxford Common File
-- Layout 1.1), one object per catalogue unit, each a series of versions,
-- one per capture round. The registry records the objects, their
-- versions, every copy of an object and the append-only ledger of what
-- happened to them:
--
--   - `preservation_objects`: one row per OCFL object. `ocfl_id` is the
--     object's id, `<collection prefix>/<reference code>`, unique in the
--     federation; under the storage layout it is also the object's path.
--     `reference_code` is the unit's Fisqua reference code, unique within
--     its workspace of the federation. `description_id` links the object
--     to its description, at most one object per description in a
--     workspace, and is cleared if the description is deleted. The key
--     on `description_id` is not composite with the workspace (that
--     would need a unique (tenant_id, id) index on `descriptions`, and a
--     composite key cannot SET NULL a NOT NULL `tenant_id`), so the
--     schema does not check that the description belongs to the
--     object's workspace: the code that sets `description_id` must.
--     `tenant_id` is the workspace. `unit_kind` is free text (box,
--     volume, year, tomo...). `preservation_scope` and
--     `publication_scope` are independent flags. `head_version` is the
--     number of the object's latest version and `inventory_sha256` the
--     SHA-256 of its head inventory. No key ties `head_version` to a
--     row of `preservation_versions` (the two would reference each
--     other), so the code that adds a version keeps `head_version` equal
--     to the object's highest version number; `digest_algorithm` is the
--     inventory's (`sha256`). An object is never deleted: one taken out
--     of preservation is `withdrawn`.
--   - `preservation_versions`: one row per version of an object, keyed
--     by object and `number` (1, 2, ...). `created`, `message`,
--     `user_name` and `user_address` are the inventory's own values for
--     the version, `created` as the inventory writes it (ISO 8601).
--     `file_count` and `byte_count` count the files of the version's
--     state, the object as that version holds it, not the files the
--     version added: a rescan `v2` counts every file the object holds.
--     `delivery_id` names the capture delivery the version came from,
--     when it came from one. `inventory_sha256` is the SHA-256 of that
--     version's inventory. `recorded_at` is when the row was written.
--   - `preservation_copies`: one row per copy of an object at a location
--     (a bucket and key prefix, a Dropbox path, a NAS path or a media
--     label in `locator`), unique on object, location type and locator.
--     `head_version_seen` is the head version the copy last verified;
--     NULL until a check has verified one. A copy is never deleted: one
--     no longer kept is `retired`. `last_check_event_id`,
--     `last_check_result`, `last_check_at` and `last_check_recorded_at`
--     hold the copy's latest full fixity check as the fixity ledger
--     (`app/lib/preservation/ledger.ts`, `latestCheckOf`) chooses it
--     among the copy's events: its id, its result, its `occurred_at` and
--     its `recorded_at`. They are all NULL until a full check is
--     recorded, and all set after. A check that hashed only its head
--     version, of v2 or later, or only the root files, never sets them,
--     and neither does a check older than the one they hold. Every
--     writer that records a `fixity-check` runs the statement of
--     `app/lib/preservation/copy-status-sql.ts` in the same batch, which
--     reads the event it has just inserted and applies the ledger's rule.
--     With them a copy's status can be computed in SQL, so the
--     preservation pages filter, count and page copies by status
--     without reading every event.
--   - `preservation_events`: the append-only ledger. `kind` is what
--     happened: `object-registered` (Fisqua starts tracking an object
--     that already exists, such as a converted legacy object; its
--     existing versions go into `preservation_versions` with no
--     `version-added` for history Fisqua did not make), `version-added`
--     (a version Fisqua's intake writes, the first included, and a
--     correction, which is always a new version), `copy-added`,
--     `copy-missing`, `copy-retired`, `fixity-check` and
--     `object-withdrawn`. `result` is the outcome of a check, `method`
--     how it was checked. `origin` says who recorded it: Fisqua (`run`),
--     records of past checks (`imported`, with the record named in
--     `source`; a past check is a `fixity-check` with this origin), or
--     an operator by hand (`operator`). `version` and `copy_id` name the version and the copy
--     the event concerns, when it concerns one. `occurred_at` is when it
--     happened, `recorded_at` when the row was written.
--
-- Every key within the registry carries the workspace: a version, a copy
-- and an event name their object by (tenant, object), an event also by
-- its federation, an event's version and copy, and a copy's
-- `head_version_seen`, by (tenant, object, number or id), and a version's
-- delivery by (tenant, delivery). A row can therefore name only rows of
-- its own workspace, and an event only a version or copy of its own
-- object. Each such key is ON DELETE RESTRICT; since objects, versions
-- and copies are never deleted, no delete ever reaches an event.
--
-- Timestamps are epoch milliseconds.
--
-- APPEND-ONLY
-- -----------
-- BEFORE UPDATE and BEFORE DELETE triggers on `preservation_events` both
-- RAISE(ABORT), in the bare form `authority_operations` uses, which also
-- keeps clear of the workers-sdk #4326 trigger-parser quirk on remote D1.
-- A third, BEFORE INSERT, aborts an insert whose id is already in the
-- table. Without it INSERT OR REPLACE would replace an event: with
-- recursive triggers off, the row REPLACE removes fires no DELETE
-- trigger. It also stops an upsert before its conflict is reached. Its
-- condition is in the WHEN clause, so the body keeps the bare form. The
-- table is WITHOUT ROWID, so its rows are keyed by `id` alone: an INSERT
-- OR REPLACE cannot name an existing row by rowid under a new id.
--
-- INDEXES
-- -------
-- The registry dump reads each federation's objects by
-- `(federation_id, id)` and its events by `(federation_id, occurred_at,
-- id)` in keyset pages, and an object's versions and copies through
-- their keys, which begin with the object. The fixity ledger reads a
-- copy's checks by `(copy_id, kind, occurred_at)`, so the latest check of
-- a copy is a seek. The preservation pages read a federation's copies
-- through its objects and count or filter them by status:
-- `preservation_copies_status_idx`, on `(object_id, state,
-- last_check_result, last_check_at, location_type, role,
-- head_version_seen)`, is a seek by object and state that covers every
-- copy column the status reads, so a count reads no copy's table row.
-- `(tenant_id, id)` and `(federation_id, tenant_id,
-- id)` on objects, `(tenant_id, object_id, number)` on versions and
-- `(tenant_id, object_id, id)` on copies are the parent keys the
-- composite foreign keys need.
--
-- THE TABLES IT REPLACES
-- ----------------------
-- The four tables of migrations 0130 and 0133 (`preservation_units`,
-- `preservation_bags`, `preservation_copies`, `preservation_events`)
-- held only test rows, on staging, and are dropped with their rows,
-- indexes and triggers. Dropping a table deletes its rows first without
-- firing triggers, but still checks foreign keys, so a bag's link to the
-- bag it supersedes is cleared before the bags are dropped, and each
-- table is dropped after the tables that reference it. The columns 0130
-- added to `federations` (the capability, the destination and the
-- policy) and their indexes are untouched.
--
-- Version: v0.11.0

DROP TABLE preservation_events;
--> statement-breakpoint
DROP TABLE preservation_copies;
--> statement-breakpoint
UPDATE preservation_bags SET supersedes_bag_id = NULL WHERE supersedes_bag_id IS NOT NULL;
--> statement-breakpoint
DROP TABLE preservation_bags;
--> statement-breakpoint
DROP TABLE preservation_units;
--> statement-breakpoint
CREATE TABLE preservation_objects (
  id TEXT PRIMARY KEY NOT NULL,
  federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  ocfl_id TEXT NOT NULL CHECK (instr(ocfl_id, '/') > 1 AND substr(ocfl_id, -1) <> '/'),
  reference_code TEXT NOT NULL,
  description_id TEXT REFERENCES descriptions(id) ON DELETE SET NULL,
  unit_kind TEXT NOT NULL,
  preservation_scope INTEGER NOT NULL DEFAULT 1 CHECK (preservation_scope IN (0, 1)),
  publication_scope INTEGER NOT NULL DEFAULT 0 CHECK (publication_scope IN (0, 1)),
  head_version INTEGER NOT NULL CHECK (head_version >= 1),
  digest_algorithm TEXT NOT NULL DEFAULT 'sha256' CHECK (digest_algorithm IN ('sha256')),
  inventory_sha256 TEXT NOT NULL CHECK (length(inventory_sha256) = 64 AND inventory_sha256 NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'withdrawn')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_objects_ocfl_id_idx ON preservation_objects(federation_id, ocfl_id);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_objects_reference_idx ON preservation_objects(federation_id, tenant_id, reference_code);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_objects_description_idx ON preservation_objects(description_id, tenant_id) WHERE description_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_objects_tenant_key_idx ON preservation_objects(tenant_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_objects_federation_key_idx ON preservation_objects(federation_id, tenant_id, id);
--> statement-breakpoint
CREATE INDEX preservation_objects_federation_id_idx ON preservation_objects(federation_id, id);
--> statement-breakpoint
CREATE TABLE preservation_versions (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  object_id TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number >= 1),
  created TEXT NOT NULL,
  message TEXT NOT NULL,
  user_name TEXT,
  user_address TEXT,
  file_count INTEGER NOT NULL CHECK (file_count >= 0),
  byte_count INTEGER NOT NULL CHECK (byte_count >= 0),
  delivery_id TEXT,
  inventory_sha256 TEXT NOT NULL CHECK (length(inventory_sha256) = 64 AND inventory_sha256 NOT GLOB '*[^0-9a-f]*'),
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (object_id, number),
  FOREIGN KEY (tenant_id, object_id) REFERENCES preservation_objects(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_versions_tenant_key_idx ON preservation_versions(tenant_id, object_id, number);
--> statement-breakpoint
CREATE INDEX preservation_versions_delivery_idx ON preservation_versions(tenant_id, delivery_id) WHERE delivery_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE preservation_copies (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  object_id TEXT NOT NULL,
  location_type TEXT NOT NULL CHECK (location_type IN ('b2', 'dropbox', 'nas', 'glacier', 'ucsb-storage', 'physical-media', 'other')),
  locator TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('canonical', 'offsite', 'local', 'offline')),
  object_lock TEXT NOT NULL DEFAULT 'none' CHECK (object_lock IN ('none', 'compliance')),
  retain_until INTEGER,
  state TEXT NOT NULL DEFAULT 'present' CHECK (state IN ('present', 'missing', 'retired')),
  head_version_seen INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_check_event_id TEXT,
  last_check_result TEXT CHECK (last_check_result IS NULL OR last_check_result IN ('pass', 'fail', 'partial')),
  last_check_at INTEGER,
  last_check_recorded_at INTEGER,
  CHECK ((last_check_event_id IS NULL) = (last_check_result IS NULL) AND (last_check_event_id IS NULL) = (last_check_at IS NULL)
    AND (last_check_event_id IS NULL) = (last_check_recorded_at IS NULL)),
  FOREIGN KEY (tenant_id, object_id) REFERENCES preservation_objects(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, object_id, head_version_seen) REFERENCES preservation_versions(tenant_id, object_id, number) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_copies_location_idx ON preservation_copies(object_id, location_type, locator);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_copies_tenant_key_idx ON preservation_copies(tenant_id, object_id, id);
--> statement-breakpoint
CREATE INDEX preservation_copies_status_idx ON preservation_copies(object_id, state, last_check_result, last_check_at, location_type, role, head_version_seen);
--> statement-breakpoint
CREATE TABLE preservation_events (
  id TEXT PRIMARY KEY NOT NULL,
  federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  object_id TEXT NOT NULL,
  version INTEGER,
  copy_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('object-registered', 'version-added', 'copy-added', 'copy-missing', 'copy-retired', 'fixity-check', 'object-withdrawn')),
  result TEXT CHECK (result IS NULL OR result IN ('pass', 'fail', 'partial')),
  method TEXT CHECK (method IS NULL OR method IN ('ocfl-validate', 'bagit-full', 'manifest-compare', 'payload-oxum', 'rclone-check', 'md5-crosscheck')),
  origin TEXT NOT NULL CHECK (origin IN ('run', 'imported', 'operator')),
  source TEXT,
  detail TEXT CHECK (detail IS NULL OR json_valid(detail)),
  actor TEXT,
  occurred_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  CHECK (origin <> 'imported' OR source IS NOT NULL),
  FOREIGN KEY (federation_id, tenant_id, object_id) REFERENCES preservation_objects(federation_id, tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, object_id, version) REFERENCES preservation_versions(tenant_id, object_id, number) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, object_id, copy_id) REFERENCES preservation_copies(tenant_id, object_id, id) ON DELETE RESTRICT
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX preservation_events_object_idx ON preservation_events(object_id, occurred_at);
--> statement-breakpoint
CREATE INDEX preservation_events_copy_idx ON preservation_events(copy_id, kind, occurred_at);
--> statement-breakpoint
CREATE INDEX preservation_events_federation_order_idx ON preservation_events(federation_id, occurred_at, id);
--> statement-breakpoint
CREATE TRIGGER preservation_events_no_update
BEFORE UPDATE ON preservation_events
BEGIN
  SELECT RAISE(ABORT, 'preservation_events is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER preservation_events_no_delete
BEFORE DELETE ON preservation_events
BEGIN
  SELECT RAISE(ABORT, 'preservation_events is immutable');
END;
--> statement-breakpoint
CREATE TRIGGER preservation_events_no_replace
BEFORE INSERT ON preservation_events
WHEN EXISTS (SELECT 1 FROM preservation_events WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'preservation_events is append-only');
END;
