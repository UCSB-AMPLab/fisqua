/**
 * Test helper — the task tables a merge's statements touch
 *
 * This module deals with the three task tables, in the columns the
 * withdrawal of a merged or deleted record's tasks reads and writes
 * (`app/lib/tasks/program-withdraw.ts`), for the command line suites
 * that build their database by hand. A merge's statements withdraw the
 * loser's open tasks, so a database without these tables refuses them.
 * The two entry link tables are here for the same reason: a merge moves
 * the loser's entry links to the survivor, behind a guard that reads the
 * survivor's owner (`composeEntryLinkMergeUnplanned`).
 * `commentsDdl` gives the `comments` table as migration 0167 makes it, for
 * the deletions, which read a record's comment threads, without the
 * foreign keys to the tables a suite's database does not have.
 *
 * @version v0.12.0
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const migration = readFileSync(fileURLToPath(new URL("../../drizzle/0167_record_comment_threads.sql", import.meta.url)), "utf8");
export const commentsDdl = (parents: readonly string[]): string =>
  /CREATE TABLE comments_new \([\s\S]*?\n\);/.exec(migration)![0]
    .replace("comments_new", "comments")
    .replace(/ REFERENCES (\w+)\(id\)(?: ON DELETE \w+)?/g, (key, parent) => (parents.includes(parent) ? key : ""));

export const TASK_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, tenant_id TEXT, project_id TEXT, kind TEXT, subject_type TEXT, subject_id TEXT, state TEXT, write_id TEXT, closed_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS task_records (task_id TEXT, record_type TEXT, record_id TEXT, access TEXT, description_id TEXT);
CREATE TABLE IF NOT EXISTS task_events (id TEXT PRIMARY KEY, task_id TEXT, event TEXT, actor_user_id TEXT, actor_label TEXT, named_user_id TEXT, from_state TEXT, to_state TEXT, note TEXT, result TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS entry_entities (id TEXT PRIMARY KEY, tenant_id TEXT, entry_id TEXT, entity_id TEXT, role TEXT, role_note TEXT, role_raw TEXT, sequence INTEGER DEFAULT 0, honorific TEXT, name_as_recorded TEXT, attributes TEXT DEFAULT '{}', attribution_certainty TEXT, proposal_task_id TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS entry_places (id TEXT PRIMARY KEY, tenant_id TEXT, entry_id TEXT, place_id TEXT, role TEXT, role_note TEXT, role_raw TEXT, attribution_certainty TEXT, proposal_task_id TEXT, created_at INTEGER);
`;

// @version v0.12.0
