/**
 * Tests — links between related descriptions in the command line's descriptions
 *
 * This suite pins the `add-description-link` and `drop-description-link`
 * operations of the descriptions change file
 * (`scripts/lib/descriptions-cli/description-links.ts`), driven end to
 * end against an in-memory `node:sqlite` database holding every column
 * of `descriptions` (`./descriptions-cli-schema.ts`), the pair table with
 * its CHECK and unique index, and the changelog; the SQL file is applied
 * as one unit, as `wrangler d1 execute --file` applies it. It pins that:
 *
 *   - an add stores the pair once, lower id first, with one `link` row
 *     against the description of `reference_code`, under an id made from
 *     the tenant, the file and the pair, and moves no version; a rerun
 *     finds every row done and writes nothing;
 *   - a drop deletes the pair with one `unlink` row; a rerun finds it
 *     done;
 *   - a code not in the tenant, the same code twice in a row, a pair
 *     named twice in one file, and a description the file creates or
 *     deletes are refused;
 *   - an add of a pair someone already linked is `already linked`, and
 *     does not make the rest of the file read as applied before; if that
 *     pair is removed between the plan and the apply, or a pair found
 *     already unlinked is linked, or a description such a row names is
 *     deleted or replaced under its code, nothing lands;
 *   - a file with some rows done by it and some pending is refused whole
 *     with the existing message;
 *   - the reviewer columns, with accents and curly quotes, are accepted
 *     and never written.
 *
 * Nothing here reaches D1. Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { parseDescriptionChangeFile } from "../../scripts/lib/descriptions-cli/change-file";
import { runDescriptions, type DescriptionsReport } from "../../scripts/lib/descriptions-cli/run";
import { descriptionLinkId, descriptionLinkJournalId } from "../../scripts/lib/descriptions-cli/description-links";
import { descriptionsDdl } from "./descriptions-cli-schema";
import { d1Read } from "./d1-limits";
import { commentsDdl } from "./task-tables";

const D1_LIMITS = { limits: { exprDepth: 100 } } as unknown as ConstructorParameters<typeof DatabaseSync>[1];
const TENANT = "t-1";
const FILE = "related-descriptions-test.csv";
const NOW = 1_763_200_000_000;
const OLD = 1_700_000_000_000;
const REPO = "a1a1a1a1-0000-4000-8000-000000000001";

const DDL = `
CREATE TABLE federations (id TEXT PRIMARY KEY, slug TEXT, manifest_base_url TEXT, manifest_bucket TEXT,
  hosting_statement_es TEXT, hosting_statement_en TEXT);
CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, federation_id TEXT, disabled_at INTEGER, descriptive_standard TEXT,
  public_site_url TEXT, public_site_name TEXT, provider_name TEXT, provider_url TEXT, mets_base_url TEXT);
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, tenant_id TEXT, is_admin INTEGER DEFAULT 0, is_super_admin INTEGER DEFAULT 0,
  is_records_admin INTEGER DEFAULT 0, is_authorities_admin INTEGER DEFAULT 0, is_imports_admin INTEGER DEFAULT 0,
  is_digitization_admin INTEGER DEFAULT 0);
CREATE TABLE repositories (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, city TEXT, region TEXT,
  country TEXT, country_code TEXT, manifest_rights TEXT, credit_statement_es TEXT, credit_statement_en TEXT, attribution_en TEXT,
  attribution_es TEXT);
${descriptionsDdl()}
CREATE TABLE drafts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL,
  snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
  diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL DEFAULT 'update', created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT, task_id TEXT, reviewed_by TEXT, cited_task_id TEXT);
CREATE TABLE description_entities (id TEXT PRIMARY KEY, description_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE, entity_id TEXT,
  role TEXT NOT NULL DEFAULT 'creator', role_note TEXT, role_raw TEXT, sequence INTEGER NOT NULL DEFAULT 0, honorific TEXT, name_as_recorded TEXT,
  created_at INTEGER NOT NULL DEFAULT 0, related_to TEXT, relation_certainty TEXT, attributes TEXT NOT NULL DEFAULT '{}', attribution_certainty TEXT);
CREATE TABLE description_places (id TEXT PRIMARY KEY, description_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE, place_id TEXT,
  role TEXT NOT NULL DEFAULT 'mentioned', role_note TEXT, role_raw TEXT, created_at INTEGER NOT NULL DEFAULT 0, attribution_certainty TEXT);
CREATE TABLE description_links (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, description_a_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE,
  description_b_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE, created_by TEXT, created_at INTEGER NOT NULL, CHECK (description_a_id < description_b_id));
CREATE UNIQUE INDEX description_links_pair_idx ON description_links(description_a_id, description_b_id);
CREATE TABLE pipeline_volumes (id TEXT PRIMARY KEY, description_id TEXT, recipe_scope_description_id TEXT);
CREATE TABLE pipeline_recipe_declarations (id TEXT PRIMARY KEY, scope_description_id TEXT);
${commentsDdl(["descriptions"])}
CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT, state TEXT, volume_description_id TEXT);
CREATE TABLE task_records (task_id TEXT, record_type TEXT, record_id TEXT, access TEXT, description_id TEXT);
CREATE TABLE query_tasks (task_id TEXT PRIMARY KEY);
CREATE TABLE volumes (id TEXT PRIMARY KEY, description_id TEXT);
CREATE TABLE preservation_objects (id TEXT PRIMARY KEY, description_id TEXT);
CREATE TABLE entries (id TEXT PRIMARY KEY, promoted_description_id TEXT);
`;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
interface Seed { [column: string]: string | number | null }
const F: Seed = { id: uuid(1), reference_code: "co-acc", description_level: "fonds", title: "Archivo", parent_id: null, depth: 0, child_count: 4, position: 0 };
// Ids and codes in opposite orders: the stored pair is by id, whatever order the row names it in.
const item = (k: number, id: number): Seed => ({
  id: uuid(id), reference_code: `co-acc-${k}`, description_level: "item", title: `Expediente ${k}`, parent_id: F.id, depth: 1, child_count: 0, position: k,
});
const D1 = item(1, 90);
const D2 = item(2, 80);
const D3 = item(3, 70);
const D4 = item(4, 60);

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:", D1_LIMITS);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(DDL);
  db.exec("INSERT INTO federations (id, slug) VALUES ('fed-1', 'fed')");
  db.exec(`INSERT INTO tenants (id, slug, federation_id, descriptive_standard) VALUES ('${TENANT}', 'neogranadina', 'fed-1', 'isadg'), ('t-2', 'other', 'fed-1', 'isadg');`);
  db.exec(`INSERT INTO users (id, email, name, tenant_id, is_admin) VALUES ('user_001', 'admin@example.org', 'Admin', '${TENANT}', 1);`);
  db.prepare("INSERT INTO repositories (id, tenant_id, code, name) VALUES (?, ?, 'ACC', 'Archivo Central del Cauca')").run(REPO, TENANT);
  for (const s of [F, D1, D2, D3, D4, { ...item(5, 50), tenant_id: "t-2", parent_id: null }]) {
    const r: Seed = { tenant_id: TENANT, repository_id: REPO, updated_at: OLD, created_at: 1, is_published: 1, root_description_id: F.id, ...s };
    const cols = Object.keys(r);
    db.prepare(`INSERT INTO descriptions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c]));
  }
  return db;
}

const HEADER = ["op", "reference_code", "related_code", "changelog_note", "flag", "source_text", "title_a", "title_b", "evidence"];
type Cells = Record<string, string>;
const csvOf = (header: string[], rows: Cells[]) =>
  [header.join(","), ...rows.map((r) => header.map((h) => {
    const v = r[h] ?? "";
    return /[",\n\r]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(","))].join("\n") + "\n";
const add = (a: Seed, b: Seed, over: Cells = {}): Cells => ({
  op: "add-description-link", reference_code: String(a.reference_code), related_code: String(b.reference_code), changelog_note: "Relacionados.",
  flag: "shared-person", source_text: "Véase “Sig. 9052”", title_a: String(a.title), title_b: String(b.title), evidence: "Juan Pérez — en ambos", ...over,
});
const drop = (a: Seed, b: Seed): Cells => ({ op: "drop-description-link", reference_code: String(a.reference_code), related_code: String(b.reference_code) });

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

async function run(
  db: DatabaseSync,
  rows: Cells[],
  opts: { apply?: boolean; file?: string; header?: string[]; beforeApply?: () => void } = {},
) {
  const written = new Map<string, string>();
  const applied: string[][] = [];
  const name = opts.file ?? FILE;
  const report = await runDescriptions(
    { file: name, rows: parseDescriptionChangeFile(csvOf(opts.header ?? HEADER, rows), name) },
    { target: "staging", tenant: "neogranadina", actorEmail: "admin@example.org", apply: opts.apply ?? false, confirmProduction: false },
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
        opts.beforeApply?.();
        applied.push(statements);
        applyAsOneUnit(db, statements);
      },
      now: () => NOW,
    },
    () => {},
  );
  return { report, written, applied };
}

const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Array<Record<string, any>>;
const reasons = (r: DescriptionsReport) => r.refusals.map((f) => `${f.ref}: ${f.reason}`).join("\n");
const statuses = (r: DescriptionsReport) => r.rows.map((x) => x.status);
const snapshot = (db: DatabaseSync) =>
  JSON.stringify([all(db, "SELECT * FROM descriptions ORDER BY id"), all(db, "SELECT * FROM changelog ORDER BY id"), all(db, "SELECT * FROM description_links ORDER BY id")]);
const pair = (x: Seed, y: Seed) => [String(x.id), String(y.id)].sort() as [string, string];

describe("add-description-link", () => {
  it("stores the pair once, lower id first, with a link row against reference_code's description, and moves no version", async () => {
    const db = database();
    const versions = all(db, "SELECT id, updated_at FROM descriptions ORDER BY id");
    const { report } = await run(db, [add(D3, D1), add(D2, D4)], { apply: true });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(statuses(report)).toEqual(["link", "link"]);
    expect(report.totals.link).toBe(2);
    const [a, b] = pair(D3, D1);
    const links = all(db, "SELECT * FROM description_links ORDER BY description_a_id");
    expect(links).toHaveLength(2);
    const first = links.find((l) => l.description_a_id === a)!;
    expect(first).toEqual({
      id: await descriptionLinkId(TENANT, FILE, a, b), tenant_id: TENANT, description_a_id: a, description_b_id: b, created_by: "user_001", created_at: NOW,
    });
    const journal = all(db, "SELECT * FROM changelog ORDER BY rowid");
    expect(journal).toHaveLength(2);
    expect(journal[0]).toMatchObject({
      id: await descriptionLinkJournalId(TENANT, FILE, a, b), record_id: D3.id, record_type: "description", kind: "link", user_id: "user_001",
      note: "Relacionados.", run_id: null, created_at: NOW,
    });
    expect(JSON.parse(journal[0].diff)).toEqual({ id: first.id, tenantId: TENANT, descriptionAId: a, descriptionBId: b, createdBy: "user_001", createdAt: NOW });
    expect(all(db, "SELECT id, updated_at FROM descriptions ORDER BY id")).toEqual(versions);
    // The reviewer columns are never written.
    expect(JSON.stringify(all(db, "SELECT * FROM changelog"))).not.toMatch(/Sig\. 9052|shared-person|Pérez/);

    // Run again: every row done, nothing written.
    const before = snapshot(db);
    const again = await run(db, [add(D3, D1), add(D2, D4)], { apply: true });
    expect(reasons(again.report)).toBe("");
    expect(statuses(again.report)).toEqual(["already linked", "already linked"]);
    expect(again.report.outcome).toBe("nothing to write");
    expect(snapshot(db)).toBe(before);
  });

  it("refuses a code not in the tenant, the same code twice, a pair named twice, and a description the file creates or deletes", async () => {
    const db = database();
    const rows: Cells[] = [
      add(D1, { reference_code: "co-acc-5", title: "Ajeno" }),
      add(D1, D1),
      add(D1, D2),
      add(D2, D1),
      { op: "add-description-link", reference_code: "", related_code: String(D2.reference_code) },
      { op: "add-description-link", reference_code: String(D1.reference_code), related_code: "co-acc-404" },
    ];
    const { report } = await run(db, rows);
    expect(report.outcome).toBe("refused");
    expect(reasons(report)).toBe([
      `${FILE} line 2: no description of neogranadina has the reference code co-acc-5`,
      `${FILE} line 3: co-acc-1 is named as its own related description`,
      `${FILE} line 5: the pair co-acc-2 and co-acc-1 is named again (line 4)`,
      `${FILE} line 6: reference_code is blank`,
      `${FILE} line 7: no description of neogranadina has the reference code co-acc-404`,
    ].join("\n"));
    const header = [...HEADER, "merged_into", "parent_code", "description_level", "title", "is_published"];
    const mixed = await run(db, [
      { op: "delete-description", reference_code: String(D4.reference_code), merged_into: String(D3.reference_code) },
      add(D1, D4),
      { op: "create-description", reference_code: "co-acc-9", parent_code: String(F.reference_code), description_level: "item", title: "Nuevo", is_published: "1" },
      add(D1, { reference_code: "co-acc-9", title: "Nuevo" }),
    ], { header });
    expect(reasons(mixed.report)).toContain(`${FILE} line 3: co-acc-4 is deleted by line 2`);
    expect(reasons(mixed.report)).toContain(`${FILE} line 5: co-acc-9 is created by line 4; link it in another file`);
    expect(all(db, "SELECT * FROM description_links")).toEqual([]);
  });

  it("reads a pair linked by hand as already linked, and still writes the rest of the file", async () => {
    const db = database();
    const [a, b] = pair(D1, D2);
    db.exec(`INSERT INTO description_links (id, tenant_id, description_a_id, description_b_id, created_by, created_at) VALUES ('dl-hand', '${TENANT}', '${a}', '${b}', NULL, 5)`);
    const { report } = await run(db, [add(D1, D2), add(D3, D4)], { apply: true });
    expect(reasons(report)).toBe("");
    expect(statuses(report)).toEqual(["already linked", "link"]);
    expect(report.outcome).toBe("verified");
    expect(all(db, "SELECT count(*) AS n FROM description_links")[0].n).toBe(2);
  });

  it("lands nothing when a pair found already linked is removed between the plan and the apply", async () => {
    const db = database();
    const [a, b] = pair(D1, D2);
    db.exec(`INSERT INTO description_links (id, tenant_id, description_a_id, description_b_id, created_by, created_at) VALUES ('dl-hand', '${TENANT}', '${a}', '${b}', NULL, 5)`);
    await expect(run(db, [add(D1, D2), add(D3, D4)], { apply: true, beforeApply: () => db.exec("DELETE FROM description_links") }))
      .rejects.toThrow();
    expect(all(db, "SELECT * FROM description_links")).toEqual([]);
    expect(all(db, "SELECT * FROM changelog")).toEqual([]);
  });

  it("lands nothing when a pair found already unlinked is linked between the plan and the apply", async () => {
    const db = database();
    const [a, b] = pair(D1, D2);
    const linkIt = () =>
      db.exec(`INSERT INTO description_links (id, tenant_id, description_a_id, description_b_id, created_by, created_at) VALUES ('dl-hand', '${TENANT}', '${a}', '${b}', NULL, 5)`);
    await expect(run(db, [drop(D1, D2), add(D3, D4)], { apply: true, beforeApply: linkIt })).rejects.toThrow();
    expect(all(db, "SELECT id FROM description_links")).toEqual([{ id: "dl-hand" }]);
    expect(all(db, "SELECT * FROM changelog")).toEqual([]);
  });

  it("lands nothing when a description an already-satisfied row names is deleted or replaced between the plan and the apply", async () => {
    for (const change of ["delete", "replace"] as const) {
      const db = database();
      const beforeApply = () => {
        db.exec(`DELETE FROM descriptions WHERE id = '${D2.id}'`);
        if (change === "replace") {
          const r: Seed = { ...D2, id: uuid(81), tenant_id: TENANT, repository_id: REPO, updated_at: OLD, created_at: 1, is_published: 1, root_description_id: F.id };
          const cols = Object.keys(r);
          db.prepare(`INSERT INTO descriptions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c]));
        }
      };
      await expect(run(db, [drop(D1, D2), add(D3, D4)], { apply: true, beforeApply }), change).rejects.toThrow();
      expect(all(db, "SELECT * FROM description_links"), change).toEqual([]);
      expect(all(db, "SELECT * FROM changelog"), change).toEqual([]);
    }
  });

  it("refuses whole a file with some rows done by it and some pending", async () => {
    const db = database();
    await run(db, [add(D1, D2)], { apply: true });
    const { report } = await run(db, [add(D1, D2), add(D3, D4)]);
    expect(report.outcome).toBe("refused");
    expect(reasons(report)).toBe(
      `${FILE}: this file was applied before and has changed since: put new changes in a new file (line 2 is already linked; line 3 would link)`,
    );
  });

  it("refuses an add whose changelog row is there while the pair is not", async () => {
    const db = database();
    await run(db, [add(D1, D2)], { apply: true });
    db.exec("DELETE FROM description_links");
    const { report } = await run(db, [add(D1, D2)]);
    expect(reasons(report)).toMatch(/line 2 was applied before and has changed since: put new changes in a new file \(this file's changelog row for the pair is written, and the pair is not stored\)/);
  });
});

describe("drop-description-link", () => {
  it("deletes the pair with one unlink row against reference_code's description; a rerun finds it done", async () => {
    const db = database();
    await run(db, [add(D1, D2)], { apply: true, file: "first.csv" });
    const stored = all(db, "SELECT * FROM description_links")[0];
    const { report } = await run(db, [drop(D2, D1)], { apply: true });
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("verified");
    expect(statuses(report)).toEqual(["unlink"]);
    expect(all(db, "SELECT * FROM description_links")).toEqual([]);
    const [a, b] = pair(D1, D2);
    const unlink = all(db, "SELECT * FROM changelog WHERE kind = 'unlink'");
    expect(unlink).toHaveLength(1);
    expect(unlink[0]).toMatchObject({ id: await descriptionLinkJournalId(TENANT, FILE, a, b), record_id: D2.id, record_type: "description" });
    expect(JSON.parse(unlink[0].diff)).toEqual({
      id: stored.id, tenantId: TENANT, descriptionAId: a, descriptionBId: b, createdBy: stored.created_by, createdAt: stored.created_at,
    });
    const again = await run(db, [drop(D2, D1)], { apply: true });
    expect(statuses(again.report)).toEqual(["already unlinked"]);
    expect(again.report.outcome).toBe("nothing to write");
  });
});

describe("the columns", () => {
  it("accepts reviewer columns with accents and curly quotes on a link row", async () => {
    const db = database();
    const { report } = await run(db, [add(D1, D2, { source_text: "“Véase además las Sigs. 11166 y 11170”", title_a: "Expediente de doña Inés", title_b: "Petición — señor" })]);
    expect(reasons(report)).toBe("");
    expect(report.outcome).toBe("dry run");
  });

  it("refuses a link row that fills another operation's columns", async () => {
    const db = database();
    const { report } = await run(db, [{ ...add(D1, D2), merged_into: String(D3.reference_code) }], { header: [...HEADER, "merged_into"] });
    expect(reasons(report)).toBe(`${FILE} line 2: a add-description-link row fills only its own columns; this one gives merged_into`);
  });
});

// @version v0.12.0
