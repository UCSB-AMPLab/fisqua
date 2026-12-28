-- Capture QC reviewers become the doers of capture QC tasks.
--
-- A volume's capture QC reviewer was a row of `capture_qc_reviewers`.
-- Reviews are tasks now (`capture.qc`, one per delivery), and the people
-- a volume's review admits are its task's doer and named reviewer. This
-- migration turns each reviewer row into the review of the volume's
-- current delivery (the one `registered`), given to the same person, so
-- nobody gains or loses a volume:
--
--   1. The program's own user ("Fisqua", `fisqua@system.invalid`), made
--      as the app makes it, in the platform workspace, if it is not there.
--   2. The standing project for capture QC of each workspace that has a
--      reviewer row on a registered delivery and no such project, marked
--      `{"standing": "capture"}`, named «Captura: <workspace>», or
--      "Capture: <workspace>" where the workspace's default language is
--      English, created by the program's user, with no Lead.
--   3. An open review in the backlog on that delivery is given to the
--      reviewer, as an assignment by whoever assigned the row.
--   4. Where the delivery has no open review, one is filed: id
--      `capture-qc-<workspace id>-<delivery id>` (a delivery id is unique
--      only within its workspace), origin the program ("Fisqua (bot)"),
--      given to the reviewer by whoever assigned the row, at the time of
--      the assignment; in progress where the delivery has decisions
--      already, assigned otherwise. It covers the delivery and its
--      pipeline volume, with work access, as a filed review does, and
--      carries the `filed` and `assigned` events (and `started` when in
--      progress).
--
-- A row whose volume has no registered delivery has nothing to review
-- and gives no task. The table stays; nothing reads it, and a later
-- migration drops it.
--
-- Version: v0.12.0

INSERT INTO users (id, tenant_id, email, name, digest_frequency, created_at, updated_at)
SELECT 'f15c0a00-0000-4000-8000-000000000001', id, 'fisqua@system.invalid', 'Fisqua', 'off', 1765584000000, 1765584000000
FROM tenants WHERE kind = 'platform'
  AND NOT EXISTS (SELECT 1 FROM users WHERE id = 'f15c0a00-0000-4000-8000-000000000001')
LIMIT 1;

INSERT INTO projects (id, tenant_id, name, description, settings, created_by, created_at, updated_at)
SELECT substr(lower(hex(randomblob(4))), 1, 8), t.id,
  CASE WHEN t.default_locale = 'en' THEN 'Capture: ' ELSE 'Captura: ' END || t.name,
  NULL, '{"standing":"capture"}', 'f15c0a00-0000-4000-8000-000000000001', 1765584000000, 1765584000000
FROM tenants t
WHERE EXISTS (SELECT 1 FROM capture_qc_reviewers r
    JOIN capture_deliveries d ON d.tenant_id = r.tenant_id AND d.pipeline_volume_id = r.pipeline_volume_id AND d.state = 'registered'
    WHERE r.tenant_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.tenant_id = t.id
    AND CASE WHEN json_valid(p.settings) THEN json_extract(p.settings, '$.standing') END = 'capture');

INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'assigned', r.assigned_by, NULL, r.reviewer_id, 'backlog', 'assigned', NULL, NULL, r.assigned_at
FROM capture_qc_reviewers r
JOIN capture_deliveries d ON d.tenant_id = r.tenant_id AND d.pipeline_volume_id = r.pipeline_volume_id AND d.state = 'registered'
JOIN tasks k ON k.tenant_id = d.tenant_id AND k.kind = 'capture.qc' AND k.subject_type = 'delivery' AND k.subject_id = d.id
  AND k.state = 'backlog';

UPDATE tasks SET
  state = 'assigned',
  assignee_id = (SELECT r.reviewer_id FROM capture_qc_reviewers r JOIN capture_deliveries d ON d.tenant_id = r.tenant_id
    AND d.pipeline_volume_id = r.pipeline_volume_id WHERE d.tenant_id = tasks.tenant_id AND d.id = tasks.subject_id),
  assigned_by = (SELECT r.assigned_by FROM capture_qc_reviewers r JOIN capture_deliveries d ON d.tenant_id = r.tenant_id
    AND d.pipeline_volume_id = r.pipeline_volume_id WHERE d.tenant_id = tasks.tenant_id AND d.id = tasks.subject_id),
  assigned_at = (SELECT r.assigned_at FROM capture_qc_reviewers r JOIN capture_deliveries d ON d.tenant_id = r.tenant_id
    AND d.pipeline_volume_id = r.pipeline_volume_id WHERE d.tenant_id = tasks.tenant_id AND d.id = tasks.subject_id),
  write_id = lower(hex(randomblob(16)))
