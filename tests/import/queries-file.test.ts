/**
 * Tests — filing a list of reading queries as tasks
 *
 * This suite pins `fisqua queries file` (`scripts/lib/queries-cli/file.ts`)
 * against an in-memory `node:sqlite` database whose tables are made from
 * the app's schema, read through the run's reads and written by applying
 * the SQL each batch renders. It pins that:
 *
 *   - a dry run checks every query and writes nothing;
 *   - an apply files each query as a `records.reading` task in the
 *     backlog of the project named, Fisqua (bot) its filer, with its
 *     payload, its group key and its covered record;
 *   - a query whose value has changed since it was read is refused with
 *     the field's current text, and one that is not a reading is
 *     refused; the others are filed;
 *   - the crops are checked by the crop check (a stub here) and stored
 *     as it returns them; a crop it refuses refuses that query;
 *   - the queries are written at most ten to a batch;
 *   - a project that does not exist, and an actor who is not the
 *     workspace's admin or records admin, stop the run.
 *
 * Every code and value is synthetic. No manifest is read and nothing
 * reaches D1.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { BATCH, QueriesStop, parseQueriesArgs, queriesReportMarkdown, runQueriesFile, type QueriesFileArgs } from "../../scripts/lib/queries-cli/file";
import type { CropCheck } from "../../app/lib/iiif-crops.server";
import { d1Read } from "./d1-limits";

const TENANT = "t-1";
const PROJECT = "AHT legajos 10–21: readings";
const SCOPE = "Declaran unos testigos, entre ellos Francisco de Barrajas y un vecino de Santa Fe.";

const literal = (v: unknown) => (typeof v === "boolean" ? (v ? "1" : "0") : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** `CREATE TABLE` for a table of the app's schema: every column, the primary key, the defaults; no other constraint. */
function ddl(table: any): string {
  const cols = Object.values(getTableColumns(table)).map((c) => {
    const col = c as unknown as { name: string; columnType: string; primary: boolean; hasDefault: boolean; default: unknown };
    const type = col.columnType === "SQLiteText" ? "TEXT" : "INTEGER";
    const dflt = col.hasDefault && col.default !== undefined && typeof col.default !== "object" ? ` DEFAULT ${literal(col.default)}` : "";
    return `${col.name} ${type}${col.primary ? " PRIMARY KEY" : ""}${dflt}`;
  });
  return `CREATE TABLE ${getTableName(table)} (${cols.join(", ")});`;
}

function database(opts: { recordsAdmin?: boolean } = {}): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const t of [schema.federations, schema.tenants, schema.users, schema.projects, schema.descriptions, schema.volumes, schema.volumePages, schema.volumePageChanges, schema.entries, schema.pipelinePublications, schema.captureDeliveries, schema.pipelineVolumes, schema.preservationObjects, schema.tasks, schema.taskRecords, schema.taskEvents, schema.queryTasks]) {
    db.exec(ddl(t));
  }
  db.exec(`INSERT INTO federations (id, slug, name, status, lead_tenant_id, created_at) VALUES ('fed-1', 'fed', 'Fed', 'active', '${TENANT}', 1)`);
  db.exec(`INSERT INTO tenants (id, slug, name, federation_id, descriptive_standard, kind, crowdsourcing_enabled, created_at, updated_at) VALUES ('${TENANT}', 'test', 'Test', 'fed-1', 'isadg', 'tenant', 1, 1, 1)`);
  db.exec(`INSERT INTO users (id, tenant_id, email, name, is_admin, is_records_admin, created_at, updated_at) VALUES ('u-op', '${TENANT}', 'op@example.test', 'Operator', 0, ${opts.recordsAdmin === false ? 0 : 1}, 1, 1)`);
  db.exec(`INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('p-aht', '${TENANT}', '${PROJECT}', 'u-op', 1, 1)`);
  const d = db.prepare("INSERT INTO descriptions (id, tenant_id, repository_id, reference_code, description_level, title, scope_content, created_at, updated_at) VALUES (?, ?, 'r-1', ?, 'item', ?, ?, 1, 1)");
  for (let i = 1; i <= 12; i++) d.run(`d-${i}`, TENANT, `co-test-011-d${String(i).padStart(3, "0")}`, `Expediente ${i}`, SCOPE);
  return db;
}

