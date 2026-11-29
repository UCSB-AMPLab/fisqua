/**
 * Tests — authorities change files that cite a ruling
 *
 * This suite pins the `decision` column of the authorities change file
 * (`scripts/lib/authorities-cli/decisions.ts` and the shared module
 * `scripts/lib/cli/decision-citations.ts`), run end to end against an
 * in-memory `node:sqlite` database with the authorities, their links
 * and the changelog, and no decisions queue: migration 0135 dropped the
 * queue's storage for cataloguing queries, so no decision can be cited
 * until queries return as tasks, and the plan reads no decision. Every
 * code and name is synthetic. Nothing here reaches D1.
 *
 *   - the column is read apart from the reviewer's free-text `evidence`;
 *   - every row whose `decision` is not empty is refused at plan,
 *     whatever its operation (a `record-split` row with its own
 *     message), and an apply writes nothing;
 *   - a file with the column, every cell empty, applies as before, an
 *     update and a merge among its rows, every changelog row it writes
 *     reads `decision_id` NULL, and a rerun writes nothing.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parseChangeFile } from "../../scripts/lib/authorities-cli/change-file";
import type { AuthoritiesReport } from "../../scripts/lib/authorities-cli/run";
import { DECISION_CITATIONS_UNAVAILABLE } from "../../scripts/lib/cli/decision-citations";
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
  return db;
}

type Cells = Record<string, string>;

const HEADER = [
  "op", "authority_code", "authority_name", "display_name", "sort_name", "current_name", "label", "notes", "current_notes", "description_code", "role", "name_as_recorded",
  "current_name_as_recorded", "target_codes", "label_to_keep", "name_variants_add", "facts", "evidence_codes", "new_key", "entity_type",
  "function_id", "function", "changelog_note", "evidence", "decision",
];

const run = (db: DatabaseSync, rows: Cells[], opts: RunOptions = {}) => runFile(db, rows, { header: HEADER, file: FILE, now: NOW, tenant: "test", ...opts });
const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Array<Record<string, any>>;
const reasons = (r: AuthoritiesReport) => r.refusals.map((f) => `${f.ref}: ${f.reason}`).join("\n");

const renameAA = (decision: string, over: Cells = {}): Cells => ({
  op: "update-entity", authority_code: AA.code, authority_name: AA.name, display_name: "Pedro Baena", changelog_note: "Name form ruled", decision, ...over,
});
const merge = (loser: typeof AA, survivor: typeof AA, decision: string): Cells => ({
  op: "merge-entity", authority_code: loser.code, authority_name: loser.name, target_codes: survivor.code, label_to_keep: survivor.name,
  name_variants_add: loser.name, facts: "dates", evidence_codes: loser === AA ? `${D1} ${D2}` : `${D2} ${D1}`, changelog_note: "One person", decision,
});
const moveLink = (description: string, role: string, to: string, decision: string): Cells => ({
  op: "move-link", authority_code: AA.code, authority_name: AA.name, description_code: description, role, target_codes: to, decision,
});
const createEntity = (key: string, name: string, decision: string): Cells => ({
  op: "create-entity", new_key: key, display_name: name, sort_name: name, entity_type: "person", decision,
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

describe("the decision column", () => {
  it("is read beside the reviewer's free-text evidence, not in it", () => {
    const [r] = parseChangeFile(csvOf(HEADER, [renameAA("q-name", { evidence: "see the ruling" })]), FILE);
    expect(r.cells.decision).toBe("q-name");
    expect(r.cells.evidence).toBe("see the ruling");
  });
});

describe("a row that cites a decision", () => {
  it("is refused at plan whatever its operation, and an apply writes nothing", async () => {
    const db = database();
    const { report } = await run(db, [
      renameAA("q-name"),
      merge(BB, CC, "q-join"),
      moveLink(D3, "mentioned", "new:mozo", "q-split"),
      createEntity("mozo", "Pedro Vaena el mozo", "q-split"),
      { op: "delete-entity", authority_code: CC.code, authority_name: CC.name, decision: "q-name" },
      { op: "record-split", authority_code: AA.code, authority_name: AA.name, target_codes: BB.code, decision: "q-split" },
    ], { apply: true });
    const text = reasons(report);
    for (const line of [2, 3, 4, 5, 6]) expect(text).toContain(`${FILE} line ${line}: ${DECISION_CITATIONS_UNAVAILABLE}`);
    expect(text).toContain(`${FILE} line 7: a record-split row cannot cite a decision`);
    expect(report.outcome).toBe("refused");
    expect(all(db, "SELECT count(*) AS n FROM changelog")[0].n).toBe(0);
    expect(all(db, `SELECT display_name FROM entities WHERE id = '${AA.id}'`)[0].display_name).toBe(AA.name);
  });
});

describe("a file whose decision cells are empty", () => {
  it("applies as before, every changelog row citing nothing, and reruns to nothing", async () => {
    const db = database();
    const renameCC = { ...renameAA(""), authority_code: CC.code, authority_name: CC.name, display_name: "Ana Ruis" };
    const report = await appliesAndReruns(db, [renameCC, merge(AA, BB, "")]);
    expect(report.decisions).toEqual([]);
    const rows = all(db, "SELECT record_id, decision_id FROM changelog");
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.every((r) => r.decision_id === null)).toBe(true);
    expect(all(db, `SELECT display_name FROM entities WHERE id = '${CC.id}'`)[0].display_name).toBe("Ana Ruis");
    expect(all(db, `SELECT merged_into FROM entities WHERE id = '${AA.id}'`)[0].merged_into).toBe(BB.id);
  });
});

// @version v0.10.0
