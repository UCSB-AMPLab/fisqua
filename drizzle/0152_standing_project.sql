-- A workspace's standing project for authority work.
--
-- Possible duplicates and splits of authority records are tasks, and
-- each workspace files them into one standing project, "Authorities:
-- <workspace>", made the first time someone makes such a task there. The
-- project is an ordinary `projects` row marked in its settings JSON as
-- `{"standing": "authorities"}`. This migration adds a partial unique
-- index on the workspace for rows so marked, so a workspace has at most
-- one, and two requests that make it at once end with one row: the
-- second insert is refused and that request reads the first's project.
--
-- The index reads the mark only from settings that are valid JSON
-- (`json_valid`), so a project whose settings hold anything else is
-- written as before and is never taken for the standing project.
--
-- Version: v0.12.0
CREATE UNIQUE INDEX projects_standing_idx ON projects(tenant_id)
  WHERE CASE WHEN json_valid(settings) THEN json_extract(settings, '$.standing') END = 'authorities';