const query = (i: number, over: Record<string, unknown> = {}) => ({
  kind: "reading",
  targets: [{ recordType: "description", id: `d-${i}`, referenceCode: `co-test-011-d${String(i).padStart(3, "0")}`, field: "scope_content", passage: "Francisco de Barrajas", currentValue: SCOPE }],
  evidence: { htr: [{ canvasId: "https://iiif.example.test/c/67", imageNumber: 67, lines: { from: 8, to: 8 }, text: "fran.co de barajas" }] },
  filerReading: "fran.co de barajas (img 67)",
  groupKey: "aht-011-image-check",
  recommendation: { ruling: "keep-uncertain", text: "Francisco de Barrajas [?]", note: "Either spelling fits." },
  ...over,
});

const crop = {
  manifestUrl: "https://iiif.example.test/m/manifest.json",
  canvasId: "https://iiif.example.test/m/canvas/67",
  imageServiceId: "https://iiif.example.test/img_0067",
  serviceVersion: 3,
  region: { x: 10, y: 20, w: 300, h: 40 },
  label: "Image 67, line 8",
};

const stub: CropCheck = async (crops) => ({
  problems: crops.some((c) => c.region.w > 5000) ? [`crop "${crops[0].label}": region runs past the image`] : [],
  crops: crops.map((c) => ({ ...c, level: 0 as const, imageSize: { width: 3100, height: 4100 }, tiles: [] })),
  notes: [],
});

const ARGS: QueriesFileArgs = { file: "queries-010-021.json", project: PROJECT, target: "staging", tenant: "test", actorEmail: "op@example.test", apply: false, confirmProduction: false };

