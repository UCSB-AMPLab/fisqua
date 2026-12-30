-- Capture QC drafts, and one standing project per mark per workspace.
--
-- Capture QC becomes a task, one per delivery, and a review sends its
-- decisions to the scanner once, at the end. Until then the decisions
-- a reviewer makes are drafts, kept apart from the set the unit reads
-- (`capture_qc_sets` and `capture_qc_decisions`), so nothing reaches
-- the unit during a review. This migration adds the table for them:
--
--   - `capture_qc_drafts`: one row per opening decided in the review of
--     a delivery (`tenant_id`, `delivery_id`, `captua_record_id`, the
--     primary key): the decision (approved, rejected for retake,
--     excluded, or a missing page), the reason of a rejection (one of
--     the nine the exchange contract names), the side of a two-image
--     opening it concerns, a note, the problem the reviewer saw (one
--     code of the shared QC vocabulary), who decided, by id and by the
--     name the unit will be told, when, and the opening's rotations as
--     a JSON array (`json_valid`). A rejection carries a reason and
--     nothing else does; `other` needs a note; a note is 1 to 2,000
--     characters; a side is `left`, `right` or `both` on a rejection
--     and `left` or `right` on a missing page, and nothing on the other
--     decisions. The delivery is a foreign key, so a draft names a
--     delivery of its workspace.
--
-- The standing-project index of migration 0152 kept one project marked
-- `{"standing": "authorities"}` per workspace. Capture QC tasks go to a
-- second standing project, marked `{"standing": "capture"}`, so the
-- index is replaced by one on the workspace and the mark: at most one
-- standing project of each supported mark (`authorities`, `capture`)
-- per workspace. It reads the mark only from settings that are valid
-- JSON, and covers only the two supported marks, so a project whose
-- settings hold anything else, or another mark, is written as before.
--
-- The migration is additive but for the index, which is dropped and
-- made again: no existing row is changed, and the rows the old index
-- allowed, at most one authorities project per workspace, satisfy the
-- new one.
--
-- Version: v0.12.0

CREATE TABLE capture_qc_drafts (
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
  rotations TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(rotations)),
  PRIMARY KEY (tenant_id, delivery_id, captua_record_id),
  FOREIGN KEY (tenant_id, delivery_id) REFERENCES capture_deliveries(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((decision = 'rejected') = (reason IS NOT NULL)),
  CHECK (reason IS NOT 'other' OR note IS NOT NULL),
  CHECK (side IS NULL OR decision = 'rejected' OR (decision = 'missing_page' AND side IN ('left','right'))),
  CHECK (decision <> 'missing_page' OR side IS NOT NULL)
);
--> statement-breakpoint
DROP INDEX projects_standing_idx;
--> statement-breakpoint
CREATE UNIQUE INDEX projects_standing_idx ON projects(tenant_id, (CASE WHEN json_valid(settings) THEN json_extract(settings, '$.standing') END))
  WHERE CASE WHEN json_valid(settings) THEN json_extract(settings, '$.standing') END IN ('authorities', 'capture');
