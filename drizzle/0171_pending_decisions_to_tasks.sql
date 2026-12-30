-- Pending decisions become tasks.
--
-- `pending_decisions` holds two kinds of question: a heading of a subject
-- index a load proposes a record for (`authority-proposal`), and a pair
-- of records that may be one (`duplicate-pair`). Both are tasks now
-- (`authorities.heading` and `authorities.duplicate-pair`). This
-- migration makes one task of every row, with the row's id and date, so
-- an address, a journal row or a match that names the decision names the
-- task. In order:
--
--   1. Every row is checked, and one that has no place as a task refuses
--      the file before anything is written. SQLite has no RAISE outside a
--      trigger, so the refusal is the error of a JSON path that says
--      "decision <id> cannot be placed: <why>". A task with the row's id
--      is that row's from an earlier run only when its workspace, kind,
--      subject and date are the row's, and for a heading its proposed
--      type and cited reference too; any other refuses the file.
--   2. The program's own user is made, if it is not there, and each
--      workspace with a question gets its project for headings, or for
--      authority work, if it has none, by the program's user, with no
--      Lead. A heading is of the workspace its row names, and one with
--      no workspace, which is a ruled one, of the federation's lead. A
--      pair is of the workspace that owns either record, and of the lead
--      when the federation shares both. With a record deleted since, and
--      the other shared, it stays with the workspace its row names; when
--      the row names none, the file is refused unless the federation has
--      one workspace alone.
--   3. A heading: an open one waits in the backlog, filed by the program
--      under the name of its load, with the load's place for it in
--      `origin_ref`. A ruled one is a closed task of whoever ruled it: a
--      rejection is "not needed", its note the reason; a topic keeps its
--      name; a record made or linked is in `heading_tasks`. The
--      description it cites is the one of the workspace with that code.
--   4. A pair: the task the Duplicates list files, on both records. An
--      open pair is in the backlog; one with a record merged away or
--      deleted since is withdrawn, as such a task is, and so is one that
--      a closed task of the federation has kept apart. "merged" is the
--      answer "merge" with its survivor, and "kept_both" the answer
--      "apart", which keeps the pair off the list. The note of a ruling
--      goes in the answer that has a place for one (a pair, a rejection)
--      and otherwise with the event that closes the task, never in both.
--   5. The comments on a decision go to its task, in the task's
--      workspace. Nothing else of a comment changes.
--   6. A notice about a decision not yet sent is settled without sending.
--   7. Triggers on `pending_decisions` and `comments` refuse a new decision, a
--      change to one and a comment on one, so that a request served by an
--      earlier version of the app during the release fails, and is not
--      lost in a table nobody reads.
--
-- Every INSERT leaves out what is there already, so the file can be run
-- again, and on a database with no decision it writes only the triggers.
-- `pending_decisions` stays as it is, unread; a later migration drops it.
--
-- Version: v0.12.0

