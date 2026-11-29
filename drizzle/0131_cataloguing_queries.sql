-- Cataloguing queries on the decisions queue
--
-- This migration adds the columns and the table the decisions queue
-- needs to hold reading, name-form and authority-structure queries, and
-- the journal column a change file uses to cite a ruling. 0135 drops all
-- of it except `changelog.decision_id`, when cataloguing queries leave
-- the queue for the task system.
--
-- WHAT
-- ----
-- A cataloguing query is a row of `pending_decisions` of one of three new
-- kinds (`reading`, `name-form`, `authority-structure`). The kinds live
-- in the app's schema, as the earlier kinds do: SQL has no CHECK on
-- kind, status or ruling. Status gains `answered`, the state of a query
-- whose assignee has answered and whose answer waits for a ruler; a
-- superseded query keeps status `ruled` and is told apart by
-- `superseded_by`.
--
-- On `pending_decisions`:
--
--   - `filed_by_label`: the label of an agency that filed the query,
--     `Fisqua (bot)` for an assistant. A query is filed by a person
--     (`filed_by_user_id`) or by a label, never by both (CHECK). Both
--     may be empty, as for an import's proposals.
--   - `filed_via_user_id`: for a query filed under a label, the person
--     who ran the command, kept for audit. That person is not the filer.
--   - `ruling_payload`: the ruling as a program reads it (JSON), beside
--     `ruling`, which names the outcome, and `ruling_note`.
--   - `superseded_by`: the id of a later query whose ruling corrects
--     this one. No foreign key, so a row can be written before the row
--     it names in the same batch.
--   - `ruling_group_id`: shared by the queries ruled together in one
--     group ruling.
--   - `group_key`: the filer's key for queries that share a likely
--     ruling, copied from the payload at filing so the queue can filter
--     on it.
--   - `answered_by`: the assignee whose answer a ruler confirmed.
--
-- `decision_assignments` keeps the history of who was asked to answer a
-- query: who assigned it, to whom, whether the assignee's answer rules
-- the query, the answer or the reason for declining, and how the
-- assignment ended. `state` is `active`, `answered`, `declined`,
-- `withdrawn` or `closed`; a partial unique index allows one `active`
-- assignment per query.
--
-- `changelog.decision_id` names the ruling a change file cited, beside
-- `run_id`: nullable, indexed, with no foreign key, so a journal row
-- stays readable whatever happens to the decision.
--
-- WHAT IT WRITES
-- --------------
-- No row. Every column is nullable with no default, so existing rows
-- read NULL and the CHECK holds for them. `changelog` is append-only
-- (0063); adding a column or an index updates no row, so its triggers do
-- not fire (0127 is the precedent).
--
-- Version: v0.10.0

ALTER TABLE pending_decisions ADD COLUMN filed_by_label TEXT CHECK (filed_by_label IS NULL OR filed_by_user_id IS NULL);
--> statement-breakpoint
ALTER TABLE pending_decisions ADD COLUMN filed_via_user_id TEXT REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE pending_decisions ADD COLUMN ruling_payload TEXT CHECK (ruling_payload IS NULL OR json_valid(ruling_payload));
--> statement-breakpoint
ALTER TABLE pending_decisions ADD COLUMN superseded_by TEXT;
--> statement-breakpoint
ALTER TABLE pending_decisions ADD COLUMN ruling_group_id TEXT;
--> statement-breakpoint
ALTER TABLE pending_decisions ADD COLUMN group_key TEXT;
--> statement-breakpoint
ALTER TABLE pending_decisions ADD COLUMN answered_by TEXT REFERENCES users(id);
--> statement-breakpoint
CREATE INDEX idx_pending_decisions_group_key
  ON pending_decisions (federation_id, group_key) WHERE group_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX idx_pending_decisions_ruling_group
  ON pending_decisions (ruling_group_id) WHERE ruling_group_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE decision_assignments (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES pending_decisions(id) ON DELETE RESTRICT,
  assigned_to TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  assigned_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  assigned_at INTEGER NOT NULL,
  assignee_may_rule INTEGER NOT NULL DEFAULT 0 CHECK (assignee_may_rule IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'answered', 'declined', 'withdrawn', 'closed')),
  answer_payload TEXT CHECK (answer_payload IS NULL OR json_valid(answer_payload)),
  answer_note TEXT,
  answered_at INTEGER,
  decline_note TEXT,
  ended_at INTEGER,
  CHECK (state <> 'answered' OR answered_at IS NOT NULL),
  CHECK (state <> 'declined' OR decline_note IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX idx_decision_assignments_one_active
  ON decision_assignments (decision_id) WHERE state = 'active';
--> statement-breakpoint
CREATE INDEX idx_decision_assignments_assignee
  ON decision_assignments (assigned_to, state);
--> statement-breakpoint
CREATE INDEX idx_decision_assignments_decision
  ON decision_assignments (decision_id);
--> statement-breakpoint
ALTER TABLE changelog ADD COLUMN decision_id TEXT;
--> statement-breakpoint
CREATE INDEX changelog_decision_idx ON changelog (decision_id);
