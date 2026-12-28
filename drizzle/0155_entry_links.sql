-- People and places linked to entries, and proposals that cite an entry.
--
-- An entry is the working copy of a document that a cataloguer describes
-- in a project before Fisqua creates its catalogue description. Until
-- now only descriptions could be linked to people and places
-- (`description_entities`, `description_places`), and a record proposal
-- could cite only a description. This migration adds:
--
--   - `entry_entities`: a person, family or corporate body linked to an
--     entry, with the columns of `description_entities` except its
--     relation sides (`related_to`, `relation_certainty`): the workspace
--     (`tenant_id`), the entry (deleted with it), the record (which
--     cannot be deleted while linked), the role, its note and its text
--     as written, the order, the styling and the name as written, the
--     link's attributes (a JSON object), how certain the attribution
--     is, the proposal task whose approval wrote the link
--     (`proposal_task_id`; NULL for a link a person wrote), and when it
--     was written. One link per entry, record and role.
--   - `entry_places`: a place linked to an entry, with the columns of
--     `description_places` and the same workspace and proposal task
--     columns. One link per entry, place and role.
--   - Indexes on each table's record, for a record's link counts and
--     merges; the unique index on (entry, record, role) serves the reads
--     by entry.
--   - `proposal_tasks.cited_entry_id`: the entry a proposal cites, for a
--     proposal filed from the project description editor. A deleted
--     entry sets it to NULL; the payload keeps the citation's title and
--     reference code. An index on (proposer's workspace, cited entry)
--     serves the editor's read of the proposals waiting on an entry.
--   - A trigger that refuses a new proposal unless exactly one of
--     `cited_description_id` and `cited_entry_id` is set, and the
--     identity trigger of migration 0153 replaced so that it keeps the
--     cited entry as filed too (it may only go to NULL).
--
-- The migration is additive, except for the trigger it replaces: CREATE
-- TABLE, CREATE INDEX, ADD COLUMN, and DROP and CREATE TRIGGER. It
-- updates no existing row.
--
-- Version: v0.12.0

CREATE TABLE entry_entities (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE RESTRICT,
  role TEXT NOT NULL,
  role_note TEXT,
  role_raw TEXT,
  sequence INTEGER NOT NULL DEFAULT 0,
  honorific TEXT,
  name_as_recorded TEXT,
  attributes TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(attributes) AND json_type(attributes) = 'object'),
  attribution_certainty TEXT CHECK (attribution_certainty IS NULL OR attribution_certainty IN ('probable','possible')),
  proposal_task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX entry_entities_unique_idx ON entry_entities(entry_id, entity_id, role);
--> statement-breakpoint
CREATE INDEX entry_entities_entity_idx ON entry_entities(entity_id);
--> statement-breakpoint
CREATE TABLE entry_places (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  place_id TEXT NOT NULL REFERENCES places(id) ON DELETE RESTRICT,
  role TEXT NOT NULL,
  role_note TEXT,
  role_raw TEXT,
  attribution_certainty TEXT CHECK (attribution_certainty IS NULL OR attribution_certainty IN ('probable','possible')),
  proposal_task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX entry_places_unique_idx ON entry_places(entry_id, place_id, role);
--> statement-breakpoint
CREATE INDEX entry_places_place_idx ON entry_places(place_id);
--> statement-breakpoint
ALTER TABLE proposal_tasks ADD COLUMN cited_entry_id TEXT REFERENCES entries(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX proposal_tasks_cited_entry_idx ON proposal_tasks(proposer_tenant_id, cited_entry_id);
--> statement-breakpoint
DROP TRIGGER proposal_tasks_identity_fixed;
--> statement-breakpoint
CREATE TRIGGER proposal_tasks_identity_fixed
BEFORE UPDATE ON proposal_tasks
WHEN NEW.task_id IS NOT OLD.task_id
  OR NEW.tenant_id IS NOT OLD.tenant_id
  OR NEW.proposer_tenant_id IS NOT OLD.proposer_tenant_id
  OR NEW.kind IS NOT OLD.kind
  OR NEW.record_type IS NOT OLD.record_type
  OR (NEW.cited_description_id IS NOT OLD.cited_description_id AND NEW.cited_description_id IS NOT NULL)
  OR (NEW.cited_entry_id IS NOT OLD.cited_entry_id AND NEW.cited_entry_id IS NOT NULL)
  OR (OLD.record_id IS NOT NULL AND NEW.record_id IS NOT OLD.record_id)
BEGIN
  SELECT RAISE(ABORT, 'a proposal keeps its task, workspaces, kind, record and citation');
END;
--> statement-breakpoint
CREATE TRIGGER proposal_tasks_one_citation
BEFORE INSERT ON proposal_tasks
WHEN (NEW.cited_description_id IS NULL) = (NEW.cited_entry_id IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'a proposal cites one description or one entry');
END;
