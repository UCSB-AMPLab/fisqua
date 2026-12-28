/**
 * Tests — descriptions change files that cite a query task
 *
 * This suite pins the `task` column of the descriptions change file
 * (`scripts/lib/descriptions-cli/decisions.ts` and the shared module
 * `scripts/lib/cli/task-citations.ts`), run end to end against an
 * in-memory `node:sqlite` database with the descriptions, the tasks,
 * their query payloads and the changelog. Every code and value is
 * synthetic. Nothing here reaches D1.
 *
 *   - the column is read from the file, trimmed, apart from the
 *     reviewer's evidence; the retired `decision` column refuses the
 *     file whole, naming `task`;
 *   - a row citing a task is refused when the task is not of this
 *     workspace, not a query, not done, not approved, a query on people
 *     or places, or cited by a row that is not an `update-field`; when
 *     the row's field is not among the query's targets; and when the new
 *     value is not what the ruling makes of the value before. An apply
 *     with a refusal writes nothing;
 *   - an approved reading, as approved or with changes, and a name form
 *     for the targets it applies to, are carried out: the record's
 *     changelog row cites the task in `cited_task_id`, and the report
 *     counts the rows per task; a ruling applied without review (a
 *     Reviewer's own) is carried out too;
 *   - a file with the column, every cell empty, plans and applies as
 *     before, its changelog row citing nothing;
 *   - `replacePassage` and `applyNameForm` alone.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parseDescriptionChangeFile } from "../../scripts/lib/descriptions-cli/change-file";
import { runDescriptions, type DescriptionsReport } from "../../scripts/lib/descriptions-cli/run";
import { applyNameForm, checkNameForm, replacePassage, type CitedTask } from "../../scripts/lib/cli/task-citations";
import { DescriptionsStop } from "../../scripts/lib/descriptions-cli/change-file";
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
  diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL DEFAULT 'update', created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT, task_id TEXT, reviewed_by TEXT, cited_task_id TEXT);
CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, review_outcome TEXT, result TEXT);
CREATE TABLE query_tasks (task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, query_kind TEXT NOT NULL, area TEXT NOT NULL, payload TEXT NOT NULL,
  group_key TEXT, created_at INTEGER NOT NULL, ruled_with TEXT);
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

const HEADER = ["op", "fisqua_id", "reference_code", "field", "current_value", "new_value", "former_code", "changelog_note", "task"];
type Cells = Record<string, string>;
const csvOf = (rows: Cells[]) =>
  [HEADER.join(","), ...rows.map((r) => HEADER.map((h) => {
    const v = r[h] ?? "";
    return /[",\n\r]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(","))].join("\n") + "\n";

const update = (s: Seed, field: string, current: string, next: string, task: string, over: Cells = {}): Cells => ({
  fisqua_id: s.id, reference_code: s.code, field, current_value: current, new_value: next, changelog_note: "Ruled on the task", task, ...over,
});

/** Writes a query task and its payload, done and approved unless told otherwise. */
function seedTask(
  db: DatabaseSync,
  id: string,
  payload: unknown,
  ruling: unknown,
  over: { kind?: string; state?: string; outcome?: string | null; tenant?: string; queryKind?: string } = {},
): void {
  const kind = over.kind ?? "records.reading";
  db.prepare("INSERT INTO tasks (id, tenant_id, kind, state, review_outcome, result) VALUES (?, ?, ?, ?, ?, ?)").run(
    id, over.tenant ?? TENANT, kind, over.state ?? "done", over.outcome === undefined ? "approved" : over.outcome, ruling === null ? null : JSON.stringify(ruling),
  );
  if (!kind.startsWith("cataloguing.")) {
    db.prepare("INSERT INTO query_tasks (task_id, tenant_id, query_kind, area, payload, group_key, created_at) VALUES (?, ?, ?, ?, ?, NULL, 1)").run(
      id, over.tenant ?? TENANT, over.queryKind ?? kind.split(".")[1], kind.split(".")[0], JSON.stringify(payload),
    );
  }
}