SELECT json_extract('{}', 'decision ' || u.id || ' cannot be placed: ' || u.why)
FROM (
  SELECT d.id, CASE
      WHEN k.id IS NOT NULL THEN CASE WHEN CASE
          WHEN k.tenant_id <> d.workspace OR k.created_at <> d.created_at OR NOT json_valid(d.payload) THEN 0
          WHEN d.kind = 'authority-proposal' THEN k.kind = 'authorities.heading' AND k.subject_type = 'heading' AND k.subject_id = d.id AND h.heading IS json_extract(d.payload, '$.heading')
            AND h.proposed_type IS json_extract(d.payload, '$.proposedType')
            AND h.cited_ref IS NULLIF(trim(json_extract(d.payload, '$.evidenceRef'), ' ' || char(9, 10, 11, 12, 13, 160)), '')
          WHEN d.kind = 'duplicate-pair' THEN k.kind = 'authorities.duplicate-pair' AND k.subject_type = json_extract(d.payload, '$.recordType') || '-pair'
            AND k.subject_id = min(json_extract(d.payload, '$.pair[0]'), json_extract(d.payload, '$.pair[1]')) || '|' || max(json_extract(d.payload, '$.pair[0]'), json_extract(d.payload, '$.pair[1]'))
          ELSE 0 END THEN NULL ELSE 'another task has its id' END
      WHEN d.kind NOT IN ('authority-proposal', 'duplicate-pair') THEN 'its kind is ' || d.kind
      WHEN d.status NOT IN ('open', 'ruled') THEN 'its status is ' || d.status
      WHEN NOT json_valid(d.payload) THEN 'its payload is not JSON'
      WHEN json_type(d.payload) <> 'object' THEN 'its payload is not JSON of an object'
      WHEN d.status = 'ruled' AND (d.ruled_by IS NULL OR d.ruled_at IS NULL) THEN 'who ruled it, or when, is missing'
      WHEN d.kind = 'authority-proposal' THEN CASE
        WHEN d.status = 'ruled' AND COALESCE(d.ruling, '') NOT IN ('accepted', 'amended', 'rejected') THEN 'its ruling is not one of a heading'
        WHEN EXISTS (SELECT 1 FROM json_each(d.payload) f WHERE f.key NOT IN ('heading', 'proposedType', 'proposedName', 'sortName', 'action',
          'linkTargetType', 'linkTargetId', 'uncertain', 'proposedRole', 'evidenceRef', 'externalCandidates')) THEN 'its payload has a key a task has no place for'
        WHEN EXISTS (SELECT 1 FROM json_each(d.payload) f WHERE f.key IN ('proposedName', 'sortName', 'proposedRole', 'evidenceRef')
          AND f.type NOT IN ('text', 'null')) THEN 'a field of its payload is not text'
        WHEN d.status = 'open' AND d.tenant_id IS NULL AND d.shares THEN 'it is open and has no workspace, and its federation shares its records'
        WHEN json_type(d.payload, '$.heading') IS NOT 'text' OR trim(json_extract(d.payload, '$.heading')) = '' THEN 'it has no heading'
        WHEN COALESCE(json_extract(d.payload, '$.proposedType'), '') NOT IN ('topic', 'corporate', 'person', 'family', 'place') THEN 'its proposed type is not known'
        WHEN COALESCE(json_type(d.payload, '$.uncertain'), 'null') NOT IN ('true', 'false', 'null') THEN 'its uncertain mark is neither true nor false'
        WHEN COALESCE(json_type(d.payload, '$.externalCandidates'), 'null') NOT IN ('array', 'null') THEN 'its candidate matches are not a list'
        WHEN json_type(d.payload, '$.externalCandidates') = 'array' AND EXISTS (SELECT 1 FROM json_each(d.payload, '$.externalCandidates') c WHERE CASE WHEN c.type <> 'object' THEN 1 ELSE
          COALESCE(json_extract(c.value, '$.scheme'), '') NOT IN ('lcnaf', 'lcsh', 'geonames') OR json_type(c.value, '$.id') IS NOT 'text'
          OR json_type(c.value, '$.label') IS NOT 'text' END) THEN 'a candidate match is not of a scheme a heading takes, or is not whole'
        WHEN d.status = 'open' AND COALESCE(json_extract(d.payload, '$.action'), 'mint') <> 'mint' THEN 'it is open and proposes to link a record, which a heading does not hold'
        WHEN d.status = 'ruled' AND d.ruling <> 'rejected' AND d.result_id IS NULL AND (json_extract(d.payload, '$.proposedType') <> 'topic'
          OR COALESCE(json_extract(d.payload, '$.action'), 'mint') <> 'mint') THEN 'it was accepted and names no record'
        WHEN d.status = 'ruled' AND d.ruling <> 'rejected' AND json_extract(d.payload, '$.action') = 'link'
          AND COALESCE(json_extract(d.payload, '$.linkTargetType'), '') NOT IN ('entity', 'place') THEN 'the type of the record it links is not known'
        WHEN d.status = 'ruled' AND d.ruling <> 'rejected' AND d.result_id IS NOT NULL AND json_extract(d.payload, '$.proposedType') = 'topic'
          AND COALESCE(json_extract(d.payload, '$.action'), 'mint') = 'mint' THEN 'it is a topic and names a record'
        END
      WHEN COALESCE(json_extract(d.payload, '$.recordType'), '') NOT IN ('entity', 'place') OR json_type(d.payload, '$.pair') IS NOT 'array' OR json_array_length(d.payload, '$.pair') <> 2
        OR json_type(d.payload, '$.pair[0]') IS NOT 'text' OR json_type(d.payload, '$.pair[1]') IS NOT 'text'
        OR json_extract(d.payload, '$.pair[0]') = json_extract(d.payload, '$.pair[1]') THEN 'its pair is not two records'
      WHEN d.away THEN 'a record of its pair is of another federation'
      WHEN d.found < 2 AND d.owner_a IS NULL AND d.owner_b IS NULL AND d.tenant_id IS NULL
        AND (SELECT count(*) FROM tenants t WHERE t.federation_id = d.federation_id) > 1 THEN 'a record of its pair was deleted, and nothing says which workspace it is of'
      WHEN d.owner_a <> d.owner_b THEN 'its records are of two workspaces'
      WHEN d.status = 'ruled' AND COALESCE(d.ruling, '') NOT IN ('merged', 'kept_both') THEN 'its ruling is not one of a pair'
      WHEN d.ruling = 'merged' AND COALESCE(d.result_id, '') NOT IN (json_extract(d.payload, '$.pair[0]'), json_extract(d.payload, '$.pair[1]')) THEN 'the survivor is not one of the pair'
      WHEN d.status = 'open' AND EXISTS (SELECT 1 FROM tasks o WHERE o.subject_type = json_extract(d.payload, '$.recordType') || '-pair' AND o.subject_id = min(json_extract(d.payload, '$.pair[0]'), json_extract(d.payload, '$.pair[1]')) || '|' || max(json_extract(d.payload, '$.pair[0]'), json_extract(d.payload, '$.pair[1]'))
        AND o.kind = 'authorities.duplicate-pair' AND o.tenant_id IN (SELECT t.id FROM tenants t WHERE t.federation_id = d.federation_id) AND o.state NOT IN ('done', 'withdrawn')) THEN 'its pair has an open task already'
    END AS why
  FROM (
    SELECT w.*, CASE WHEN w.kind = 'duplicate-pair' THEN COALESCE(w.owner_a, w.owner_b, CASE WHEN w.found < 2 THEN w.tenant_id END, w.lead) ELSE COALESCE(w.tenant_id, w.lead) END AS workspace
    FROM (
      SELECT d.*, f.lead_tenant_id AS lead, f.shared_authorities_enabled AS shares,
        COALESCE(ea.tenant_id, pa.tenant_id) AS owner_a, COALESCE(eb.tenant_id, pb.tenant_id) AS owner_b,
        COALESCE(ea.federation_id, pa.federation_id, d.federation_id) <> d.federation_id OR COALESCE(eb.federation_id, pb.federation_id, d.federation_id) <> d.federation_id AS away,
        (COALESCE(ea.id, pa.id) IS NOT NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL) AS found,
        (COALESCE(ea.id, pa.id) IS NOT NULL AND COALESCE(ea.merged_into, pa.merged_into) IS NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL AND COALESCE(eb.merged_into, pb.merged_into) IS NULL) AS live
      FROM pending_decisions d
      LEFT JOIN federations f ON f.id = d.federation_id
      LEFT JOIN entities ea ON d.kind = 'duplicate-pair' AND ea.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN entities eb ON d.kind = 'duplicate-pair' AND eb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[1]') END END
      LEFT JOIN places pa ON d.kind = 'duplicate-pair' AND pa.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN places pb ON d.kind = 'duplicate-pair' AND pb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[1]') END END
    ) w
  ) d
  LEFT JOIN tasks k ON k.id = d.id
  LEFT JOIN heading_tasks h ON h.task_id = d.id
) u
WHERE u.why IS NOT NULL;
--> statement-breakpoint
INSERT INTO users (id, tenant_id, email, name, digest_frequency, created_at, updated_at)
SELECT 'f15c0a00-0000-4000-8000-000000000001', id, 'fisqua@system.invalid', 'Fisqua', 'off', 1765584000000, 1765584000000
FROM tenants WHERE kind = 'platform'
  AND EXISTS (SELECT 1 FROM pending_decisions)
  AND NOT EXISTS (SELECT 1 FROM users WHERE id = 'f15c0a00-0000-4000-8000-000000000001')
