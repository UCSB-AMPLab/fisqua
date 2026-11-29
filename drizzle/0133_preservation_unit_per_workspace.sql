-- A preservation unit's identity: its federation, workspace and reference code.
--
-- This migration lets two workspaces of one federation each hold a unit
-- of the same reference code (`MS 49`), since reference codes are unique
-- only within a workspace.
--
-- WHAT
-- ----
-- The unique index on `preservation_units` keyed on (federation_id,
-- reference_code) is replaced by one of the same name keyed on
-- (federation_id, tenant_id, reference_code). Every row that satisfied
-- the old index satisfies the new one, so the new index is created over
-- the existing rows without a conflict.
--
-- The migration drops and creates one index. It writes no row.
--
-- Version: v0.10.0

DROP INDEX IF EXISTS preservation_units_reference_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX preservation_units_reference_idx ON preservation_units(federation_id, tenant_id, reference_code);