const readingOf = (s: Seed, passage: string) => ({
  targets: [{ recordType: "description", id: s.id, referenceCode: s.code, field: "scope_content", passage, currentValue: s.scope }],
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

describe("the task column", () => {
  it("is read from the file, trimmed, and kept apart from the reviewer's evidence", () => {
    const [r] = parseDescriptionChangeFile(csvOf([update(A, "title", A.title, A.title, " t-read ")]), FILE);
    expect(r.cells.task).toBe("t-read");
    expect(r.cells.evidence).toBe("");
  });

  it("refuses a file with the retired decision column, naming task", () => {
    const old = "fisqua_id,reference_code,field,current_value,new_value,decision\n" + `${A.id},${A.code},title,a,b,q-1\n`;
    expect(() => parseDescriptionChangeFile(old, FILE)).toThrow(DescriptionsStop);
    expect(() => parseDescriptionChangeFile(old, FILE)).toThrow(/decision column is retired: name the query task a row carries out in the task column/);
  });
});

describe("a row that cites a query task", () => {
  const kept = "Pedro Vaena [?] pide licencia en Porhábita.";
  const keepRuling = { outcome: "keep-uncertain", text: "Pedro Vaena [?]" };

  it("is carried out when the task is an approved reading, and its changelog row cites the task", async () => {
    const db = database();
    seedTask(db, "t-read", readingOf(A, "Pedro Vaena"), keepRuling);
    const { report } = await run(db, [update(A, "scope_content", A.scope!, kept, "t-read")], { apply: true });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(report.decisions).toEqual([{ id: "t-read", kind: "reading", ruling: "keep-uncertain", rows: 1 }]);
    expect(all(db, "SELECT record_id, cited_task_id, task_id, decision_id FROM changelog")).toEqual([
      { record_id: A.id, cited_task_id: "t-read", task_id: null, decision_id: null },
    ]);
    expect(all(db, `SELECT scope_content FROM descriptions WHERE id = '${A.id}'`)[0].scope_content).toBe(kept);
  });

  it("is carried out for a ruling approved with changes, and for one applied without review", async () => {
    const db = database();
    seedTask(db, "t-edited", readingOf(A, "Pedro Vaena"), { outcome: "read-as", text: "Pedro Baena" }, { outcome: "edited" });
    seedTask(db, "t-waived", { targets: [{ recordType: "description", id: B.id, referenceCode: B.code, field: "title", currentValue: B.title }] }, { outcome: "read-as", text: "Pleito de los Baenas" }, { outcome: null });
    const { report } = await run(db, [
      update(A, "scope_content", A.scope!, "Pedro Baena pide licencia en Porhábita.", "t-edited"),
      update(B, "title", B.title, "Pleito de los Baenas", "t-waived"),
    ], { apply: true });
    expect(reasons(report)).toBe("");
    expect(all(db, "SELECT record_id, cited_task_id FROM changelog ORDER BY record_id")).toEqual([
      { record_id: A.id, cited_task_id: "t-edited" },
      { record_id: B.id, cited_task_id: "t-waived" },
    ]);
  });

  it("carries out a name form on the targets its ruling applies to", async () => {
    const db = database();
    const payload = {
      targets: [
        { recordType: "description", id: A.id, referenceCode: A.code, field: "scope_content", currentValue: A.scope },
        { recordType: "description", id: B.id, referenceCode: B.code, field: "scope_content", currentValue: B.scope },
      ],
    };
    seedTask(db, "t-name", payload, { outcome: "name-form", form: "Baena", variants: ["Vaena"], appliesTo: [{ recordType: "description", id: A.id, field: "scope_content" }] }, { kind: "records.name-form" });
    const { report } = await run(db, [
      update(A, "scope_content", A.scope!, "Pedro Baena pide licencia en Porhábita.", "t-name"),
      update(B, "scope_content", B.scope!, "Juan Baena y Ana Vaenas contra el cabildo.", "t-name"),
    ]);
    expect(reasons(report)).toBe(`${FILE} line 3: task t-name does not apply its name form to scope_content of this record`);
  });

  it("carries out a group's name form on a target of another task of the group that the ruling names", async () => {
    const db = database();
    const one = (s: Seed) => ({ targets: [{ recordType: "description", id: s.id, referenceCode: s.code, field: "scope_content", currentValue: s.scope }], groupKey: "vaena" });
    const ruling = { outcome: "name-form", form: "Baena", variants: ["Vaena"], appliesTo: [{ recordType: "description", id: A.id, field: "scope_content" }, { recordType: "description", id: B.id, field: "scope_content" }] };
    seedTask(db, "t-ga", one(A), ruling, { kind: "records.name-form" });
    seedTask(db, "t-gb", one(B), ruling, { kind: "records.name-form" });
    db.exec(`UPDATE query_tasks SET group_key = 'vaena', ruled_with = '["t-ga","t-gb"]'`);
    const { report } = await run(db, [
      update(A, "scope_content", A.scope!, "Pedro Baena pide licencia en Porhábita.", "t-ga"),
      update(B, "scope_content", B.scope!, "Juan Baena y Ana Vaenas contra el cabildo.", "t-ga"),
    ]);
    expect(reasons(report)).toBe("");
  });

  it("does not widen a name form ruled on one query to other queries of its group key", async () => {
    const db = database();
    const one = (s: Seed) => ({ targets: [{ recordType: "description", id: s.id, referenceCode: s.code, field: "scope_content", currentValue: s.scope }], groupKey: "vaena" });
    seedTask(db, "t-alone", one(A), { outcome: "name-form", form: "Baena", variants: ["Vaena"], appliesTo: "all" }, { kind: "records.name-form" });
    seedTask(db, "t-later", one(B), null, { kind: "records.name-form", state: "backlog", outcome: null });
    db.exec("UPDATE query_tasks SET group_key = 'vaena'");
    const { report } = await run(db, [update(B, "scope_content", B.scope!, "Juan Baena y Ana Vaenas contra el cabildo.", "t-alone")]);
    expect(reasons(report)).toBe(`${FILE} line 2: task t-alone does not apply its name form to scope_content of this record`);
  });

  it("reads a group ruling's own tasks however many other queries share the key", async () => {
    const db = database();
    const one = (s: Seed) => ({ targets: [{ recordType: "description", id: s.id, referenceCode: s.code, field: "scope_content", currentValue: s.scope }], groupKey: "vaena" });
    for (let i = 0; i < 60; i++) seedTask(db, `t-old-${i}`, one(C), null, { kind: "records.name-form", state: "withdrawn", outcome: null });
    const ruling = { outcome: "name-form", form: "Baena", variants: ["Vaena"], appliesTo: [{ recordType: "description", id: A.id, field: "scope_content" }, { recordType: "description", id: B.id, field: "scope_content" }] };
    seedTask(db, "t-ga", one(A), ruling, { kind: "records.name-form" });
    seedTask(db, "t-gb", one(B), ruling, { kind: "records.name-form" });
    db.exec("UPDATE query_tasks SET group_key = 'vaena'");
    db.exec(`UPDATE query_tasks SET ruled_with = '["t-ga","t-gb"]' WHERE task_id IN ('t-ga', 't-gb')`);
    const { report } = await run(db, [update(B, "scope_content", B.scope!, "Juan Baena y Ana Vaenas contra el cabildo.", "t-ga")]);
    expect(reasons(report)).toBe("");
  });

  describe("a group ruling's cover", () => {
    const one = (s: Seed) => ({ targets: [{ recordType: "description", id: s.id, referenceCode: s.code, field: "scope_content", currentValue: s.scope }], groupKey: "vaena" });
    const both = { outcome: "name-form", form: "Baena", variants: ["Vaena"], appliesTo: [{ recordType: "description", id: A.id, field: "scope_content" }, { recordType: "description", id: B.id, field: "scope_content" }] };
    const toB = update(B, "scope_content", B.scope!, "Juan Baena y Ana Vaenas contra el cabildo.", "t-ga");
    const toA = update(A, "scope_content", A.scope!, "Pedro Baena pide licencia en Porhábita.", "t-ga");

    for (const state of ["sent_back", "withdrawn"] as const) {
      it(`leaves out a sibling ${state.replace("_", " ")} since the group ruling`, async () => {
        const db = database();
        const all = { ...both, appliesTo: "all" };
        seedTask(db, "t-ga", one(A), all, { kind: "records.name-form" });
        seedTask(db, "t-gb", one(B), all, { kind: "records.name-form", state, outcome: state === "sent_back" ? "sent_back" : null });
        db.exec(`UPDATE query_tasks SET group_key = 'vaena', ruled_with = '["t-ga","t-gb"]'`);
        const { report } = await run(db, [{ ...toB, task: "t-ga" }]);
        expect(reasons(report)).toBe(`${FILE} line 2: task t-ga does not apply its name form to scope_content of this record`);
      });
    }

    it("leaves out a sibling whose ruled_with is no longer the group's", async () => {
      const db = database();
      const all = { ...both, appliesTo: "all" };
      seedTask(db, "t-ga", one(A), all, { kind: "records.name-form" });
      seedTask(db, "t-gb", one(B), all, { kind: "records.name-form" });
      db.exec(`UPDATE query_tasks SET group_key = 'vaena'`);
      db.exec(`UPDATE query_tasks SET ruled_with = '["t-ga","t-gb"]' WHERE task_id = 't-ga'`);
      const { report } = await run(db, [toB]);
      expect(reasons(report)).toBe(`${FILE} line 2: task t-ga does not apply its name form to scope_content of this record`);
    });

    it("still carries out an explicit ruling on its own record when a sibling was ruled again differently", async () => {
      const db = database();
      seedTask(db, "t-ga", one(A), both, { kind: "records.name-form" });
      seedTask(db, "t-gb", one(B), { ...both, form: "Bayena" }, { kind: "records.name-form", state: "in_review", outcome: null });
      db.exec(`UPDATE query_tasks SET group_key = 'vaena'`);
      db.exec(`UPDATE query_tasks SET ruled_with = '["t-ga","t-gb"]' WHERE task_id = 't-ga'`);
      const { report } = await run(db, [toA]);
      expect(reasons(report)).toBe("");
    });
  });

  it("refuses a task it cannot cite, and an apply writes nothing", async () => {
    const db = database();
    seedTask(db, "t-review", readingOf(A, "Pedro Vaena"), keepRuling, { state: "in_review", outcome: null });
    seedTask(db, "t-back", readingOf(A, "Pedro Vaena"), keepRuling, { state: "sent_back", outcome: "sent_back" });
    seedTask(db, "t-other", readingOf(A, "Pedro Vaena"), keepRuling, { tenant: "t-2" });
    seedTask(db, "t-desc", null, null, { kind: "cataloguing.description" });
    seedTask(db, "t-auth", { targets: [{ recordType: "entity", id: "e-1", referenceCode: "ne-1", field: "display_name", currentValue: "Vaena" }] }, { outcome: "read-as", text: "Baena" }, { kind: "authorities.reading" });
    const { report } = await run(db, [
      update(A, "scope_content", A.scope!, kept, "t-none"),
      update(A, "scope_content", A.scope!, kept, "t-review"),
      update(A, "scope_content", A.scope!, kept, "t-back"),
      update(A, "scope_content", A.scope!, kept, "t-other"),
      update(A, "scope_content", A.scope!, kept, "t-desc"),
      update(A, "scope_content", A.scope!, kept, "t-auth"),
    ], { apply: true });
    const text = reasons(report);
    expect(text).toContain(`${FILE} line 2: task t-none is not a task of this workspace`);
    expect(text).toContain(`${FILE} line 3: task t-review is in review, not done`);
    expect(text).toContain(`${FILE} line 4: task t-back is sent back, not done`);
    expect(text).toContain(`${FILE} line 5: task t-other is not a task of this workspace`);
    expect(text).toContain(`${FILE} line 6: task t-desc is not a reading or name-form query`);
    expect(text).toContain(`${FILE} line 7: task t-auth is a query on people or places`);
    expect(report.outcome).toBe("refused");
    expect(all(db, "SELECT count(*) AS n FROM changelog")[0].n).toBe(0);
    expect(all(db, `SELECT scope_content FROM descriptions WHERE id = '${A.id}'`)[0].scope_content).toBe(A.scope);
  });

  it("refuses a row that is not an update-field, a field the query does not name, and a value the ruling does not give", async () => {
    const db = database();
    seedTask(db, "t-read", readingOf(A, "Pedro Vaena"), keepRuling);
    const { report } = await run(db, [
      { op: "add-former-code", reference_code: B.code, former_code: "co-old-001", task: "t-read" },
      update(A, "title", A.title, "Carta de Pedro Vaena [?] al cabildo", "t-read"),
      update(C, "title", C.title, "Testamento de Ana", "t-read"),
    ]);
    const text = reasons(report);
    expect(text).toContain(`${FILE} line 2: a add-former-code row cannot carry out a ruling: only update-field rows cite a task`);
    expect(text).toContain(`${FILE} line 3: task t-read does not rule on title of this record`);
    expect(text).toContain(`${FILE} line 4: task t-read rules on another record`);
    const db2 = database();
    seedTask(db2, "t-read", readingOf(A, "Pedro Vaena"), keepRuling);
    const off = await run(db2, [update(A, "scope_content", A.scope!, "Pedro Vaena pide licencia.", "t-read")]);
    expect(reasons(off.report)).toMatch(/line 2: scope_content is .*; task t-read replaces the passage "Pedro Vaena" with "Pedro Vaena \[\?\]"/);
  });
});

describe("a file whose task cells are empty", () => {
  it("plans and applies as before, its changelog row citing nothing", async () => {
    const db = database();
    const { report } = await run(db, [update(A, "title", A.title, "Carta de Pedro Baena al cabildo", "")], { apply: true });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(report.decisions).toEqual([]);
    expect(all(db, "SELECT record_id, cited_task_id FROM changelog")).toEqual([{ record_id: A.id, cited_task_id: null }]);
    expect(all(db, `SELECT title FROM descriptions WHERE id = '${A.id}'`)[0].title).toBe("Carta de Pedro Baena al cabildo");
  });
});

describe("a name form in a change file, as on the query's page", () => {
  const cited = (field: string, form: string, variants: string[]): CitedTask => ({
    id: "t-form", tenantId: "t", taskKind: "authorities.name-form", kind: "name-form", state: "done", reviewOutcome: "approved", ruling: "name-form",
    payload: { targets: [{ recordType: "entity", id: "e-1", referenceCode: "ne-1", field, currentValue: "" }], evidence: {} } as any,
    rulingPayload: { outcome: "name-form", form, variants, appliesTo: "all" } as any,
  });
  const problems = (d: CitedTask, field: string, before: string, after: string) =>
    checkNameForm(d, { target: { recordType: "entity", id: "e-1" }, fields: [{ field, before, after }], note: "" }, { nfc: true }).problems;

  it("refuses a row whose result a second application would change", () => {
    expect(problems(cited("display_name", "a b a", ["x", "b a"]), "display_name", "a b x", "a b a b a")).toEqual([
      "the variants of task t-form overlap in display_name: correct this field by hand, in a row that cites no task",
    ]);
  });

  it("refuses a row in which a variant takes part of the approved form", () => {
    expect(problems(cited("display_name", "Juan Pérez", ["Juan Pérez de Juan"]), "display_name", "Juan Pérez de Juan Pérez", "Juan Pérez Pérez")).toHaveLength(1);
  });

  it("reads the items of a list of variants as text", () => {
    const d = cited("name_variants", 'Juan "el Mozo"', ["Juan Moso", 'Pedro "el Moso"']);
    expect(problems(d, "name_variants", '["Pedro \\"el Moso\\"","Otro"]', '["Juan \\"el Mozo\\"", "Otro"]')).toEqual([]);
    expect(problems(d, "name_variants", '["Juan Moso"]', '["Juan Moso"]')).toHaveLength(1);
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

  it("leaves a value already in the form as it is, when a variant is part of the form", () => {
    expect(applyNameForm("Lope Díaz de Armendáriz", ["Lope Díaz", "Díaz"], "Lope Díaz de Armendáriz")).toBe("Lope Díaz de Armendáriz");
    expect(applyNameForm("Lope Díaz y Lope Díaz de Armendáriz", ["Lope Díaz"], "Lope Díaz de Armendáriz")).toBe("Lope Díaz de Armendáriz y Lope Díaz de Armendáriz");
  });
});

// @version v0.12.0
