/**
 * Tests — the open tasks a merge list touches
 *
 * This suite pins what the reports of the two merge commands say of open
 * tasks (`scripts/lib/merge-tasks.ts`): every task the merge statements
 * withdraw is listed as withdrawn, whatever its kind and workspace, and a
 * possible duplicate that names only survivors as left open. The
 * statements themselves (`app/lib/tasks/program-withdraw.ts`) run against
 * the same database, an in-memory `node:sqlite` one, and the tasks they
 * withdraw are compared with the ones the report names. Nothing here
 * reaches D1.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { composeWithdrawForEntityLinks, composeWithdrawForRecords } from "../../app/lib/tasks/program-withdraw";
import { composer, render } from "../../scripts/lib/authority-merges";
import { openTaskLines, openTaskSummary, readOpenTasks } from "../../scripts/lib/merge-tasks";
import { TASK_TABLES_DDL } from "./task-tables";

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(TASK_TABLES_DDL);
  db.exec("CREATE TABLE description_entities (id TEXT PRIMARY KEY, entity_id TEXT)");
  db.exec("INSERT INTO description_entities VALUES ('link-loser', 'loser'), ('link-kept', 'kept')");
  const task = (id: string, kind: string, subjectType: string, subject: string, covers: [string, string][], state = "backlog") => {
    db.prepare("INSERT INTO tasks (id, tenant_id, kind, subject_type, subject_id, state) VALUES (?, 't', ?, ?, ?, ?)").run(id, kind, subjectType, subject, state);
    for (const [type, record] of covers) db.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, ?, ?, 'work')").run(id, type, record);
  };
  const pair = (id: string, a: string, b: string, state?: string) => task(id, "authorities.duplicate-pair", "entity-pair", `${a}|${b}`, [["entity", a], ["entity", b]], state);
  pair("pair-loser", "kept", "loser");
  pair("pair-kept", "kept", "zz-other");
  pair("pair-review", "loser", "zz-other", "in_review");
  pair("pair-done", "kept", "loser", "done");
  pair("pair-elsewhere", "yy", "zz-other");
  task("split-loser", "authorities.split", "entity", "loser", [["entity", "loser"]]);
  task("split-kept", "authorities.split", "entity", "kept", [["entity", "kept"]]);
  task("reading-link", "authorities.reading", "entity-link", "link-loser", [["entity-link", "link-loser"]]);
  task("reading-kept", "authorities.reading", "entity-link", "link-kept", [["entity-link", "link-kept"]]);
  task("place-pair", "authorities.duplicate-pair", "place-pair", "kept|loser", [["place", "kept"], ["place", "loser"]]);
  return db;
}
const read = (db: DatabaseSync) => <T,>(sql: string) => db.prepare(sql).all() as T[];
const withdrawn = (db: DatabaseSync) => (db.prepare("SELECT id FROM tasks WHERE state = 'withdrawn' ORDER BY id").all() as { id: string }[]).map((t) => t.id);

describe("the open tasks of a merge list", () => {
  it("names as withdrawn the tasks the merge statements withdraw, and as left open the pairs on survivors alone", () => {
    const db = database();
    const tasks = readOpenTasks(read(db), "entity", ["loser"], ["kept", "loser"]);
    expect(tasks.filter((t) => !t.withdrawn).map((t) => t.id)).toEqual(["pair-kept"]);
    const now = 1;
    for (const s of [...composeWithdrawForEntityLinks(composer(), { entityId: "loser", now }), ...composeWithdrawForRecords(composer(), { recordType: "entity", ids: ["loser"], gone: "merged", now })]) db.exec(render(s as never));
    expect(withdrawn(db)).toEqual(["pair-loser", "pair-review", "reading-link", "split-loser"]);
    expect(tasks.filter((t) => t.withdrawn).map((t) => t.id).sort()).toEqual(withdrawn(db));
  });

  it("reads the tasks on places for a list of places", () => {
    expect(readOpenTasks(read(database()), "place", ["loser"], ["kept", "loser"]).map((t) => [t.id, t.withdrawn])).toEqual([["place-pair", true]]);
  });

  it("says in the report which tasks the merges withdraw and which stay open", () => {
    const tasks = readOpenTasks(read(database()), "entity", ["loser"], ["kept", "loser"]);
    const text = openTaskLines(tasks).join("\n");
    expect(text).toContain("## Open tasks the merges withdraw\n\n- pair-loser (authorities.duplicate-pair, kept|loser, backlog)");
    expect(text).toContain("## Open possible-duplicate tasks on survivors, left open\n\n- pair-kept");
    expect(openTaskSummary(tasks)).toBe("4 open task(s) withdrawn by the merges; 1 possible-duplicate task(s) on survivors left open");
    expect(openTaskLines([]).filter((l) => l === "None.")).toHaveLength(2);
  });
});

// @version v0.12.0