WHERE kind = 'capture.qc' AND subject_type = 'delivery' AND state = 'backlog'
  AND EXISTS (SELECT 1 FROM capture_qc_reviewers r JOIN capture_deliveries d ON d.tenant_id = r.tenant_id
    AND d.pipeline_volume_id = r.pipeline_volume_id AND d.state = 'registered'
    WHERE d.tenant_id = tasks.tenant_id AND d.id = tasks.subject_id);

INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, volume_description_id, origin_kind, origin_user_id,
  origin_label, origin_ref, assignee_id, assigned_by, assigned_at, reviewer_id, reviewer_pool, review_required, review_outcome,
  steward_required, state, result, write_id, created_at, updated_at, closed_at)
SELECT 'capture-qc-' || d.tenant_id || '-' || d.id, d.tenant_id,
  (SELECT p.id FROM projects p WHERE p.tenant_id = d.tenant_id
    AND CASE WHEN json_valid(p.settings) THEN json_extract(p.settings, '$.standing') END = 'capture'),
  'capture.qc', 'delivery', d.id, v.description_id, 'program', NULL, 'Fisqua (bot)', NULL,
  r.reviewer_id, r.assigned_by, r.assigned_at, NULL, NULL, NULL, NULL, 0,
  CASE WHEN EXISTS (SELECT 1 FROM capture_qc_decisions x WHERE x.tenant_id = d.tenant_id AND x.delivery_id = d.id)
    THEN 'in_progress' ELSE 'assigned' END,
  NULL, lower(hex(randomblob(16))), r.assigned_at, r.assigned_at, NULL
FROM capture_qc_reviewers r
JOIN capture_deliveries d ON d.tenant_id = r.tenant_id AND d.pipeline_volume_id = r.pipeline_volume_id AND d.state = 'registered'
JOIN pipeline_volumes v ON v.tenant_id = d.tenant_id AND v.id = d.pipeline_volume_id
WHERE NOT EXISTS (SELECT 1 FROM tasks k WHERE k.tenant_id = d.tenant_id AND k.kind = 'capture.qc' AND k.subject_type = 'delivery'
  AND k.subject_id = d.id AND k.state IN ('backlog', 'assigned', 'in_progress', 'in_review', 'sent_back'));

INSERT INTO task_records (task_id, record_type, record_id, access)
SELECT k.id, 'capture-delivery', k.subject_id, 'work' FROM tasks k
WHERE k.id GLOB 'capture-qc-*' AND k.kind = 'capture.qc'
  AND NOT EXISTS (SELECT 1 FROM task_records tr WHERE tr.task_id = k.id AND tr.record_type = 'capture-delivery');

INSERT INTO task_records (task_id, record_type, record_id, access)
SELECT k.id, 'pipeline-volume', d.pipeline_volume_id, 'work' FROM tasks k
JOIN capture_deliveries d ON d.tenant_id = k.tenant_id AND d.id = k.subject_id
WHERE k.id GLOB 'capture-qc-*' AND k.kind = 'capture.qc'
  AND NOT EXISTS (SELECT 1 FROM task_records tr WHERE tr.task_id = k.id AND tr.record_type = 'pipeline-volume');

INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'filed', NULL, 'Fisqua (bot)', NULL, NULL, 'backlog', NULL, NULL, k.created_at
FROM tasks k WHERE k.id GLOB 'capture-qc-*' AND k.kind = 'capture.qc'
  AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = k.id);

INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'assigned', k.assigned_by, NULL, k.assignee_id, 'backlog', 'assigned', NULL, NULL, k.created_at
FROM tasks k WHERE k.id GLOB 'capture-qc-*' AND k.kind = 'capture.qc'
  AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = k.id AND e.event = 'assigned');

INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'started', k.assignee_id, NULL, NULL, 'assigned', 'in_progress', NULL, NULL, k.created_at
FROM tasks k WHERE k.id GLOB 'capture-qc-*' AND k.kind = 'capture.qc' AND k.state = 'in_progress'
  AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = k.id AND e.event = 'started');
