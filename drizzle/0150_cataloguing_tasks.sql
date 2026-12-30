-- Volume and entry assignments become segmentation and description tasks.
--
-- Until this migration a volume's cataloguer and reviewer were the
-- columns `volumes.assigned_to` and `volumes.assigned_reviewer`, an
-- entry's describer and reviewer `entries.assigned_describer` and
-- `entries.assigned_description_reviewer`, and review was a status of
-- the volume (`reviewed`, `sent_back`, with the reviewer's note in
-- `volumes.review_comment`) or of the entry (`assigned`, `reviewed`,
-- `sent_back`). From here on who does and reviews the work is a task
-- (`cataloguing.segmentation` on a volume, `cataloguing.description` on
-- an entry), and review is a phase of the task. The migration takes
-- these steps, in order:
--
--   1. A staging table, `migration_0150_tasks`, with one row per task to
--      file and its id:
--        - a volume with a cataloguer: `unstarted`
--          gives a task `assigned`; `in_progress` gives `in_progress`;
--          `segmented` or `reviewed` gives `in_review`; `sent_back`
--          gives `sent_back`, with `review_comment` as the send-back's
--          note, or "Sent back before tasks" when there is none;
--          `approved` gives a `done` task, so the people who did and
--          reviewed finished work keep their credit and stay on the
--          screens that read tasks;
--        - an entry with a describer: `assigned` gives `assigned`;
--          `in_progress` gives `in_progress`; `described` or `reviewed`
--          gives `in_review`; `sent_back` gives `sent_back`, with the
--          note "Sent back before tasks"; `approved` and `promoted`
--          give a `done` task;
--        - the reviewer is the assigned reviewer when it differs from
--          the assignee, else none; a reviewer with no assignee files
--          no task;
--        - `assigned_by` is the person of the subject's latest
--          `assignment_changed` (volume) or
--          `description_assignment_changed` (entry) activity row, else
--          the assignee;
--        - a subject that already has a task of the kind that was not
--          withdrawn is left out.
--   2. The tasks, filed by Fisqua: origin `program`, label
--      `Fisqua (migration)`, the volume's own project, and the volume's
--      description as the task's volume. `review_required` is 1 for a
--      task in review or sent back; a sent-back task's outcome is
--      `sent_back`. A task in review keeps its subject's `updated_at`
--      as its own, so the home page still counts how long it has
--      waited for review. A done task was reviewed with outcome
--      `approved`, and is closed at its subject's `updated_at`.
--   3. Their covered records, as the kinds' contracts give them: a
--      volume with `work` access; an entry with `work` and its volume
--      with `read`.
--   4. Their events, all by `Fisqua (migration)`: `filed` and
--      `assigned`; `reviewer_set` when a reviewer is named; `started`
--      for a task in progress; `submitted` for one in review;
--      `submitted` then `sent_back`, with its note, for one sent back;
--      and, for a done task, `filed`, `assigned`, `submitted` and
--      `approved` only.
--   5. The staging table is dropped.
--   6. The subjects' statuses narrow to the work's own progress: a
--      `reviewed` volume becomes `segmented` and a `sent_back` one
--      `in_progress`; a `reviewed` entry becomes `described`, a
--      `sent_back` one `in_progress`, and an `assigned` one `unassigned`
--      (not started). No volume or entry is left in a removed status.
--
-- Neither status column has a CHECK in this database, so no table is
-- rebuilt. The four assignment columns and `review_comment` stay, with
-- their values, unread; a later migration drops them once this one is
-- on production, so that a rollback of the code still finds them.
--
-- Version: v0.12.0
CREATE TABLE migration_0150_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  volume_description_id TEXT,
  assignee_id TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  reviewer_id TEXT,
  state TEXT NOT NULL,
  note TEXT,
  since INTEGER NOT NULL,
  now INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO migration_0150_tasks
SELECT
  lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
  v.tenant_id,
  v.project_id,
  'cataloguing.segmentation',
  'volume',
  v.id,
  v.id,
  v.description_id,
  v.assigned_to,
  coalesce(
    (SELECT a.user_id FROM activity_log a WHERE a.volume_id = v.id AND a.event = 'assignment_changed' ORDER BY a.created_at DESC LIMIT 1),
    v.assigned_to
  ),
  CASE WHEN v.assigned_reviewer IS NOT v.assigned_to THEN v.assigned_reviewer END,
  CASE v.status
    WHEN 'unstarted' THEN 'assigned'
    WHEN 'in_progress' THEN 'in_progress'
    WHEN 'segmented' THEN 'in_review'
    WHEN 'reviewed' THEN 'in_review'
    WHEN 'sent_back' THEN 'sent_back'
    WHEN 'approved' THEN 'done'
  END,
  CASE WHEN v.status = 'sent_back' THEN coalesce(nullif(trim(v.review_comment), ''), 'Sent back before tasks') END,
  v.updated_at,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM volumes v
WHERE v.assigned_to IS NOT NULL
  AND v.status IN ('unstarted', 'in_progress', 'segmented', 'reviewed', 'sent_back', 'approved')
  AND NOT EXISTS (
    SELECT 1 FROM tasks t
    WHERE t.tenant_id = v.tenant_id AND t.kind = 'cataloguing.segmentation' AND t.subject_type = 'volume' AND t.subject_id = v.id
      AND t.state <> 'withdrawn'
  );