LIMIT 1;
--> statement-breakpoint
INSERT INTO projects (id, tenant_id, name, description, settings, created_by, created_at, updated_at)
SELECT substr(lower(hex(randomblob(4))), 1, 8), t.id,
  CASE WHEN t.default_locale = 'en' THEN 'Subject index headings' ELSE 'Encabezados del índice de materias' END,
  NULL, '{"standing":"headings"}', 'f15c0a00-0000-4000-8000-000000000001', 1765584000000, 1765584000000
FROM tenants t
WHERE EXISTS (SELECT 1 FROM pending_decisions d WHERE d.kind = 'authority-proposal' AND t.id = COALESCE(d.tenant_id, (SELECT f.lead_tenant_id FROM federations f WHERE f.id = d.federation_id)))
  AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.tenant_id = t.id
    AND CASE WHEN json_valid(p.settings) THEN json_extract(p.settings, '$.standing') END = 'headings');
--> statement-breakpoint
INSERT INTO projects (id, tenant_id, name, description, settings, created_by, created_at, updated_at)
SELECT substr(lower(hex(randomblob(4))), 1, 8), t.id,
  CASE WHEN t.default_locale = 'en' THEN 'Authorities: ' ELSE 'Autoridades: ' END || t.name,
  NULL, '{"standing":"authorities"}', 'f15c0a00-0000-4000-8000-000000000001', 1765584000000, 1765584000000
