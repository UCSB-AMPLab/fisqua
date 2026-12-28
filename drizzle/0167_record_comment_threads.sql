-- Comments on descriptions, entities, places, repositories and tasks.
--
-- This migration rebuilds `comments` so that a comment can be on a
-- record of the catalogue or of the authorities, or on a task, besides
-- the entry, page, page flag and decision it could be on before. Five
-- columns are added:
--
--   * `description_id`, `entity_id`, `place_id` and `repository_id`,
--     ON DELETE CASCADE: the threads of a record are deleted with it.
--     The code refuses to delete a record that has an open thread.
--   * `task_id`, ON DELETE RESTRICT, as tasks are never deleted. No
--     code writes it yet.
--
-- The checks: exactly one of the nine targets is set; `volume_id` is
-- required for a comment on an entry, a page or a flag, and refused for
-- one on a record; `tenant_id` is required for every target except a
-- decision, whose federation-level rows have none.
--
-- The indexes of 0071 are created again. Each of the four record
-- targets and the task has a partial index with `created_at`, so that
-- the many comments with other targets take no room in it, and
-- `comment_open_threads_idx` holds only the first comments of the open
-- threads on records, by workspace.
--
-- SQLite cannot change a table's checks in place, so the table is
-- rebuilt as 0071 did it: `defer_foreign_keys` (`foreign_keys = OFF` has
-- no effect inside D1's transaction), every column named in the copy,
-- the indexes after the rename, and `foreign_key_check` at the end.
-- `defer_foreign_keys` defers the checks and not the ON DELETE actions,
-- so a populated table that cascades from `comments` would be emptied by
-- the DROP. The one table that points at `comments` is `qc_flags`,
-- whose `region_comment_id` is ON DELETE SET NULL: the DROP sets it to
-- NULL where it has a value, and no code reads it. 0168 adds a cascading
-- reference to `comments`, and so has to come after this file.
--
-- The Worker that runs between this migration and the deploy keeps
-- working: it names only columns that are still here, and its rows
-- satisfy the new checks.
--
-- Version: v0.12.0

PRAGMA defer_foreign_keys=ON;
--> statement-breakpoint
CREATE TABLE comments_new (
  id TEXT PRIMARY KEY,
  tenant_id TEXT,
  volume_id TEXT REFERENCES volumes(id) ON DELETE CASCADE,
  entry_id TEXT REFERENCES entries(id) ON DELETE CASCADE,
  page_id TEXT REFERENCES volume_pages(id) ON DELETE CASCADE,
  qc_flag_id TEXT REFERENCES qc_flags(id) ON DELETE CASCADE,
  decision_id TEXT REFERENCES pending_decisions(id) ON DELETE RESTRICT,
  description_id TEXT REFERENCES descriptions(id) ON DELETE CASCADE,
  entity_id TEXT REFERENCES entities(id) ON DELETE CASCADE,
  place_id TEXT REFERENCES places(id) ON DELETE CASCADE,
  repository_id TEXT REFERENCES repositories(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  region_x REAL,
  region_y REAL,
  region_w REAL,
  region_h REAL,
  parent_id TEXT,
  author_id TEXT REFERENCES users(id),
  author_label TEXT,
  author_role TEXT,
  text TEXT NOT NULL,
  quote TEXT,
  quote_ref TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  deleted_by TEXT REFERENCES users(id),
  resolved_at INTEGER,
  resolved_by TEXT REFERENCES users(id),
  edited_at INTEGER,
  CHECK ((entry_id IS NOT NULL) + (page_id IS NOT NULL) + (qc_flag_id IS NOT NULL) + (decision_id IS NOT NULL)
    + (description_id IS NOT NULL) + (entity_id IS NOT NULL) + (place_id IS NOT NULL) + (repository_id IS NOT NULL)
    + (task_id IS NOT NULL) = 1),
  CHECK ((author_id IS NULL) != (author_label IS NULL)),
  CHECK (volume_id IS NOT NULL OR (entry_id IS NULL AND page_id IS NULL AND qc_flag_id IS NULL)),
  CHECK (volume_id IS NULL OR (description_id IS NULL AND entity_id IS NULL AND place_id IS NULL AND repository_id IS NULL)),
  CHECK (decision_id IS NOT NULL OR tenant_id IS NOT NULL)
);
--> statement-breakpoint
INSERT INTO comments_new
  (id, tenant_id, volume_id, entry_id, page_id, qc_flag_id, decision_id,
   region_x, region_y, region_w, region_h,
   parent_id, author_id, author_label, author_role, text, quote, quote_ref, note,
   created_at, updated_at, deleted_at, deleted_by, resolved_at, resolved_by, edited_at)
SELECT
  id, tenant_id, volume_id, entry_id, page_id, qc_flag_id, decision_id,
  region_x, region_y, region_w, region_h,
  parent_id, author_id, author_label, author_role, text, quote, quote_ref, note,
  created_at, updated_at, deleted_at, deleted_by, resolved_at, resolved_by, edited_at
FROM comments;
--> statement-breakpoint
DROP TABLE comments;
--> statement-breakpoint
ALTER TABLE comments_new RENAME TO comments;
--> statement-breakpoint
CREATE INDEX comment_volume_idx ON comments(volume_id);
--> statement-breakpoint
CREATE INDEX comment_entry_idx ON comments(entry_id);
--> statement-breakpoint
CREATE INDEX comment_page_idx ON comments(page_id);
--> statement-breakpoint
CREATE INDEX comment_qc_flag_idx ON comments(qc_flag_id);
--> statement-breakpoint
CREATE INDEX comment_parent_idx ON comments(parent_id);
--> statement-breakpoint
CREATE INDEX comment_decision_idx ON comments(decision_id, created_at);
--> statement-breakpoint
CREATE INDEX comment_description_idx ON comments(description_id, created_at) WHERE description_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX comment_entity_idx ON comments(entity_id, created_at) WHERE entity_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX comment_place_idx ON comments(place_id, created_at) WHERE place_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX comment_repository_idx ON comments(repository_id, created_at) WHERE repository_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX comment_task_idx ON comments(task_id, created_at) WHERE task_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX comment_open_threads_idx ON comments(tenant_id, created_at)
  WHERE parent_id IS NULL AND resolved_at IS NULL AND deleted_at IS NULL
    AND (description_id IS NOT NULL OR entity_id IS NOT NULL OR place_id IS NOT NULL OR repository_id IS NOT NULL);
--> statement-breakpoint
PRAGMA foreign_key_check;
