-- The preservation registry
--
-- This migration adds the preservation registry (units, bags, copies
-- and the append-only event ledger) and, on `federations`, the
-- preservation capability, destination and policy. Preservation is
-- federation-scoped: a federation records what it preserves, where
-- every copy is, and what was checked when.
--
-- WHAT
-- ----
--   - `preservation_units`: one row per unit a collection's bags are
--     built around (a box, a volume, a year, an issue range, a tomo...).
--     `unit_kind` is free text because the kinds differ by collection.
--     `reference_code` is the unit's Fisqua reference code, unique in the
--     federation. `description_id` links the unit to its description when
--     it is catalogued and is cleared if that description is deleted.
--     `tenant_id` attributes the unit to a workspace. `preservation_scope`
--     and `publication_scope` are independent flags.
--   - `preservation_bags`: one row per BagIt bag. `bag_identifier` is
--     unique in the federation. `unit_id` is empty for a collection-level
--     bag. A unit may hold more than one current captures bag: an earlier
--     capture generation (`generation`) is kept beside the main captures
--     bag without superseding it. `supersedes_bag_id` names the bag a
--     corrected bag replaces; the replaced bag stays, `superseded`.
--   - `preservation_copies`: one row per copy of a bag at a location,
--     unique on bag, location type and locator.
--   - `preservation_events`: the append-only ledger of what happened to
--     bags and copies, fixity checks among them. `origin` says whether
--     Fisqua ran the event (`run`) or it was imported from records
--     (`imported`, with the record named in `source`). `occurred_at` is
--     when it happened, `recorded_at` when the row was written.
--
-- On `federations`: `preservation_enabled` (off by default, set by the
-- operator); the destination, as names and addresses only, never keys:
-- the canonical bucket and its endpoint, the second-copy location type
-- and root folder, and the prefix of the runner secrets that hold the
-- keys for both; and `preservation_policy`, a JSON object read by
-- `app/lib/preservation/policy.ts`, which supplies the defaults when it
-- is NULL.
--
-- Timestamps are epoch milliseconds; `bagging_date` is the date as
-- `bag-info.txt` gives it.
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
-- `bag_id` and `copy_id` carry no foreign key, so an event outlives the
-- bag or copy it names. `federation_id` is a real foreign key with ON
-- DELETE RESTRICT, so no cascade ever touches an event row.
--
-- The migration only adds: ALTER TABLE ... ADD COLUMN on `federations`,
-- and CREATE TABLE, CREATE INDEX and CREATE TRIGGER. It writes no row.
--
-- Version: v0.10.0

