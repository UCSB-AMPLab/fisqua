/**
 * Tests — authorities change files that cite a query task
 *
 * This suite pins the `task` column of the authorities change file
 * (`scripts/lib/authorities-cli/decisions.ts` and the shared module
 * `scripts/lib/cli/task-citations.ts`), run end to end against an
 * in-memory `node:sqlite` database with the authorities, their links,
 * the tasks with their query payloads, and the changelog. Every code
 * and name is synthetic. Nothing here reaches D1.
 *
 *   - the column is read apart from the reviewer's free-text `evidence`;
 *     the retired `decision` column refuses the file whole;
 *   - an approved name form on a person is carried out by an
 *     `update-entity` row: its changelog rows cite the task in
 *     `cited_task_id`, and a rerun writes nothing;
 *   - a structure row (a merge, a move, a create) citing a reading or
 *     name-form task, a `record-split` row, a row citing a query on
 *     descriptions, and one citing a task of no workspace are refused,
 *     and an apply writes nothing;
 *   - a file with the column, every cell empty, applies as before, an
 *     update and a merge among its rows, every changelog row citing
 *     nothing, and a rerun writes nothing.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parseChangeFile } from "../../scripts/lib/authorities-cli/change-file";
import type { AuthoritiesReport } from "../../scripts/lib/authorities-cli/run";
import { AuthoritiesStop } from "../../scripts/lib/authorities-cli/change-file";
import { D1_LIMITS, PLACES_DDL, csvOf, runFile, type RunOptions } from "./authorities-cli-places-helpers";

const FED = "fed-1";
const TENANT = "t-1";
const FILE = "queries-authorities-test.csv";
const NOW = 1_763_700_000_000;

const VOCABULARY: Array<[string, string]> = [
  ["entity_type", "person"], ["entity_role", "witness"], ["entity_role", "mentioned"], ["place_role", "venue"], ["place_type", "city"],
];

const AA = { id: "e-a", code: "ne-aaaaaa", name: "Pedro Vaena" };
const BB = { id: "e-b", code: "ne-bbbbbb", name: "Pedro Baena" };
const CC = { id: "e-c", code: "ne-cccccc", name: "Ana Ruiz" };
const LEIBA = { id: "p-l", code: "nl-llllll", label: "Villa de Leiba" };
const LEIVA = { id: "p-v", code: "nl-vvvvvv", label: "Villa de Leiva" };
const D1 = "co-test-001-d001";
const D2 = "co-test-001-d002";
const D3 = "co-test-001-d003";

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:", D1_LIMITS);
  db.exec(PLACES_DDL);
  db.exec(`INSERT INTO federations VALUES ('${FED}', 'test-fed', 'active', '${TENANT}', 1, 'ne', 'nl'), ('fed-2', 'far-fed', 'active', 't-3', 1, 'oe', 'ol');`);
  db.exec(`INSERT INTO tenants VALUES ('${TENANT}', 'test', '${FED}', NULL, 1, 'ne', 'nl'), ('t-2', 'other', '${FED}', NULL, 1, 'ot', 'op'), ('t-3', 'far', 'fed-2', NULL, 1, 'oe', 'ol');`);
  db.exec(`INSERT INTO users (id, email, name, tenant_id, is_admin) VALUES ('user_001', 'admin@example.org', 'Admin', '${TENANT}', 1);`);
  db.exec(`INSERT INTO descriptions VALUES ('d1', '${TENANT}', '${D1}'), ('d2', '${TENANT}', '${D2}'), ('d3', '${TENANT}', '${D3}');`);
  const v = db.prepare("INSERT INTO vocabulary_values (id, federation_id, list, code, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)");
  VOCABULARY.forEach(([list, code], i) => v.run(`v-${i}`, FED, list, code));
  const e = db.prepare(
    "INSERT INTO entities (id, federation_id, tenant_id, entity_code, display_name, sort_name, entity_type, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, 'person', 1, 5)",
  );
  for (const x of [AA, BB, CC]) e.run(x.id, FED, x.code, x.name, x.name);
  for (const x of [LEIBA, LEIVA]) {
    db.exec(`INSERT INTO places (id, federation_id, tenant_id, place_code, label, display_name, place_type, created_at, updated_at) VALUES ('${x.id}', '${FED}', NULL, '${x.code}', '${x.label}', '${x.label}', 'city', 1, 7);`);
  }
  db.exec(`INSERT INTO description_places (id, description_id, place_id, role, created_at) VALUES ('dp-1', 'd1', '${LEIBA.id}', 'venue', 3), ('dp-2', 'd2', '${LEIVA.id}', 'venue', 3);`);
  const l = db.prepare("INSERT INTO description_entities (id, description_id, entity_id, role, sequence, name_as_recorded, created_at) VALUES (?, ?, ?, ?, 0, ?, 3)");
  l.run("de-1", "d1", AA.id, "witness", "Pedro Vaena el viejo");
  l.run("de-2", "d2", BB.id, "witness", null);
  l.run("de-3", "d3", AA.id, "mentioned", null);
  db.exec(`DROP TABLE IF EXISTS tasks;
CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, review_outcome TEXT, result TEXT,
  project_id TEXT, subject_type TEXT, subject_id TEXT, write_id TEXT, closed_at INTEGER, updated_at INTEGER);
CREATE TABLE query_tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, query_kind TEXT NOT NULL, area TEXT NOT NULL, payload TEXT NOT NULL,
  group_key TEXT, created_at INTEGER NOT NULL, ruled_with TEXT);`);
  const task = (id: string, kind: string, payload: unknown, ruling: unknown) => {
    db.prepare("INSERT INTO tasks (id, tenant_id, kind, state, review_outcome, result) VALUES (?, ?, ?, 'done', 'approved', ?)").run(id, TENANT, kind, JSON.stringify(ruling));
    db.prepare("INSERT INTO query_tasks (task_id, tenant_id, query_kind, area, payload, group_key, created_at) VALUES (?, ?, ?, ?, ?, NULL, 1)")
      .run(id, TENANT, kind.split(".")[1], kind.split(".")[0], JSON.stringify(payload));
  };
  task("t-name", "authorities.name-form",
    { targets: [{ recordType: "entity", id: AA.id, referenceCode: AA.code, field: "display_name", currentValue: AA.name }] },
    { outcome: "name-form", form: "Pedro Baena", variants: ["Pedro Vaena"], appliesTo: "all" });
  task("t-desc", "records.reading",
    { targets: [{ recordType: "description", id: "d1", referenceCode: D1, field: "title", currentValue: "x" }] },
    { outcome: "read-as", text: "y" });
  return db;
}

type Cells = Record<string, string>;

const HEADER = [
  "op", "authority_code", "authority_name", "display_name", "sort_name", "current_name", "label", "notes", "current_notes", "description_code", "role", "name_as_recorded",
  "current_name_as_recorded", "target_codes", "label_to_keep", "name_variants_add", "facts", "evidence_codes", "new_key", "entity_type",
  "function_id", "function", "changelog_note", "evidence", "task",
];

const run = (db: DatabaseSync, rows: Cells[], opts: RunOptions = {}) => runFile(db, rows, { header: HEADER, file: FILE, now: NOW, tenant: "test", ...opts });
const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Array<Record<string, any>>;
const reasons = (r: AuthoritiesReport) => r.refusals.map((f) => `${f.ref}: ${f.reason}`).join("\n");

const renameAA = (task: string, over: Cells = {}): Cells => ({
  op: "update-entity", authority_code: AA.code, authority_name: AA.name, display_name: "Pedro Baena", changelog_note: "Name form ruled", task, ...over,
});
const merge = (loser: typeof AA, survivor: typeof AA, task: string): Cells => ({
  op: "merge-entity", authority_code: loser.code, authority_name: loser.name, target_codes: survivor.code, label_to_keep: survivor.name,
  name_variants_add: loser.name, facts: "dates", evidence_codes: loser === AA ? `${D1} ${D2}` : `${D2} ${D1}`, changelog_note: "One person", task,
});
const moveLink = (description: string, role: string, to: string, task: string): Cells => ({
  op: "move-link", authority_code: AA.code, authority_name: AA.name, description_code: description, role, target_codes: to, task,
});
const createEntity = (key: string, name: string, task: string): Cells => ({
  op: "create-entity", new_key: key, display_name: name, sort_name: name, entity_type: "person", task,
});

/** Applies the file and runs it again: the second run writes nothing. */
async function appliesAndReruns(db: DatabaseSync, rows: Cells[]): Promise<AuthoritiesReport> {
  const { report } = await run(db, rows, { apply: true });
  expect(reasons(report)).toBe("");
  expect(report.outcome).toBe("verified");
  const again = await run(db, rows, { apply: true });
  expect(reasons(again.report)).toBe("");
  expect(again.report.outcome).toBe("nothing to write");
  return report;
}