async function run(db: DatabaseSync, raw: unknown, over: Partial<QueriesFileArgs> = {}) {
  const batches: number[] = [];
  const report = await runQueriesFile(raw, { ...ARGS, ...over }, {
    rows: async (sql) => d1Read(db, sql),
    cropCheck: stub,
    now: () => 1_765_000_000_000,
    applyStatements: (statements) => {
      batches.push(statements.length);
      db.exec("BEGIN");
      try {
        for (const s of statements) db.exec(s);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  });
  return { report, batches };
}

const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Array<Record<string, any>>;

describe("fisqua queries file", () => {
  it("reads its arguments", () => {
    expect(parseQueriesArgs(["queries", "file", "q.json", "--project", PROJECT, "--target", "staging", "--tenant", "test", "--actor-email", "op@example.test", "--apply"])).toMatchObject({
      file: "q.json", project: PROJECT, target: "staging", apply: true,
    });
    expect(() => parseQueriesArgs(["queries", "file", "q.json", "--target", "staging", "--tenant", "test", "--actor-email", "x"])).toThrow(/--project/);
  });

  it("keeps each statement within D1's limit for a query that cites many long addresses", async () => {
    const db = database();
    const htr = Array.from({ length: 30 }, (_, i) => ({ canvasId: `https://iiif.example.test/${i}/${"a".repeat(1800)}/canvas/1`, imageNumber: 1, lines: { from: 1, to: 1 }, text: "x" }));
    const sizes: number[] = [];
    await runQueriesFile([query(1, { evidence: { htr } })], { ...ARGS, apply: true }, {
      rows: async (sql) => d1Read(db, sql),
      cropCheck: stub,
      now: () => 1_765_000_000_000,
      applyStatements: (statements) => void sizes.push(...statements.map((s) => new TextEncoder().encode(s).length)),
    });
    expect(Math.max(...sizes)).toBeGreaterThan(50_000);
    expect(Math.max(...sizes)).toBeLessThan(100_000);
  });

  it("checks every query in a dry run and writes nothing", async () => {
    const db = database();
    const { report, batches } = await run(db, [query(1), query(2)]);
    expect(report.outcome).toBe("dry run");
    expect(report.lines.map((l) => l.status)).toEqual(["to file", "to file"]);
    expect(batches).toEqual([]);
    expect(all(db, "SELECT count(*) AS n FROM tasks")[0].n).toBe(0);
  });

  it("files each query as a reading task in the project's backlog, Fisqua (bot) its filer", async () => {
    const db = database();
    const { report } = await run(db, [query(1), query(2, { evidence: { crops: [crop] } })], { apply: true });
    expect(report.outcome).toBe("filed");
    const tasks = all(db, "SELECT id, kind, state, project_id, subject_type, subject_id, origin_kind, origin_label, origin_user_id FROM tasks ORDER BY subject_id");
    expect(tasks.map(({ id: _id, ...t }) => t)).toEqual([
      { kind: "records.reading", state: "backlog", project_id: "p-aht", subject_type: "description", subject_id: "d-1", origin_kind: "program", origin_label: "Fisqua (bot)", origin_user_id: "u-op" },
      { kind: "records.reading", state: "backlog", project_id: "p-aht", subject_type: "description", subject_id: "d-2", origin_kind: "program", origin_label: "Fisqua (bot)", origin_user_id: "u-op" },
    ]);
    const rows = all(db, "SELECT q.group_key, q.payload, r.record_id FROM query_tasks q JOIN task_records r ON r.task_id = q.task_id ORDER BY r.record_id");
    expect(rows.map((r) => [r.group_key, r.record_id])).toEqual([["aht-011-image-check", "d-1"], ["aht-011-image-check", "d-2"]]);
    expect(JSON.parse(rows[1].payload).evidence.crops[0]).toMatchObject({ level: 0, imageSize: { width: 3100, height: 4100 } });
    expect(all(db, "SELECT event, actor_label FROM task_events").map((e) => [e.event, e.actor_label])).toEqual([["filed", "Fisqua (bot)"], ["filed", "Fisqua (bot)"]]);
    expect(queriesReportMarkdown(report, ARGS)).toContain("| 1 | co-test-011-d001 | scope_content | filed |");
  });

  it("refuses a query whose value has changed, with the current text, one that is not a reading, and one whose crop is refused", async () => {
    const db = database();
    db.exec("UPDATE descriptions SET scope_content = 'Otro texto de Francisco de Barrajas' WHERE id = 'd-2'");
    const { report } = await run(db, [query(1), query(2), { ...query(3), kind: "name-form" }, query(4, { evidence: { crops: [{ ...crop, region: { x: 0, y: 0, w: 9000, h: 10 } }] } })], { apply: true });
    expect(report.lines.map((l) => [l.index, l.status])).toEqual([[1, "filed"], [2, "refused"], [3, "refused"], [4, "refused"]]);
    expect(report.lines[1]).toMatchObject({ currentValue: "Otro texto de Francisco de Barrajas" });
    expect(report.lines[1].reason).toMatch(/^value_changed/);
    expect(report.lines[2].reason).toMatch(/not a reading/);
    expect(report.lines[3].reason).toMatch(/^crops: .*runs past the image/);
    expect(all(db, "SELECT subject_id FROM tasks")).toEqual([{ subject_id: "d-1" }]);
  });

  it("writes at most ten queries to a batch", async () => {
    const db = database();
    const { report, batches } = await run(db, Array.from({ length: 12 }, (_, i) => query(i + 1)), { apply: true });
    expect(BATCH).toBe(10);
    expect(report.batches).toBe(2);
    expect(batches).toHaveLength(2);
    expect(all(db, "SELECT count(*) AS n FROM tasks")[0].n).toBe(12);
  });

  it("stops without the project, and for an actor who is neither the workspace's admin nor its records admin", async () => {
    await expect(run(database(), [query(1)], { project: "No such project" })).rejects.toThrow(QueriesStop);
    await expect(run(database({ recordsAdmin: false }), [query(1)])).rejects.toThrow(/may not work in records|neither the workspace's admin nor its records admin/);
  });
});

// @version v0.12.0