FROM tenants t
WHERE t.id IN (SELECT d.workspace FROM (
    SELECT w.*, CASE WHEN w.kind = 'duplicate-pair' THEN COALESCE(w.owner_a, w.owner_b, CASE WHEN w.found < 2 THEN w.tenant_id END, w.lead) ELSE COALESCE(w.tenant_id, w.lead) END AS workspace
    FROM (
      SELECT d.*, f.lead_tenant_id AS lead, f.shared_authorities_enabled AS shares,
        COALESCE(ea.tenant_id, pa.tenant_id) AS owner_a, COALESCE(eb.tenant_id, pb.tenant_id) AS owner_b,
        (COALESCE(ea.id, pa.id) IS NOT NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL) AS found,
        (COALESCE(ea.id, pa.id) IS NOT NULL AND COALESCE(ea.merged_into, pa.merged_into) IS NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL AND COALESCE(eb.merged_into, pb.merged_into) IS NULL) AS live
      FROM pending_decisions d
      LEFT JOIN federations f ON f.id = d.federation_id
      LEFT JOIN entities ea ON d.kind = 'duplicate-pair' AND ea.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN entities eb ON d.kind = 'duplicate-pair' AND eb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[1]') END END
      LEFT JOIN places pa ON d.kind = 'duplicate-pair' AND pa.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN places pb ON d.kind = 'duplicate-pair' AND pb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[1]') END END
    ) w
  ) d WHERE d.kind = 'duplicate-pair')
  AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.tenant_id = t.id
    AND CASE WHEN json_valid(p.settings) THEN json_extract(p.settings, '$.standing') END = 'authorities');
--> statement-breakpoint
INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, volume_description_id, origin_kind, origin_user_id,
  origin_label, origin_ref, assignee_id, assigned_by, assigned_at, reviewer_id, reviewer_pool, review_required, review_outcome,
  steward_required, state, result, write_id, created_at, updated_at, closed_at)
SELECT d.id, COALESCE(d.tenant_id, (SELECT f.lead_tenant_id FROM federations f WHERE f.id = d.federation_id)),
  (SELECT p.id FROM projects p WHERE p.tenant_id = COALESCE(d.tenant_id, (SELECT f.lead_tenant_id FROM federations f WHERE f.id = d.federation_id))
    AND CASE WHEN json_valid(p.settings) THEN json_extract(p.settings, '$.standing') END = 'headings'),
  'authorities.heading', 'heading', d.id, NULL, 'program', d.filed_by_user_id,
  d.source_module, d.source_ref, CASE WHEN d.status = 'ruled' THEN d.ruled_by END, CASE WHEN d.status = 'ruled' THEN d.ruled_by END,
  CASE WHEN d.status = 'ruled' THEN d.ruled_at END, NULL, NULL, CASE WHEN d.status = 'ruled' THEN 0 END, NULL,
  0, CASE WHEN d.status = 'ruled' THEN 'done' ELSE 'backlog' END,
  CASE
    WHEN d.status = 'open' THEN NULL
    WHEN d.ruling = 'rejected' AND trim(COALESCE(d.ruling_note, '')) = '' THEN json_object('answer', 'not_needed')
    WHEN d.ruling = 'rejected' THEN json_object('answer', 'not_needed', 'reason', d.ruling_note)
    WHEN json_extract(d.payload, '$.action') = 'link'
      THEN json_object('answer', 'link', 'recordType', json_extract(d.payload, '$.linkTargetType'), 'recordId', d.result_id)
    WHEN json_extract(d.payload, '$.proposedType') = 'topic'
      THEN json_object('answer', 'topic', 'name', COALESCE(NULLIF(trim(json_extract(d.payload, '$.proposedName')), ''), json_extract(d.payload, '$.heading')))
    ELSE json_object('answer', 'create')
  END,
  lower(hex(randomblob(16))), d.created_at, CASE WHEN d.status = 'ruled' THEN d.ruled_at ELSE d.created_at END,
  CASE WHEN d.status = 'ruled' THEN d.ruled_at END