describe("the task column", () => {
  it("is read beside the reviewer's free-text evidence, not in it", () => {
    const [r] = parseChangeFile(csvOf(HEADER, [renameAA("t-name", { evidence: "see the ruling" })]), FILE);
    expect(r.cells.task).toBe("t-name");
    expect(r.cells.evidence).toBe("see the ruling");
  });

  it("refuses a file with the retired decision column", () => {
    const old = HEADER.map((h) => (h === "task" ? "decision" : h));
    expect(() => parseChangeFile(csvOf(old, [{ ...renameAA(""), decision: "q-1" }]), FILE)).toThrow(AuthoritiesStop);
    expect(() => parseChangeFile(csvOf(old, [{ ...renameAA(""), decision: "q-1" }]), FILE)).toThrow(/in the task column/);
  });
});

describe("a row that cites a query task", () => {
  it("carries out an approved name form on a person, its changelog rows citing the task, and reruns to nothing", async () => {
    const db = database();
    const report = await appliesAndReruns(db, [renameAA("t-name")]);
    expect(report.decisions).toEqual([{ id: "t-name", kind: "name-form", ruling: "name-form", rows: 1 }]);
    const rows = all(db, `SELECT cited_task_id, decision_id FROM changelog WHERE record_id = '${AA.id}'`);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.cited_task_id === "t-name" && r.decision_id === null)).toBe(true);
    expect(all(db, `SELECT display_name FROM entities WHERE id = '${AA.id}'`)[0].display_name).toBe("Pedro Baena");
  });

  it("refuses structure rows, a record-split, a query on descriptions and an unknown task, and an apply writes nothing", async () => {
    const db = database();
    const { report } = await run(db, [
      renameAA("t-desc"),
      merge(BB, CC, "t-name"),
      moveLink(D3, "mentioned", "new:mozo", "t-name"),
      createEntity("mozo", "Pedro Vaena el mozo", "t-name"),
      { op: "delete-entity", authority_code: CC.code, authority_name: CC.name, task: "t-name" },
      { op: "record-split", authority_code: AA.code, authority_name: AA.name, target_codes: BB.code, task: "t-name" },
      { ...renameAA("t-none"), authority_code: CC.code, authority_name: CC.name, display_name: "Ana Ruis" },
    ], { apply: true });
    const text = reasons(report);
    expect(text).toContain(`${FILE} line 2: task t-desc is a query on descriptions, which a descriptions change file carries out`);
    for (const line of [3, 4, 5]) expect(text).toContain(`${FILE} line ${line}: task t-name is a name-form query`);
    expect(text).toContain(`${FILE} line 6: a delete-entity row cannot carry out a ruling`);
    expect(text).toContain(`${FILE} line 7: a record-split row cannot cite a task`);
    expect(text).toContain(`${FILE} line 8: task t-none is not a task of this workspace`);
    expect(report.outcome).toBe("refused");
    expect(all(db, "SELECT count(*) AS n FROM changelog")[0].n).toBe(0);
    expect(all(db, `SELECT display_name FROM entities WHERE id = '${AA.id}'`)[0].display_name).toBe(AA.name);
  });
});

describe("a file whose task cells are empty", () => {
  it("applies as before, every changelog row citing nothing, and reruns to nothing", async () => {
    const db = database();
    const renameCC = { ...renameAA(""), authority_code: CC.code, authority_name: CC.name, display_name: "Ana Ruis" };
    const report = await appliesAndReruns(db, [renameCC, merge(AA, BB, "")]);
    expect(report.decisions).toEqual([]);
    const rows = all(db, "SELECT record_id, cited_task_id FROM changelog");
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((r) => r.cited_task_id === null)).toBe(true);
    expect(all(db, `SELECT display_name FROM entities WHERE id = '${CC.id}'`)[0].display_name).toBe("Ana Ruis");
    expect(all(db, `SELECT merged_into FROM entities WHERE id = '${AA.id}'`)[0].merged_into).toBe(BB.id);
  });
});

// @version v0.12.0