--> statement-breakpoint
INSERT INTO migration_0150_tasks
SELECT
  lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
  e.tenant_id,
  v.project_id,
  'cataloguing.description',
  'entry',
  e.id,
  v.id,
  v.description_id,
  e.assigned_describer,
  coalesce(
    (SELECT a.user_id FROM activity_log a
     WHERE a.volume_id = e.volume_id AND a.event = 'description_assignment_changed' AND json_valid(a.detail) AND json_extract(a.detail, '$.entryId') = e.id
     ORDER BY a.created_at DESC LIMIT 1),
    e.assigned_describer
  ),
  CASE WHEN e.assigned_description_reviewer IS NOT e.assigned_describer THEN e.assigned_description_reviewer END,
  CASE e.description_status
    WHEN 'assigned' THEN 'assigned'
    WHEN 'in_progress' THEN 'in_progress'
    WHEN 'described' THEN 'in_review'
    WHEN 'reviewed' THEN 'in_review'
    WHEN 'sent_back' THEN 'sent_back'
    WHEN 'approved' THEN 'done'
    WHEN 'promoted' THEN 'done'
  END,
  CASE WHEN e.description_status = 'sent_back' THEN 'Sent back before tasks' END,
  e.updated_at,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM entries e
JOIN volumes v ON v.id = e.volume_id
WHERE e.assigned_describer IS NOT NULL
  AND e.description_status IN ('assigned', 'in_progress', 'described', 'reviewed', 'sent_back', 'approved', 'promoted')
  AND NOT EXISTS (
    SELECT 1 FROM tasks t
    WHERE t.tenant_id = e.tenant_id AND t.kind = 'cataloguing.description' AND t.subject_type = 'entry' AND t.subject_id = e.id
      AND t.state <> 'withdrawn'
  );
--> statement-breakpoint
INSERT INTO tasks (
  id, tenant_id, project_id, kind, subject_type, subject_id, volume_description_id,
  origin_kind, origin_user_id, origin_label, origin_ref,
  assignee_id, assigned_by, assigned_at, reviewer_id, reviewer_pool,
  review_required, review_outcome, steward_required, state, result, write_id,
  created_at, updated_at, closed_at
)
SELECT
  m.id, m.tenant_id, m.project_id, m.kind, m.subject_type, m.subject_id, m.volume_description_id,
  'program', NULL, 'Fisqua (migration)', NULL,
  m.assignee_id, m.assigned_by, m.now, m.reviewer_id, NULL,
  CASE WHEN m.state IN ('in_review', 'sent_back', 'done') THEN 1 END,
  CASE WHEN m.state = 'sent_back' THEN 'sent_back' WHEN m.state = 'done' THEN 'approved' END,
  0, m.state, NULL, lower(hex(randomblob(16))),
  m.now, CASE WHEN m.state IN ('in_review', 'done') THEN m.since ELSE m.now END,
  CASE WHEN m.state = 'done' THEN m.since END
FROM migration_0150_tasks m;
--> statement-breakpoint
INSERT INTO task_records (task_id, record_type, record_id, access)
SELECT m.id, m.subject_type, m.subject_id, 'work' FROM migration_0150_tasks m;
--> statement-breakpoint
INSERT INTO task_records (task_id, record_type, record_id, access)
SELECT m.id, 'volume', m.volume_id, 'read' FROM migration_0150_tasks m WHERE m.subject_type = 'entry';
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), m.id, 'filed', NULL, 'Fisqua (migration)', NULL, NULL, 'backlog', NULL, NULL, m.now
FROM migration_0150_tasks m;
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), m.id, 'assigned', NULL, 'Fisqua (migration)', m.assignee_id, 'backlog', 'assigned', NULL, NULL, m.now
FROM migration_0150_tasks m;
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), m.id, 'reviewer_set', NULL, 'Fisqua (migration)', m.reviewer_id, 'assigned', 'assigned', NULL, NULL, m.now
FROM migration_0150_tasks m WHERE m.reviewer_id IS NOT NULL AND m.state <> 'done';
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), m.id, 'started', NULL, 'Fisqua (migration)', NULL, 'assigned', 'in_progress', NULL, NULL, m.now
FROM migration_0150_tasks m WHERE m.state = 'in_progress';
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), m.id, 'submitted', NULL, 'Fisqua (migration)', NULL, 'assigned', 'in_review', NULL, NULL, m.now
FROM migration_0150_tasks m WHERE m.state IN ('in_review', 'sent_back', 'done');
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), m.id, 'sent_back', NULL, 'Fisqua (migration)', NULL, 'in_review', 'sent_back', m.note, NULL, m.now
FROM migration_0150_tasks m WHERE m.state = 'sent_back';
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), m.id, 'approved', NULL, 'Fisqua (migration)', NULL, 'in_review', 'done', NULL, NULL, m.now
FROM migration_0150_tasks m WHERE m.state = 'done';
--> statement-breakpoint
DROP TABLE migration_0150_tasks;
--> statement-breakpoint
UPDATE volumes SET status = 'segmented' WHERE status = 'reviewed';
--> statement-breakpoint
UPDATE volumes SET status = 'in_progress' WHERE status = 'sent_back';
--> statement-breakpoint
UPDATE entries SET description_status = 'described' WHERE description_status = 'reviewed';
--> statement-breakpoint
UPDATE entries SET description_status = 'in_progress' WHERE description_status = 'sent_back';
--> statement-breakpoint
UPDATE entries SET description_status = 'unassigned' WHERE description_status = 'assigned';
