-- Anchor each cataloguing volume to its description, and let projects share volumes.
--
-- This migration gives `volumes` an anchor, `description_id`, and adds
-- `project_volumes`, which records which projects hold which volume, so
-- that one volume description, with its pages stored once, can be in
-- several projects. A volume in cataloguing is a volume description: its
-- identity is the description record it catalogues, as it already is for
-- a pipeline volume (`pipeline_volumes.description_id`) and a
-- preservation unit (`preservation_units.description_id`).
--
-- `description_id` is ON DELETE RESTRICT, as on `pipeline_volumes`: a
-- description that is a volume in cataloguing is not deleted from under
-- it. It is unique within a workspace when set
-- (`volumes_description_idx`), so a description has at most one volume.
--
-- The backfill anchors a volume to the description of its workspace
-- whose reference code equals the volume's. Reference codes are unique
-- within a workspace (`desc_ref_code_idx`), so the match is exact or
-- absent. Where two volumes of a workspace share a code, only the
-- earliest by `created_at`, then `id`, is anchored, so that the unique
-- index can be built; the others, and every volume whose code matches
-- no description, stay NULL. `updated_at` does not move: anchoring is
-- not an edit of the volume.
--
-- Each volume then gets one `project_volumes` row for its current
-- project, at the volume's `created_at`, with `added_by` NULL: no
-- column records who added a volume. No page, entry or other column is
-- touched, and the backfill fires no trigger.
--
-- `volumes_hold_on_insert` covers the window between this migration and
-- the deploy of the code that writes the join row: a worker still on the
-- earlier code adds a volume as a bare `volumes` row with its project, no
-- anchor and no join row. The trigger, for an insert with no
-- `description_id` only, holds the volume in that project and anchors it
-- by the backfill's rule (the one description of the workspace with its
-- code, when no other volume holds that description and no import
-- revert that has not completed holds the run that created it). The current code
-- always inserts an anchored volume and writes its own join row, so the
-- trigger leaves those inserts alone. It writes no journal row. A later
-- release can drop it once no worker older than this one can run.
--
-- `volumes.project_id` stays, NOT NULL, as the volume's first holding
-- project, so that this migration is additive. It is repointed when its
-- project lets the volume go, and a later release drops it once nothing
-- reads it.
--
-- Version: v0.10.0
ALTER TABLE volumes ADD COLUMN description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT;
--> statement-breakpoint
UPDATE volumes SET description_id = (
  SELECT d.id FROM descriptions d
  WHERE d.tenant_id = volumes.tenant_id AND d.reference_code = volumes.reference_code
)
WHERE volumes.id = (
  SELECT v2.id FROM volumes v2
  WHERE v2.tenant_id = volumes.tenant_id AND v2.reference_code = volumes.reference_code
  ORDER BY v2.created_at, v2.id
  LIMIT 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX volumes_description_idx ON volumes(tenant_id, description_id) WHERE description_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE project_volumes (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
  added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  added_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX project_volumes_project_volume_idx ON project_volumes(project_id, volume_id);
--> statement-breakpoint
CREATE INDEX project_volumes_volume_idx ON project_volumes(volume_id);
--> statement-breakpoint
CREATE INDEX project_volumes_tenant_project_idx ON project_volumes(tenant_id, project_id);
--> statement-breakpoint
INSERT INTO project_volumes (id, tenant_id, project_id, volume_id, added_by, added_at)
SELECT
  lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
  tenant_id, project_id, id, NULL, created_at
FROM volumes;
--> statement-breakpoint
CREATE TRIGGER volumes_hold_on_insert AFTER INSERT ON volumes WHEN NEW.description_id IS NULL
BEGIN
  INSERT INTO project_volumes (id, tenant_id, project_id, volume_id, added_by, added_at)
  VALUES (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))), NEW.tenant_id, NEW.project_id, NEW.id, NULL, NEW.created_at)
  ON CONFLICT (project_id, volume_id) DO NOTHING;
  UPDATE volumes SET description_id = (
    SELECT d.id FROM descriptions d WHERE d.tenant_id = NEW.tenant_id AND d.reference_code = NEW.reference_code
  )
  WHERE id = NEW.id
    AND (SELECT count(*) FROM descriptions d WHERE d.tenant_id = NEW.tenant_id AND d.reference_code = NEW.reference_code) = 1
    AND NOT EXISTS (
      SELECT 1 FROM volumes v JOIN descriptions d ON d.id = v.description_id
      WHERE v.tenant_id = NEW.tenant_id AND d.tenant_id = NEW.tenant_id AND d.reference_code = NEW.reference_code
    )
    AND NOT EXISTS (
      SELECT 1 FROM descriptions d
      JOIN changelog c ON c.record_id = d.id AND c.record_type = 'description' AND c.kind = 'create'
      JOIN stewardship_runs t ON t.id = c.run_id
      JOIN stewardship_runs r ON r.id = t.reverted_by_run_id
      WHERE d.tenant_id = NEW.tenant_id AND d.reference_code = NEW.reference_code AND r.status != 'complete'
    );
END;