FROM pending_decisions d
WHERE d.kind = 'authority-proposal' AND NOT EXISTS (SELECT 1 FROM tasks k WHERE k.id = d.id);
--> statement-breakpoint
INSERT INTO heading_tasks (task_id, tenant_id, heading, proposed_type, proposed_name, sort_name, proposed_role, cited_ref,
  cited_description_id, external_candidates, uncertain, record_type, record_id, created_at)
SELECT k.id, k.tenant_id, json_extract(d.payload, '$.heading'), json_extract(d.payload, '$.proposedType'),
  COALESCE(NULLIF(trim(json_extract(d.payload, '$.proposedName')), ''), json_extract(d.payload, '$.heading')),
  json_extract(d.payload, '$.sortName'), json_extract(d.payload, '$.proposedRole'),
  NULLIF(trim(json_extract(d.payload, '$.evidenceRef'), ' ' || char(9, 10, 11, 12, 13, 160)), ''),
  (SELECT x.id FROM descriptions x WHERE x.tenant_id = k.tenant_id
    AND x.reference_code = NULLIF(trim(json_extract(d.payload, '$.evidenceRef'), ' ' || char(9, 10, 11, 12, 13, 160)), '')),
  COALESCE(json_extract(d.payload, '$.externalCandidates'), '[]'), COALESCE(json_extract(d.payload, '$.uncertain'), 0),
  CASE WHEN d.status = 'ruled' AND d.ruling <> 'rejected' AND d.result_id IS NOT NULL THEN CASE
    WHEN json_extract(d.payload, '$.action') = 'link' THEN json_extract(d.payload, '$.linkTargetType')
    WHEN json_extract(d.payload, '$.proposedType') = 'place' THEN 'place' ELSE 'entity' END END,
  CASE WHEN d.status = 'ruled' AND d.ruling <> 'rejected' AND d.result_id IS NOT NULL THEN d.result_id END,
  d.created_at
FROM pending_decisions d
JOIN tasks k ON k.id = d.id AND k.kind = 'authorities.heading'
WHERE d.kind = 'authority-proposal' AND NOT EXISTS (SELECT 1 FROM heading_tasks h WHERE h.task_id = d.id);
--> statement-breakpoint
INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, volume_description_id, origin_kind, origin_user_id,
  origin_label, origin_ref, assignee_id, assigned_by, assigned_at, reviewer_id, reviewer_pool, review_required, review_outcome,
  steward_required, state, result, write_id, created_at, updated_at, closed_at)
