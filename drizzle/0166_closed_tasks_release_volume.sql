-- A closed task lets go of its volume.
--
-- A task names the description that is the volume of its subject in
-- `tasks.volume_description_id`, whose foreign key is ON DELETE RESTRICT.
-- Deleting that description, by hand, by reverting the import that made
-- it or from the command line, first sets the column to NULL on its
-- tasks. `tasks_closed_final` (0140) refused every change of a done or
-- withdrawn task, that one included, so a description that had been the
-- volume of any closed task could not be deleted.
--
-- This migration writes the trigger again with one exception: on a
-- closed task, `volume_description_id` may go from a value to NULL when
-- every other column keeps its value. Any other change of a closed task
-- is refused as before, alone or in the same statement. A column added
-- to `tasks` later has to be added to the list here.
--
-- The subject and the records a task covers (`task_records`) are not
-- touched, so the task still says what it was about. The foreign key
-- stays RESTRICT: a SET NULL would need the table rebuilt.
--
-- The migration replaces one trigger. It changes no row and rebuilds no
-- table.
--
-- Version: v0.12.0
DROP TRIGGER tasks_closed_final;
--> statement-breakpoint
CREATE TRIGGER tasks_closed_final
BEFORE UPDATE ON tasks
WHEN OLD.state IN ('done', 'withdrawn') AND NOT (OLD.volume_description_id IS NOT NULL AND NEW.volume_description_id IS NULL
  AND NEW.id IS OLD.id AND NEW.tenant_id IS OLD.tenant_id AND NEW.project_id IS OLD.project_id AND NEW.kind IS OLD.kind
  AND NEW.subject_type IS OLD.subject_type AND NEW.subject_id IS OLD.subject_id AND NEW.origin_kind IS OLD.origin_kind AND NEW.origin_user_id IS OLD.origin_user_id
  AND NEW.origin_label IS OLD.origin_label AND NEW.origin_ref IS OLD.origin_ref AND NEW.assignee_id IS OLD.assignee_id AND NEW.assigned_by IS OLD.assigned_by
  AND NEW.assigned_at IS OLD.assigned_at AND NEW.reviewer_id IS OLD.reviewer_id AND NEW.reviewer_pool IS OLD.reviewer_pool AND NEW.review_required IS OLD.review_required
  AND NEW.review_outcome IS OLD.review_outcome AND NEW.steward_required IS OLD.steward_required AND NEW.state IS OLD.state AND NEW.result IS OLD.result
  AND NEW.write_id IS OLD.write_id AND NEW.created_at IS OLD.created_at AND NEW.updated_at IS OLD.updated_at AND NEW.closed_at IS OLD.closed_at)
BEGIN
  SELECT RAISE(ABORT, 'a closed task is final');
END;