ALTER TABLE federations ADD COLUMN preservation_enabled INTEGER NOT NULL DEFAULT 0 CHECK (preservation_enabled IN (0, 1));
--> statement-breakpoint
ALTER TABLE federations ADD COLUMN preservation_bucket TEXT;
--> statement-breakpoint
ALTER TABLE federations ADD COLUMN preservation_endpoint TEXT;
--> statement-breakpoint
ALTER TABLE federations ADD COLUMN preservation_second_copy_type TEXT CHECK (preservation_second_copy_type IS NULL OR preservation_second_copy_type IN ('dropbox', 'b2', 'nas', 'other'));
--> statement-breakpoint
ALTER TABLE federations ADD COLUMN preservation_second_copy_root TEXT;
--> statement-breakpoint
ALTER TABLE federations ADD COLUMN preservation_secret_prefix TEXT;
--> statement-breakpoint
ALTER TABLE federations ADD COLUMN preservation_policy TEXT CHECK (preservation_policy IS NULL OR (json_valid(preservation_policy) AND json_type(preservation_policy) = 'object'));
--> statement-breakpoint
CREATE UNIQUE INDEX federations_preservation_bucket_idx ON federations(preservation_bucket) WHERE preservation_bucket IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX federations_preservation_secret_prefix_idx ON federations(preservation_secret_prefix) WHERE preservation_secret_prefix IS NOT NULL;
--> statement-breakpoint
CREATE TABLE preservation_units (
  id TEXT PRIMARY KEY NOT NULL,
  federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE RESTRICT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  reference_code TEXT NOT NULL,
  unit_kind TEXT NOT NULL,
  description_id TEXT REFERENCES descriptions(id) ON DELETE SET NULL,
  title TEXT,
  dates TEXT,
  preservation_scope INTEGER NOT NULL DEFAULT 1 CHECK (preservation_scope IN (0, 1)),
  publication_scope INTEGER NOT NULL DEFAULT 0 CHECK (publication_scope IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_units_reference_idx ON preservation_units(federation_id, reference_code);
--> statement-breakpoint
CREATE INDEX preservation_units_tenant_idx ON preservation_units(tenant_id);
--> statement-breakpoint
CREATE INDEX preservation_units_description_idx ON preservation_units(description_id);
--> statement-breakpoint
CREATE TABLE preservation_bags (
  id TEXT PRIMARY KEY NOT NULL,
  federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE RESTRICT,
  unit_id TEXT REFERENCES preservation_units(id) ON DELETE RESTRICT,
  bag_identifier TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('captures', 'publications', 'document', 'issues', 'ocr')),
  payload_layout TEXT NOT NULL CHECK (payload_layout IN ('captures', 'captures-by-pass', 'base-corrections')),
  generation TEXT,
  payload_oxum TEXT,
  manifest_sha256 TEXT,
  tagmanifest_sha256 TEXT,
  bag_info TEXT CHECK (bag_info IS NULL OR (json_valid(bag_info) AND json_type(bag_info) = 'object')),
  bagging_date TEXT,
  supersedes_bag_id TEXT REFERENCES preservation_bags(id) ON DELETE RESTRICT,
  state TEXT NOT NULL DEFAULT 'current' CHECK (state IN ('current', 'superseded')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_bags_identifier_idx ON preservation_bags(federation_id, bag_identifier);
--> statement-breakpoint
CREATE INDEX preservation_bags_unit_idx ON preservation_bags(unit_id);
--> statement-breakpoint
CREATE INDEX preservation_bags_supersedes_idx ON preservation_bags(supersedes_bag_id);
--> statement-breakpoint
CREATE TABLE preservation_copies (
  id TEXT PRIMARY KEY NOT NULL,
  bag_id TEXT NOT NULL REFERENCES preservation_bags(id) ON DELETE RESTRICT,
  location_type TEXT NOT NULL CHECK (location_type IN ('b2', 'dropbox', 'nas', 'glacier', 'ucsb-storage', 'physical-media', 'other')),
  locator TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('canonical', 'offsite', 'local', 'offline')),
  object_lock TEXT NOT NULL DEFAULT 'none' CHECK (object_lock IN ('none', 'compliance')),
  retain_until INTEGER,
  state TEXT NOT NULL DEFAULT 'present' CHECK (state IN ('present', 'missing', 'decommissioned')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_copies_location_idx ON preservation_copies(bag_id, location_type, locator);
--> statement-breakpoint
CREATE TABLE preservation_events (
  id TEXT PRIMARY KEY NOT NULL,
  federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE RESTRICT,
  bag_id TEXT NOT NULL,
  copy_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('registered', 'bag-created', 'copy-added', 'fixity-check', 'transfer', 'superseded', 'decommissioned')),
  result TEXT CHECK (result IS NULL OR result IN ('pass', 'fail', 'partial')),
  method TEXT CHECK (method IS NULL OR method IN ('bagit-full', 'manifest-compare', 'payload-oxum', 'rclone-check', 'md5-crosscheck')),
  origin TEXT NOT NULL CHECK (origin IN ('run', 'imported')),
  source TEXT,
  detail TEXT CHECK (detail IS NULL OR json_valid(detail)),
  actor TEXT,
  occurred_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX preservation_events_bag_idx ON preservation_events(bag_id, occurred_at);
--> statement-breakpoint
CREATE INDEX preservation_events_copy_idx ON preservation_events(copy_id, occurred_at);
--> statement-breakpoint
CREATE INDEX preservation_events_federation_idx ON preservation_events(federation_id);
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