SELECT g.id, g.workspace,
  (SELECT p.id FROM projects p WHERE p.tenant_id = g.workspace
    AND CASE WHEN json_valid(p.settings) THEN json_extract(p.settings, '$.standing') END = 'authorities'),
  'authorities.duplicate-pair', g.subject_type, g.subject_id, NULL, CASE WHEN g.filed_by_user_id IS NULL THEN 'program' ELSE 'person' END, g.filed_by_user_id,
  CASE WHEN g.filed_by_user_id IS NULL THEN g.source_module END, g.source_ref, CASE WHEN g.status = 'ruled' THEN g.ruled_by END,
  CASE WHEN g.status = 'ruled' THEN g.ruled_by END, CASE WHEN g.status = 'ruled' THEN g.ruled_at END, NULL, NULL,
  CASE WHEN g.status = 'ruled' THEN 0 END, NULL, 0,
  CASE WHEN g.status = 'ruled' THEN 'done' WHEN g.live < 2 OR apart.subject_id IS NOT NULL THEN 'withdrawn' ELSE 'backlog' END,
  CASE g.ruling
    WHEN 'merged' THEN json_object('answer', 'merge', 'survivorId', g.result_id, 'note', COALESCE(g.ruling_note, ''))
    WHEN 'kept_both' THEN json_object('answer', 'apart', 'note', COALESCE(g.ruling_note, ''))
  END,
  lower(hex(randomblob(16))), g.created_at,
  CASE WHEN g.status = 'ruled' THEN g.ruled_at WHEN g.live < 2 OR apart.subject_id IS NOT NULL THEN unixepoch() * 1000 ELSE g.created_at END,
  CASE WHEN g.status = 'ruled' THEN g.ruled_at WHEN g.live < 2 OR apart.subject_id IS NOT NULL THEN unixepoch() * 1000 END
FROM (
  SELECT d.*, json_extract(d.payload, '$.recordType') || '-pair' AS subject_type,
    min(json_extract(d.payload, '$.pair[0]'), json_extract(d.payload, '$.pair[1]')) || '|' || max(json_extract(d.payload, '$.pair[0]'), json_extract(d.payload, '$.pair[1]')) AS subject_id
  FROM (
    SELECT w.*, CASE WHEN w.kind = 'duplicate-pair' THEN COALESCE(w.owner_a, w.owner_b, CASE WHEN w.found < 2 THEN w.tenant_id END, w.lead) ELSE COALESCE(w.tenant_id, w.lead) END AS workspace
    FROM (
      SELECT d.*, f.lead_tenant_id AS lead, f.shared_authorities_enabled AS shares,
        COALESCE(ea.tenant_id, pa.tenant_id) AS owner_a, COALESCE(eb.tenant_id, pb.tenant_id) AS owner_b,
        (COALESCE(ea.id, pa.id) IS NOT NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL) AS found,
        (COALESCE(ea.id, pa.id) IS NOT NULL AND COALESCE(ea.merged_into, pa.merged_into) IS NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL AND COALESCE(eb.merged_into, pb.merged_into) IS NULL) AS live
      FROM pending_decisions d
      LEFT JOIN federations f ON f.id = d.federation_id
      LEFT JOIN entities ea ON d.kind = 'duplicate-pair' AND ea.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN entities eb ON d.kind = 'duplicate-pair' AND eb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[1]') END END
      LEFT JOIN places pa ON d.kind = 'duplicate-pair' AND pa.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN places pb ON d.kind = 'duplicate-pair' AND pb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[1]') END END
    ) w
  ) d
  WHERE d.kind = 'duplicate-pair' AND NOT EXISTS (SELECT 1 FROM tasks k WHERE k.id = d.id)
) g
LEFT JOIN (
  SELECT DISTINCT t.federation_id, o.subject_type, o.subject_id FROM tasks o JOIN tenants t ON t.id = o.tenant_id
  WHERE o.kind = 'authorities.duplicate-pair' AND o.state = 'done' AND json_extract(o.result, '$.answer') = 'apart'
) apart ON apart.federation_id = g.federation_id AND apart.subject_type = g.subject_type AND apart.subject_id = g.subject_id;
--> statement-breakpoint
INSERT INTO task_records (task_id, record_type, record_id, access)
SELECT h.task_id, 'description', h.cited_description_id, 'read'
FROM heading_tasks h
JOIN pending_decisions d ON d.id = h.task_id
WHERE h.cited_description_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = h.task_id);
--> statement-breakpoint
INSERT INTO task_records (task_id, record_type, record_id, access)
SELECT d.id, json_extract(d.payload, '$.recordType'), m.value, 'work'
FROM pending_decisions d
JOIN tasks k ON k.id = d.id AND k.kind = 'authorities.duplicate-pair'
JOIN json_each(d.payload, '$.pair') m
WHERE d.kind = 'duplicate-pair'
  AND NOT EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = d.id AND r.record_id = m.value);
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'filed', CASE WHEN k.origin_kind = 'person' THEN k.origin_user_id END, k.origin_label, NULL, NULL, 'backlog', NULL, NULL, k.created_at
FROM pending_decisions d
JOIN tasks k ON k.id = d.id
WHERE NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = k.id AND e.event = 'filed');
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'assigned', d.ruled_by, NULL, d.ruled_by, 'backlog', 'assigned', NULL, NULL, d.ruled_at
FROM pending_decisions d
JOIN tasks k ON k.id = d.id
WHERE d.status = 'ruled' AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = k.id AND e.event = 'assigned');
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'submitted', d.ruled_by, NULL, NULL, 'assigned', 'done',
  CASE WHEN k.kind = 'authorities.heading' AND d.ruling <> 'rejected' THEN NULLIF(trim(d.ruling_note), '') END, k.result, d.ruled_at
