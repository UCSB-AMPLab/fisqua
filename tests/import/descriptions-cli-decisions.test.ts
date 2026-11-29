/**
 * Tests — descriptions change files that cite a ruling
 *
 * This suite pins the `decision` column of the descriptions change file
 * (`scripts/lib/descriptions-cli/decisions.ts` and the shared module
 * `scripts/lib/cli/decision-citations.ts`), run end to end against an
 * in-memory `node:sqlite` database with the descriptions and the
 * changelog, and no decisions queue: migration 0135 dropped the queue's
 * storage for cataloguing queries, so no decision can be cited until
 * queries return as tasks, and the plan reads no decision. Every code
 * and value is synthetic. Nothing here reaches D1.
 *
 *   - the column is read from the file, trimmed, apart from the
 *     reviewer's evidence;
 *   - every row whose `decision` is not empty is refused at plan,
 *     whatever its operation, and an apply writes nothing;
 *   - a file with the column, every cell empty, plans and applies as
 *     before, and its changelog row reads `decision_id` NULL;
 *   - `replacePassage` and `applyNameForm`, kept for the tasks, alone.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parseDescriptionChangeFile } from "../../scripts/lib/descriptions-cli/change-file";
import { runDescriptions, type DescriptionsReport } from "../../scripts/lib/descriptions-cli/run";
import { applyNameForm, DECISION_CITATIONS_UNAVAILABLE, replacePassage } from "../../scripts/lib/cli/decision-citations";
import { descriptionsDdl } from "./descriptions-cli-schema";
import { d1Read } from "./d1-limits";

const D1_LIMITS = { limits: { exprDepth: 100 } } as unknown as ConstructorParameters<typeof DatabaseSync>[1];

const TENANT = "t-1";
const FED = "fed-1";
const FILE = "queries-test.csv";
const NOW = 1_763_100_000_000;

const DDL = `
CREATE TABLE federations (id TEXT PRIMARY KEY, slug TEXT, status TEXT, lead_tenant_id TEXT);
CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, federation_id TEXT, disabled_at INTEGER, descriptive_standard TEXT,
  kind TEXT NOT NULL DEFAULT 'tenant', status TEXT);
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, tenant_id TEXT, is_admin INTEGER DEFAULT 0, is_super_admin INTEGER DEFAULT 0,
  is_records_admin INTEGER DEFAULT 0, is_authorities_admin INTEGER DEFAULT 0, is_imports_admin INTEGER DEFAULT 0,
  is_digitization_admin INTEGER DEFAULT 0, is_platform_admin INTEGER DEFAULT 0);
${descriptionsDdl()}CREATE TABLE drafts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL,
  snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
  diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL DEFAULT 'update', created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT, task_id TEXT, reviewed_by TEXT);
`;

interface Seed {
  id: string;
  code: string;
  title: string;
  scope: string | null;
  dateExpression?: string | null;
  tenant?: string;
}

const A: Seed = { id: "d-a", code: "co-test-001-d001", title: "Carta de Pedro Vaena al cabildo", scope: "Pedro Vaena pide licencia en Porhábita." };
const B: Seed = { id: "d-b", code: "co-test-001-d002", title: "Pleito de los Vaenas", scope: "Juan Vaena y Ana Vaenas contra el cabildo." };
const C: Seed = { id: "d-c", code: "co-test-001-d003", title: "Testamento", scope: null, dateExpression: "1580 a 1581" };
const X: Seed = { id: "d-x", code: "co-otro-001-d001", title: "Ajena", scope: "Otro Vaena", tenant: "t-2" };

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:", D1_LIMITS);
  db.exec(DDL);
  db.exec(`INSERT INTO federations VALUES ('${FED}', 'test-fed', 'active', '${TENANT}');`);
  db.exec(
    "INSERT INTO tenants (id, slug, federation_id, disabled_at, descriptive_standard) VALUES " +
      `('${TENANT}', 'test', '${FED}', NULL, 'isadg'), ('t-2', 'other', '${FED}', NULL, 'isadg');`,
  );
  db.exec(`INSERT INTO users (id, email, name, tenant_id, is_admin) VALUES ('user_001', 'admin@example.org', 'Admin', '${TENANT}', 1);`);
  const d = db.prepare(
    "INSERT INTO descriptions (id, tenant_id, reference_code, description_level, title, scope_content, date_expression, updated_at) VALUES (?, ?, ?, 'item', ?, ?, ?, 5)",
  );
  for (const s of [A, B, C, X]) d.run(s.id, s.tenant ?? TENANT, s.code, s.title, s.scope, s.dateExpression ?? null);
  return db;
}

const HEADER = ["op", "fisqua_id", "reference_code", "field", "current_value", "new_value", "former_code", "changelog_note", "decision"];
type Cells = Record<string, string>;
const csvOf = (rows: Cells[]) =>
  [HEADER.join(","), ...rows.map((r) => HEADER.map((h) => {
    const v = r[h] ?? "";
    return /[",\n\r]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(","))].join("\n") + "\n";

const update = (s: Seed, field: string, current: string, next: string, decision: string, over: Cells = {}): Cells => ({
  fisqua_id: s.id, reference_code: s.code, field, current_value: current, new_value: next, changelog_note: "Ruled in the queue", decision, ...over,
});

function applyAsOneUnit(db: DatabaseSync, statements: string[]): void {
  db.exec("BEGIN");
  try {
    db.exec(statements.join("\n"));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

async function run(db: DatabaseSync, rows: Cells[], opts: { apply?: boolean; beforeApply?: (db: DatabaseSync) => void } = {}) {
  const written = new Map<string, string>();
  const report = await runDescriptions(
    { file: FILE, rows: parseDescriptionChangeFile(csvOf(rows), FILE) },
    { target: "staging", tenant: "test", actorEmail: "admin@example.org", apply: opts.apply ?? false, confirmProduction: false },
    {
      rows: async (sql) => d1Read(db, sql),
      writeFile: (p, t) => written.set(p, t),
      createFile: (p, t) => {
        if (written.has(p)) throw new Error(`EEXIST: ${p}`);
        written.set(p, t);
      },
      readFile: (p) => written.get(p) ?? "",
      newId: () => "0f1e2d3c-0000-4000-8000-000000000000",
      applyFile: (_p, statements) => {
        opts.beforeApply?.(db);
        applyAsOneUnit(db, statements);
      },
      now: () => NOW,
    },
    () => {},
  );
  return { report, written };
}

const reasons = (r: DescriptionsReport) => r.refusals.map((f) => `${f.ref}: ${f.reason}`).join("\n");
const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Array<Record<string, any>>;

describe("the decision column", () => {
  it("is read from the file, trimmed, and kept apart from the reviewer's evidence", () => {
    const [r] = parseDescriptionChangeFile(csvOf([update(A, "title", A.title, A.title, " q-read ")]), FILE);
    expect(r.cells.decision).toBe("q-read");
    expect(r.cells.evidence).toBe("");
  });
});

describe("a row that cites a decision", () => {
  it("is refused at plan whatever its operation, and an apply writes nothing", async () => {
    const db = database();
    const next = "Pedro Vaena pide licencia en Porhábita [?].";
    const { report } = await run(db, [
      update(A, "scope_content", A.scope!, next, "q-read"),
      { op: "add-former-code", reference_code: B.code, former_code: "co-old-001", decision: "q-read" },
      update(C, "title", C.title, "Testamento de Ana", ""),
    ], { apply: true });
    expect(reasons(report)).toBe([
      `${FILE} line 2: ${DECISION_CITATIONS_UNAVAILABLE}`,
      `${FILE} line 3: ${DECISION_CITATIONS_UNAVAILABLE}`,
    ].join("\n"));
    expect(report.outcome).toBe("refused");
    expect(all(db, "SELECT count(*) AS n FROM changelog")[0].n).toBe(0);
    expect(all(db, `SELECT scope_content FROM descriptions WHERE id = '${A.id}'`)[0].scope_content).toBe(A.scope);
    expect(all(db, `SELECT title FROM descriptions WHERE id = '${C.id}'`)[0].title).toBe(C.title);
  });
});

describe("a file whose decision cells are empty", () => {
  it("plans and applies as before, its changelog row citing nothing", async () => {
    const db = database();
    const { report } = await run(db, [update(A, "title", A.title, "Carta de Pedro Baena al cabildo", "")], { apply: true });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(report.decisions).toEqual([]);
    expect(all(db, "SELECT record_id, decision_id FROM changelog")).toEqual([{ record_id: A.id, decision_id: null }]);
    expect(all(db, `SELECT title FROM descriptions WHERE id = '${A.id}'`)[0].title).toBe("Carta de Pedro Baena al cabildo");
  });
});

describe("the replacements alone", () => {
  it("replaces a passage that occurs exactly once", () => {
    expect(replacePassage("en Porhábita, cerca", "Porhábita", "Porhábita [?]")).toBe("en Porhábita [?], cerca");
    expect(replacePassage("a b a", "a", "c")).toBeNull();
    expect(replacePassage("b", "a", "c")).toBeNull();
  });

  it("replaces variants as whole words, the longer first", () => {
    expect(applyNameForm("Vaena, Vaenas y aVaena; Vaena.", ["Vaena"], "Baena")).toBe("Baena, Vaenas y aVaena; Baena.");
    expect(applyNameForm("Lope Díez de Armendáriz y Díez", ["Díez", "Díez de Armendáriz"], "Díaz de Armendáriz")).toBe("Lope Díaz de Armendáriz y Díaz de Armendáriz");
    expect(applyNameForm("Ñuño (Ñuno)", ["Ñuno"], "Nuño")).toBe("Ñuño (Nuño)");
    // A combining mark is part of the word: a decomposed "Vaená" is not "Vaena".
    expect(applyNameForm("Vaena\u0301 y Vaena", ["Vaena"], "Baena")).toBe("Vaena\u0301 y Baena");
    expect(applyNameForm("\u0301Vaena", ["Vaena"], "Baena")).toBe("\u0301Vaena");
  });
});

// @version v0.10.0