FROM pending_decisions d
JOIN tasks k ON k.id = d.id
WHERE d.status = 'ruled' AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = k.id AND e.event = 'submitted');
--> statement-breakpoint
INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at)
SELECT lower(hex(randomblob(16))), k.id, 'withdrawn', NULL, 'Fisqua', NULL, 'backlog', 'withdrawn',
  CASE WHEN d.found < 2 THEN 'Record deleted' WHEN d.live < 2 THEN 'Record merged' ELSE 'Ruled keep both elsewhere' END, NULL, k.closed_at
FROM (
    SELECT w.*, CASE WHEN w.kind = 'duplicate-pair' THEN COALESCE(w.owner_a, w.owner_b, CASE WHEN w.found < 2 THEN w.tenant_id END, w.lead) ELSE COALESCE(w.tenant_id, w.lead) END AS workspace
    FROM (
      SELECT d.*, f.lead_tenant_id AS lead, f.shared_authorities_enabled AS shares,
        COALESCE(ea.tenant_id, pa.tenant_id) AS owner_a, COALESCE(eb.tenant_id, pb.tenant_id) AS owner_b,
        (COALESCE(ea.id, pa.id) IS NOT NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL) AS found,
        (COALESCE(ea.id, pa.id) IS NOT NULL AND COALESCE(ea.merged_into, pa.merged_into) IS NULL) + (COALESCE(eb.id, pb.id) IS NOT NULL AND COALESCE(eb.merged_into, pb.merged_into) IS NULL) AS live
      FROM pending_decisions d
      LEFT JOIN federations f ON f.id = d.federation_id
      LEFT JOIN entities ea ON d.kind = 'duplicate-pair' AND ea.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN entities eb ON d.kind = 'duplicate-pair' AND eb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'entity' THEN json_extract(d.payload, '$.pair[1]') END END
      LEFT JOIN places pa ON d.kind = 'duplicate-pair' AND pa.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[0]') END END
      LEFT JOIN places pb ON d.kind = 'duplicate-pair' AND pb.id = CASE WHEN json_valid(d.payload) THEN CASE json_extract(d.payload, '$.recordType') WHEN 'place' THEN json_extract(d.payload, '$.pair[1]') END END
    ) w
) d
JOIN tasks k ON k.id = d.id
WHERE d.kind = 'duplicate-pair' AND d.status = 'open' AND k.state = 'withdrawn' AND NOT EXISTS (SELECT 1 FROM task_events e WHERE e.task_id = k.id AND e.event = 'withdrawn');
--> statement-breakpoint
UPDATE comments SET
  task_id = decision_id,
  tenant_id = (SELECT k.tenant_id FROM tasks k WHERE k.id = comments.decision_id),
  decision_id = NULL
WHERE decision_id IS NOT NULL;
--> statement-breakpoint
UPDATE notification_outbox SET sent_at = unixepoch() * 1000
WHERE decision_id IS NOT NULL AND sent_at IS NULL;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS pending_decisions_closed_insert
BEFORE INSERT ON pending_decisions
BEGIN
  SELECT RAISE(ABORT, 'decisions are tasks: nothing more is written to pending_decisions');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS pending_decisions_closed_update
BEFORE UPDATE ON pending_decisions
BEGIN
  SELECT RAISE(ABORT, 'decisions are tasks: nothing more is written to pending_decisions');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS comments_no_decision
BEFORE INSERT ON comments
WHEN NEW.decision_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'decisions are tasks: nothing more is written to pending_decisions');
END;
