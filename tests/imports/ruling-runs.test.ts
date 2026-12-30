/**
 * Tests — applying an approved name form to the records, and undoing it
 *
 * This suite runs the query's page, the run pages and the two Workflows
 * against workerd's D1, from the button to the records:
 *
 *   - the preview: every kind of target, what is left out and why, what
 *     is already in the form, and full counts over long lists;
 *   - the writes: each record as a person's save leaves it, with one
 *     journal row that carries the run, the task and the person;
 *   - a value changed between the preview and the run is not written
 *     over, even when the change lands during the write itself;
 *   - one run of a ruling at a time, for every task of its group;
 *   - a step run twice writes nothing twice;
 *   - the revert restores descriptions, entities, places and links, and
 *     leaves what was edited since, listed;
 *   - shared entities and places are changed only for a steward;
 *   - who opens the page of a run, and who reverts it;
 *   - what is left when something fails: a run in error never goes on,
 *     and can be reverted, or the ruling applied again; a failed revert
 *     lets its run go; a run whose Workflow never started, or stopped,
 *     is discarded;
 *   - records left out whole: read in two versions, with a text too long
 *     for a row, or with a field its reader saw had changed; and by a
 *     revert, a field whose earlier text no longer fits.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { createTestRepository } from "../helpers/repositories";
import { countingD1 } from "../helpers/counting-d1";
import { racingDb } from "../helpers/racing-d1";
import { seedTaskWorld, type TaskWorld } from "../helpers/task-envelope";
import { previewRowsAt, previewRuling, readRulingCover } from "../../app/lib/queries/apply.server";
import { FAIL_STEP, STALLED_MS } from "../../app/lib/import/ruling-runs.server";
import { SEEN_CHANGED } from "../../app/lib/queries/passage";
import { FORM, routeCtx, runWorkflow, seedRuling, VARIANTS, waited, type Started } from "../helpers/ruling-world";
import type { User } from "../../app/context";
import type { QueryTarget } from "../../app/lib/decisions/queries/schemas";
import * as page from "../../app/routes/_auth.tareas.$taskId";
import * as runPage from "../../app/routes/_auth.admin.imports.runs.$runId";
import * as runList from "../../app/routes/_auth.admin.imports.runs";
import * as runReport from "../../app/routes/_auth.admin.imports.runs.$runId.report";
import { loadRecordHistory } from "../../app/lib/record-history.server";
import { drizzle } from "drizzle-orm/d1";

const ORIGIN = "https://neogranadina.fisqua.test";
const rows = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all<Record<string, any>>()).results;
const one = async (sql: string, ...binds: unknown[]) => (await rows(sql, ...binds))[0];
const set = (table: string, id: string, column: string, value: unknown) =>
  env.DB.prepare(`UPDATE ${table} SET ${column} = ?${table === "description_entities" ? "" : ", updated_at = updated_at + 1000"} WHERE id = ?`).bind(value, id).run();
/** What a call answers: its body, or the status it was refused with. */
async function answer(call: Promise<unknown>): Promise<any> {
  try {
    const out = await call;
    return out instanceof Response ? { status: out.status, location: out.headers.get("location"), body: out.status < 300 || out.status >= 400 ? await out.json() : null } : out;
  } catch (e) {
    if (e instanceof Response) return { status: e.status };
    throw e;
  }
}

describe("applying an approved name form", () => {
  let w: TaskWorld;
  let admin: User, recordsAdmin: User, authoritiesAdmin: User, importsAdmin: User;
  let repositoryId: string;
  let started: Started[];
  const cite = { records: 0, codes: 0 };

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    started = [];
    admin = makeUserContext({ id: w.lead.userId, isAdmin: true });
    recordsAdmin = makeUserContext({ id: w.cat.userId, isRecordsAdmin: true, standing: "cataloguer" });
    authoritiesAdmin = makeUserContext({ id: w.cat2.userId, isAuthoritiesAdmin: true, standing: "cataloguer" });
    importsAdmin = makeUserContext({ id: w.rev.userId, isImportsAdmin: true, standing: "reviewer" });
    repositoryId = (await one("SELECT repository_id AS r FROM descriptions WHERE id = ?", w.descId)).r;
  });

  const describes = async (title: string, scopeContent = "Nada") => {
    const code = `co-test-r${++cite.records}`;
    const { id } = await createTestDescription({ repositoryId, referenceCode: code, title, scopeContent });
    return { id, code, target: (field = "title", currentValue = title): QueryTarget => ({ recordType: "description", id, referenceCode: code, field, currentValue }) };
  };
  const person = async (over: { displayName?: string; nameVariants?: string; own?: boolean } = {}) => {
    const e = await createTestEntity({ entityCode: `ne-test${++cite.codes}`, displayName: "Juan Perez", sortName: "Perez, Juan", nameVariants: "[]", ...over });
    if (over.own) await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(T, e.id).run();
    const code = (await one("SELECT entity_code AS c FROM entities WHERE id = ?", e.id)).c as string;
    return { id: e.id, code, target: (field = "display_name"): QueryTarget => ({ recordType: "entity", id: e.id, referenceCode: code, field, currentValue: "x" }) };
  };
  const place = async (own = true) => {
    const p = await createTestPlace({ placeCode: `nl-test${++cite.codes}`, label: "Hacienda de Juan Perez", displayName: "Hacienda de Juan Perez" });
    if (own) await env.DB.prepare("UPDATE places SET tenant_id = ? WHERE id = ?").bind(T, p.id).run();
    const code = (await one("SELECT place_code AS c FROM places WHERE id = ?", p.id)).c as string;
    return { id: p.id, code, target: (field = "label"): QueryTarget => ({ recordType: "place", id: p.id, referenceCode: code, field, currentValue: "x" }) };
  };
  const linkOf = async (d: { id: string; code: string }, e: { id: string; code: string }, name = "Juan Perez, vecino") => {
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO description_entities (id, description_id, entity_id, role, sequence, name_as_recorded, created_at) VALUES (?, ?, ?, 'creator', 0, ?, 1)").bind(id, d.id, e.id, name).run();
    return { id, target: { recordType: "entity-link", referenceCode: d.code, entityCode: e.code, role: "creator", field: "name_as_recorded", currentValue: name } as QueryTarget };
  };
  const rule = (area: "records" | "authorities", targets: QueryTarget[], over: Partial<Parameters<typeof seedRuling>[0]> = {}) =>
    seedRuling({ projectId: w.projectId, by: w.lead.userId, area, targets, ...over });

  const load = (user: User, taskId: string, preview = false) =>
    answer(page.loader({ request: new Request(`${ORIGIN}/tareas/${taskId}${preview ? "?apply=1" : ""}`), context: routeCtx(user, started), params: { taskId } } as any));
  async function press(user: User, taskId: string, shown?: { cover: string; seen: string[] }) {
    const preview = shown ?? (await load(user, taskId, true)).apply.preview;
    const body = new FormData();
    body.set("intent", "apply");
    body.set("cover", preview.cover);
    body.set("seen", JSON.stringify(preview.seen));
    return answer(page.action({ request: new Request(`${ORIGIN}/tareas/${taskId}`, { method: "POST", body }), context: routeCtx(user, started), params: { taskId } } as any) as Promise<unknown>);
  }
  /** Press Apply and run the Workflow; gives the run. */
  async function apply(user: User, taskId: string, opts: Parameters<typeof runWorkflow>[1] = {}) {
    expect(await press(user, taskId)).toMatchObject({ status: 302, location: `/tareas/${taskId}` });
    const start = started[started.length - 1];
    await runWorkflow(start, opts);
    return one("SELECT * FROM stewardship_runs WHERE id = ?", start.params.runId);
  }
  async function askRevert(user: User, runId: string) {
    const body = new FormData();
    body.set("intent", "revert");
    body.set("message", "Undo it");
    return answer(runPage.action({ request: new Request(`${ORIGIN}/admin/imports/runs/${runId}`, { method: "POST", body }), context: routeCtx(user, started), params: { runId } } as any));
  }
  async function revert(user: User, runId: string, opts: Parameters<typeof runWorkflow>[1] = {}) {
    expect(await askRevert(user, runId)).toMatchObject({ status: 302 });
    await Promise.resolve();
    const start = started[started.length - 1];
    expect(start.workflow).toBe("IMPORT_REVERT");
    await runWorkflow(start, opts);
    return one("SELECT * FROM stewardship_runs WHERE id = ?", start.params.runId);
  }
  const openRun = (user: User, runId: string) => answer(runPage.loader({ request: new Request(`${ORIGIN}/admin/imports/runs/${runId}`), context: routeCtx(user, started), params: { runId } } as any));
  const journalOf = (runId: string) => rows("SELECT * FROM changelog WHERE run_id = ? ORDER BY record_type, record_id, kind DESC", runId);

  it("previews every target with its text before and after, and those left out with the reason", async () => {
    const change = await describes("Venta de Juan Perez y J. Pérez");
    const done = await describes(`Venta de ${FORM}`);
    const none = await describes("Venta de otra persona");
    const drafted = await describes("Pleito de Juan Perez");
    const gone = await describes("Carta de Juan Perez");
    const long = await describes("Fecha");
    await env.DB.prepare("UPDATE descriptions SET date_expression = ? WHERE id = ?").bind(`${"a ".repeat(120)}Juan Perez`, long.id).run();
    const taskId = await rule("records", [change, done, none, drafted, gone].map((d) => d.target()).concat(long.target("date_expression")));
    await env.DB.prepare("INSERT INTO drafts (id, tenant_id, record_id, record_type, user_id, snapshot, updated_at) VALUES ('dr', ?, ?, 'description', ?, '{}', 1)").bind(T, drafted.id, w.cat2.userId).run();
    await env.DB.prepare("DELETE FROM descriptions WHERE id = ?").bind(gone.id).run();

    const before = await load(recordsAdmin, taskId);
    expect(before.apply).toMatchObject({ run: null, active: false, offered: true, preview: null });
    const { preview } = (await load(recordsAdmin, taskId, true)).apply;
    expect(preview.records).toBe(1);
    expect(preview.change).toMatchObject({ total: 1, rows: [{ referenceCode: change.code, before: "Venta de Juan Perez y J. Pérez", after: `Venta de ${FORM} y ${FORM}` }] });
    expect(preview.done).toMatchObject({ total: 1, rows: [{ referenceCode: done.code }] });
    expect(preview.left.rows.map((r: any) => [r.referenceCode, r.reason])).toEqual([[none.code, "no_variant"], [drafted.code, "draft"], [gone.code, "gone"], [long.code, "too_long"]]);
    expect(preview.seen.map((s: string) => s !== "")).toEqual([true, false, false, false, false, false]);

    // Someone who works in another area is given nothing, and cannot start it.
    expect((await load(authoritiesAdmin, taskId, true)).apply).toBeNull();
    expect(await press(authoritiesAdmin, taskId, preview)).toMatchObject({ status: 403, body: { ok: false, reason: "not_allowed" } });
    expect(started).toEqual([]);
  });

  it("writes each record as a save on its page would, with one journal row naming the run, the task and the person", async () => {
    const d = await describes("Venta de Juan Perez", "Compra J. Pérez una casa");
    const e = await person({ own: true, nameVariants: '["Juan Perez","Perico"]' });
    const p = await place();
    const l = await linkOf(d, e);
    const inRecords = await rule("records", [d.target(), d.target("scope_content")]);
    const inAuthorities = await rule("authorities", [e.target(), e.target("name_variants"), p.target(), l.target]);
    const was = await one("SELECT updated_at AS v, description_level AS l FROM descriptions WHERE id = ?", d.id);

    const first = await apply(recordsAdmin, inRecords);
    expect(first).toMatchObject({ kind: "bulk", status: "complete", task_id: inRecords, message: FORM, user_id: recordsAdmin.id });
    expect(JSON.parse(first.record_counts)).toEqual({ changed: 1, done: 0, left: 0 });
    const saved = await one("SELECT * FROM descriptions WHERE id = ?", d.id);
    expect(saved).toMatchObject({ title: `Venta de ${FORM}`, scope_content: `Compra ${FORM} una casa`, updated_by: recordsAdmin.id });
    expect(saved.updated_at).toBeGreaterThan(was.v);
    const [row, ...more] = await journalOf(first.id);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ record_id: d.id, record_type: "description", kind: "update", user_id: recordsAdmin.id, cited_task_id: inRecords, task_id: null, created_at: saved.updated_at });
    expect(JSON.parse(row.diff)).toEqual({ title: { old: "Venta de Juan Perez", new: `Venta de ${FORM}` }, scopeContent: { old: "Compra J. Pérez una casa", new: `Compra ${FORM} una casa` } });
    // The search table was kept with it.
    expect(await rows("SELECT rowid FROM descriptions_fts WHERE descriptions_fts MATCH '\"Pérez de Soto\"'")).toHaveLength(1);

    const second = await apply(authoritiesAdmin, inAuthorities);
    expect(JSON.parse(second.record_counts)).toEqual({ changed: 3, done: 0, left: 0 });
    expect(await one("SELECT display_name, name_variants, updated_by FROM entities WHERE id = ?", e.id)).toEqual({ display_name: FORM, name_variants: JSON.stringify([FORM, "Perico"]), updated_by: authoritiesAdmin.id });
    expect(await one("SELECT label, display_name FROM places WHERE id = ?", p.id)).toEqual({ label: `Hacienda de ${FORM}`, display_name: "Hacienda de Juan Perez" });
    expect(await one("SELECT name_as_recorded AS n, role FROM description_entities WHERE id = ?", l.id)).toEqual({ n: `${FORM}, vecino`, role: "creator" });
    const journal = await journalOf(second.id);
    expect(journal.map((j) => [j.record_type, j.kind])).toEqual([["description", "unlink"], ["description", "link"], ["entity", "update"], ["place", "update"]]);
    expect(new Set(journal.map((j) => `${j.user_id} ${j.cited_task_id}`))).toEqual(new Set([`${authoritiesAdmin.id} ${inAuthorities}`]));

    const after = await load(recordsAdmin, inRecords);
    expect(after.apply).toMatchObject({ run: { id: first.id, status: "complete", changed: 1, reverted: false }, offered: false, nothingLeft: true });
  });

  it("tells everyone who opens a query of the group whether its ruling has been applied, and how many fields the run left out", async () => {
    const [a, b] = [await describes("A Juan Perez"), await describes("B Juan Perez")];
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    await rule("records", [a.target()], { id: ids[0], ruledWith: ids });
    await rule("records", [b.target()], { id: ids[1], ruledWith: ids });
    const alone = await rule("records", [a.target()]);
    const applied = async () => Promise.all([load(recordsAdmin, ids[0]), load(authoritiesAdmin, ids[1]), load(recordsAdmin, alone)]).then((all) => all.map((x) => x.applied));
    expect(await applied()).toEqual([false, false, false]);

    // A run that changes nothing does not count.
    const preview = (await load(recordsAdmin, ids[0], true)).apply.preview;
    await set("descriptions", a.id, "extent", "2 folios");
    await set("descriptions", b.id, "extent", "2 folios");
    expect(await press(recordsAdmin, ids[0], preview)).toMatchObject({ status: 302 });
    await runWorkflow(started[0]);
    expect((await load(recordsAdmin, ids[1])).apply.run).toMatchObject({ changed: 0, left: 2 });
    expect(await applied()).toEqual([false, false, false]);

    const run = await apply(recordsAdmin, ids[0]);
    expect((await load(recordsAdmin, ids[1])).apply.run).toMatchObject({ changed: 2, left: 0 });
    expect(await applied()).toEqual([true, true, false]);
    // A later run that changes nothing leaves the ruling applied.
    await env.DB.prepare("INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, record_counts, created_at, task_id) VALUES ('none', ?, 'bulk', 'x', ?, 'complete', ?, ?, ?)")
      .bind(T, admin.id, JSON.stringify({ changed: 0, done: 2, left: 0 }), Date.now() + 1000, ids[1]).run();
    expect(await applied()).toEqual([true, true, false]);
    await revert(recordsAdmin, run.id);
    expect(await applied()).toEqual([false, false, false]);
  });

  it("does not write over a value changed between the preview and the run", async () => {
    const edited = await describes("Venta de Juan Perez");
    const kept = await describes("Pleito de Juan Perez");
    const removed = await describes("Carta de Juan Perez");
    const taskId = await rule("records", [edited.target(), kept.target(), removed.target()]);
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    await set("descriptions", edited.id, "title", "Venta de Juan Perez, corregida");
    await set("descriptions", removed.id, "title", "Carta de nadie");
    await runWorkflow(started[0]);
    expect((await one("SELECT title FROM descriptions WHERE id = ?", edited.id)).title).toBe("Venta de Juan Perez, corregida");
    expect((await one("SELECT title FROM descriptions WHERE id = ?", kept.id)).title).toBe(`Pleito de ${FORM}`);
    const { run, left } = await openRun(recordsAdmin, started[0].params.runId);
    expect(JSON.parse(run.recordCounts)).toEqual({ changed: 1, done: 0, left: 2 });
    expect(left).toMatchObject({ total: 2, rows: [{ referenceCode: edited.code, reason: "changed_since", labelKey: "descriptions_admin:fields.title" }, { referenceCode: removed.code, reason: "changed_since" }] });
    // The one still holding a variant can be changed by another run, from another preview.
    expect((await load(recordsAdmin, taskId)).apply).toMatchObject({ offered: true, run: { changed: 1 } });
  });

  it("does not write over a value changed while the run is writing it", async () => {
    const d = await describes("Venta de Juan Perez");
    const other = await describes("Pleito de Juan Perez");
    const e = await person({ own: true });
    const l = await linkOf(d, e);
    const inRecords = await rule("records", [d.target(), other.target()]);
    const inAuthorities = await rule("authorities", [e.target(), l.target]);
    const first = await apply(recordsAdmin, inRecords, { db: racingDb(async () => void (await set("descriptions", d.id, "title", "Venta de Juan Perez, corregida"))) });
    expect(JSON.parse(first.record_counts)).toEqual({ changed: 1, done: 0, left: 1 });
    expect(await rows("SELECT title FROM descriptions WHERE id IN (?, ?) ORDER BY title", d.id, other.id)).toEqual([{ title: `Pleito de ${FORM}` }, { title: "Venta de Juan Perez, corregida" }]);
    const second = await apply(authoritiesAdmin, inAuthorities, {
      db: racingDb(async () => {
        await set("description_entities", l.id, "name_as_recorded", "Juan Perez, mercader");
        await set("entities", e.id, "display_name", "Juan Perez, mercader");
      }),
    });
    expect(JSON.parse(second.record_counts)).toEqual({ changed: 0, done: 0, left: 2 });
    expect((await one("SELECT name_as_recorded AS n FROM description_entities WHERE id = ?", l.id)).n).toBe("Juan Perez, mercader");
    expect((await one("SELECT display_name AS n FROM entities WHERE id = ?", e.id)).n).toBe("Juan Perez, mercader");
    expect(await journalOf(second.id)).toEqual([]);
  });

  it("refuses a second Apply while a run of the ruling is unfinished, from any task of its group", async () => {
    const [a, b, c] = [await describes("A Juan Perez"), await describes("B Juan Perez"), await describes("C Juan Perez")];
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const one1 = await rule("records", [a.target()], { id: ids[0], ruledWith: ids });
    const two = await rule("records", [b.target()], { id: ids[1], ruledWith: ids });
    await rule("records", [c.target()], { id: ids[2], ruledWith: ids, state: "withdrawn" });
    // The ruling covers the group's done queries, and not the withdrawn one.
    const { preview } = (await load(recordsAdmin, one1, true)).apply;
    expect(preview.change.rows.map((r: any) => r.referenceCode)).toEqual([a.code, b.code]);
    const twos = (await load(recordsAdmin, two, true)).apply.preview;

    const both = await Promise.all([press(recordsAdmin, one1, preview), press(admin, two, twos)]);
    expect(both.map((x) => x.status).sort()).toEqual([302, 409]);
    expect(await press(admin, one1, preview)).toEqual({ status: 409, location: null, body: { ok: false, reason: "running" } });
    expect(await rows("SELECT id FROM stewardship_runs")).toHaveLength(1);
    expect(started).toHaveLength(1);
    expect((await load(recordsAdmin, two)).apply).toMatchObject({ active: true, offered: false, nothingLeft: false, run: { status: "pending" } });

    await runWorkflow(started[0]);
    expect(await rows("SELECT title FROM descriptions WHERE id IN (?, ?, ?) ORDER BY title", a.id, b.id, c.id)).toEqual([{ title: `A ${FORM}` }, { title: `B ${FORM}` }, { title: "C Juan Perez" }]);
    // Once finished, nothing is left; a preview shown before is still answered, and changes nothing.
    expect((await load(recordsAdmin, one1)).apply).toMatchObject({ active: false, offered: false, nothingLeft: true });
    // Nor does an application start while the revert of one is unfinished, or the reverse.
    const runId = started[0].params.runId;
    expect(await askRevert(recordsAdmin, runId)).toMatchObject({ status: 302 });
    expect(await press(recordsAdmin, two, twos)).toMatchObject({ body: { reason: "running" } });
    await runWorkflow(started[1]);
    expect(await press(recordsAdmin, two)).toMatchObject({ status: 302 });
    expect(await askRevert(recordsAdmin, started[1].params.runId)).toEqual({ ok: false, error: "rulingRunning" });
  });

  it("refuses a preview of targets the ruling no longer covers, and one with nothing to change", async () => {
    const [a, b] = [await describes("A Juan Perez"), await describes("B Juan Perez")];
    const alone = await rule("records", [a.target(), b.target()]);
    const { preview } = (await load(recordsAdmin, alone, true)).apply;
    expect(await press(recordsAdmin, alone, { ...preview, cover: "0000" })).toMatchObject({ status: 409, body: { reason: "preview_stale" } });
    expect(await press(recordsAdmin, alone, { ...preview, seen: [preview.seen[0]] })).toMatchObject({ status: 409, body: { reason: "preview_stale" } });
    expect(await press(recordsAdmin, alone, { ...preview, seen: ["", ""] })).toMatchObject({ status: 400, body: { reason: "nothing_to_change" } });
    const open = await rule("records", [a.target()], { state: "in_review" });
    expect((await load(recordsAdmin, open, true)).apply).toBeNull();
    expect(await press(recordsAdmin, open, preview)).toMatchObject({ status: 409, body: { reason: "no_ruling" } });
    expect(await rows("SELECT id FROM stewardship_runs")).toEqual([]);
  });

  it("writes nothing twice when a step is run again", async () => {
    const targets: QueryTarget[] = [];
    for (let i = 0; i < 60; i++) targets.push((await describes(`${i} Juan Perez`)).target());
    const taskId = await rule("records", targets);
    const { preview } = (await load(recordsAdmin, taskId, true)).apply;
    expect(preview.change.total).toBe(60);
    expect(preview.change.rows).toHaveLength(50);
    expect(await press(recordsAdmin, taskId, preview)).toMatchObject({ status: 302 });
    expect(await runWorkflow(started[0], { times: 2 })).toEqual(["load-config", "apply-batch:1/2", "apply-batch:2/2", "finalize"]);
    const run = await one("SELECT * FROM stewardship_runs WHERE id = ?", started[0].params.runId);
    expect(JSON.parse(run.record_counts)).toEqual({ changed: 60, done: 0, left: 0 });
    const journal = await journalOf(run.id);
    expect(journal).toHaveLength(60);
    expect(new Set(journal.map((j) => j.record_id)).size).toBe(60);

    // Links too, in a run and in its revert.
    const d = await describes("Otra");
    const l = await linkOf(d, await person({ own: true }));
    const links = await rule("authorities", [l.target]);
    const second = await apply(authoritiesAdmin, links, { times: 3 });
    expect((await journalOf(second.id)).map((j) => j.kind)).toEqual(["unlink", "link"]);
    const undone = await revert(authoritiesAdmin, second.id, { times: 3 });
    expect((await journalOf(undone.id)).map((j) => j.kind)).toEqual(["unlink", "link"]);
    expect(JSON.parse(undone.record_counts)).toMatchObject({ restored: 1, skippedEdited: 0 });
    // A run that has ended is not run again.
    await expect(runWorkflow(started[0])).rejects.toThrow();
    expect((await one("SELECT status FROM stewardship_runs WHERE id = ?", run.id)).status).toBe("complete");
    expect(await journalOf(run.id)).toHaveLength(60);
  });

  it("marks a run that stops partway, keeps what it changed, and lets the ruling be applied to the rest", async () => {
    const targets: QueryTarget[] = [];
    for (let i = 0; i < 51; i++) targets.push((await describes(`${i} Juan Perez`)).target());
    const taskId = await rule("records", targets);
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    await expect(runWorkflow(started[0], { db: failingFrom(2, 4) })).rejects.toThrow(/not answering/);
    const { run } = (await load(recordsAdmin, taskId)).apply;
    expect(run.status).toBe("error");
    const written = (await journalOf(run.id)).length;
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(51);
    const rest = await apply(recordsAdmin, taskId);
    expect(JSON.parse(rest.record_counts)).toEqual({ changed: 51 - written, done: 0, left: 0 });
    expect(await rows("SELECT id FROM descriptions WHERE title LIKE '% Juan Perez'")).toEqual([]);
  });

  it("previews, starts and applies the largest group a ruling can have within D1's limits", async () => {
    // 50 queries of 200 targets each: 10,000 titles.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
       INSERT INTO descriptions (id, tenant_id, repository_id, position, description_level, reference_code, local_identifier, title, created_at, updated_at)
       SELECT 'big-' || i, ?, ?, i, 'item', 'co-big-' || i, 'big-' || i, 'Venta de Juan Perez ' || i, 1, 1 FROM n`,
    ).bind(T, repositoryId).run();
    const ids = Array.from({ length: 50 }, () => crypto.randomUUID());
    for (let q = 0; q < 50; q++) {
      const targets = Array.from({ length: 200 }, (_, k): QueryTarget => {
        const i = q * 200 + k;
        return { recordType: "description", id: `big-${i}`, referenceCode: `co-big-${i}`, field: "title", currentValue: "x" };
      });
      await rule("records", targets, { id: ids[q], ruledWith: ids });
    }
    const counted = (call: (db: D1Database) => Promise<unknown>) => {
      const c = countingD1(env.DB);
      return call(c.db).then((out) => ({ out: out as any, n: c.statements(), params: c.maxParams(), bytes: Math.max(c.maxBytes(), c.maxValueBytes()) }));
    };
    const shown = await counted((db) => answer(page.loader({ request: new Request(`${ORIGIN}/tareas/${ids[0]}?apply=1`), context: routeCtx(recordsAdmin, [], { db }), params: { taskId: ids[0] } } as any)));
    const { preview } = shown.out.apply;
    expect(preview.records).toBe(10_000);
    expect(preview.change).toMatchObject({ total: 10_000 });
    expect(preview.change.rows).toHaveLength(50);
    const body = new FormData();
    body.set("intent", "apply");
    body.set("cover", preview.cover);
    body.set("seen", JSON.stringify(preview.seen));
    const pressed = await counted((db) => answer(page.action({ request: new Request(`${ORIGIN}/tareas/${ids[0]}`, { method: "POST", body }), context: routeCtx(recordsAdmin, started, { db }), params: { taskId: ids[0] } } as any) as Promise<unknown>));
    expect(pressed.out).toMatchObject({ status: 302 });
    const perStep: number[] = [];
    const ran = countingD1(env.DB);
    await runWorkflow(started[0], { db: ran.db, onStep: () => perStep.push(ran.statements()) });
    const steps = perStep.map((n, i) => n - (perStep[i - 1] ?? 0));
    for (const x of [shown, pressed]) {
      expect(x.n).toBeLessThan(1000);
      expect(x.params).toBeLessThanOrEqual(100);
      expect(x.bytes).toBeLessThanOrEqual(100_000);
    }
    expect(Math.max(...steps)).toBeLessThan(1000);
    expect(ran.maxParams()).toBeLessThanOrEqual(100);
    expect(Math.max(ran.maxBytes(), ran.maxValueBytes())).toBeLessThanOrEqual(100_000);
    expect(steps).toHaveLength(202);
    expect(JSON.parse((await one("SELECT record_counts AS c FROM stewardship_runs")).c)).toEqual({ changed: 10_000, done: 0, left: 0 });
    expect((await one("SELECT COUNT(*) AS n FROM descriptions WHERE title LIKE ?", `Venta de ${FORM} %`)).n).toBe(10_000);
  });

  it("reverts a run: descriptions, entities, places and links get their earlier text, and later edits stay and are listed", async () => {
    const d = await describes("Venta de Juan Perez", "Compra Juan Perez");
    const edited = await describes("Pleito de Juan Perez", "Demanda de Juan Perez");
    const inRecords = await apply(recordsAdmin, await rule("records", [d.target(), d.target("scope_content"), edited.target(), edited.target("scope_content")]));
    await set("descriptions", edited.id, "title", "Pleito corregido");
    const undone = await revert(recordsAdmin, inRecords.id);
    expect(undone).toMatchObject({ kind: "revert", status: "complete", task_id: inRecords.task_id, reverts_run_id: inRecords.id });
    expect(await one("SELECT title, scope_content AS s FROM descriptions WHERE id = ?", d.id)).toEqual({ title: "Venta de Juan Perez", s: "Compra Juan Perez" });
    // The field edited since is kept; the other of the same record, still as the run wrote it, is restored.
    expect(await one("SELECT title, scope_content AS s FROM descriptions WHERE id = ?", edited.id)).toEqual({ title: "Pleito corregido", s: "Demanda de Juan Perez" });
    expect(JSON.parse(undone.record_counts)).toMatchObject({ restored: 2, skippedEdited: 1, deleted: 0 });
    expect((await openRun(recordsAdmin, undone.id)).left).toEqual({ total: 1, rows: [{ recordType: "description", referenceCode: edited.code, entityCode: null, labelKey: "descriptions_admin:fields.title", reason: "edited" }] });

    const [e, eEdited, p] = [await person({ own: true }), await person({ own: true }), await place()];
    const [l, lEdited] = [await linkOf(d, e), await linkOf(d, eEdited, "Juan Perez el mozo")];
    const run = await apply(authoritiesAdmin, await rule("authorities", [e.target(), eEdited.target(), p.target(), l.target, lEdited.target]));
    expect(JSON.parse(run.record_counts).changed).toBe(5);
    await set("entities", eEdited.id, "display_name", "Otro nombre");
    await set("entities", e.id, "history", "Una nota escrita después");
    await set("description_entities", lEdited.id, "name_as_recorded", "Otro nombre");
    const back = await revert(authoritiesAdmin, run.id);
    expect(await rows("SELECT id, display_name AS n FROM entities WHERE id IN (?, ?) ORDER BY n", e.id, eEdited.id)).toEqual([{ id: e.id, n: "Juan Perez" }, { id: eEdited.id, n: "Otro nombre" }]);
    expect((await one("SELECT history AS h FROM entities WHERE id = ?", e.id)).h).toBe("Una nota escrita después");
    expect((await one("SELECT label FROM places WHERE id = ?", p.id)).label).toBe("Hacienda de Juan Perez");
    expect((await one("SELECT name_as_recorded AS n FROM description_entities WHERE id = ?", l.id)).n).toBe("Juan Perez, vecino");
    expect((await one("SELECT name_as_recorded AS n FROM description_entities WHERE id = ?", lEdited.id)).n).toBe("Otro nombre");
    expect(JSON.parse(back.record_counts)).toMatchObject({ restored: 3, skippedEdited: 2 });
    expect((await openRun(authoritiesAdmin, back.id)).left.rows.map((r: any) => [r.recordType, r.referenceCode, r.entityCode, r.reason]).sort()).toEqual([
      ["entity", eEdited.code, null, "edited"],
      ["entity-link", d.code, eEdited.code, "edited"],
    ]);

    // The page offers the ruling again, and reverting the revert puts the form back.
    expect((await load(authoritiesAdmin, run.task_id)).apply).toMatchObject({ offered: true, run: { id: run.id, reverted: true } });
    await revert(authoritiesAdmin, back.id);
    expect((await one("SELECT display_name AS n FROM entities WHERE id = ?", e.id)).n).toBe(FORM);
    expect((await one("SELECT name_as_recorded AS n FROM description_entities WHERE id = ?", l.id)).n).toBe(`${FORM}, vecino`);
  });

  it("leaves shared records alone for someone who is no steward, in the preview, the run and the revert", async () => {
    const [own, shared, sharedPlace] = [await person({ own: true }), await person(), await place(false)];
    const taskId = await rule("authorities", [own.target(), shared.target(), sharedPlace.target()]);
    const { preview } = (await load(authoritiesAdmin, taskId, true)).apply;
    expect(preview.change.rows.map((r: any) => r.referenceCode)).toEqual([own.code]);
    expect(preview.left.rows.map((r: any) => [r.referenceCode, r.reason])).toEqual([[shared.code, "shared"], [sharedPlace.code, "shared"]]);
    // A form that asks for them all the same changes nothing on them.
    const asSteward = (await load(admin, taskId, true)).apply.preview;
    expect(asSteward.change.total).toBe(3);
    expect(await press(authoritiesAdmin, taskId, asSteward)).toMatchObject({ status: 302 });
    await runWorkflow(started[0]);
    expect(JSON.parse((await one("SELECT record_counts AS c FROM stewardship_runs")).c)).toEqual({ changed: 1, done: 0, left: 2 });
    expect((await one("SELECT display_name AS n FROM entities WHERE id = ?", shared.id)).n).toBe("Juan Perez");
    expect((await one("SELECT label AS n FROM places WHERE id = ?", sharedPlace.id)).n).toBe("Hacienda de Juan Perez");

    // A steward changes them; someone who is none cannot change them back.
    const run = await apply(admin, taskId);
    expect(JSON.parse(run.record_counts)).toEqual({ changed: 2, done: 0, left: 0 });
    expect(await openRun(authoritiesAdmin, run.id)).toMatchObject({ canRevert: false, stewardsOnly: true });
    expect(await askRevert(authoritiesAdmin, run.id)).toEqual({ ok: false, error: "stewardsOnly" });
    expect(await rows("SELECT id FROM stewardship_runs WHERE kind = 'revert'")).toEqual([]);
    expect((await one("SELECT reverted_by_run_id AS r FROM stewardship_runs WHERE id = ?", run.id)).r).toBeNull();
    // The run that changed only the workspace's own record can still be reverted by its admin, and this one by a steward.
    expect(await openRun(authoritiesAdmin, started[0].params.runId)).toMatchObject({ canRevert: true, stewardsOnly: false });
    expect(await openRun(admin, run.id)).toMatchObject({ canRevert: true, stewardsOnly: false });
    expect(JSON.parse((await revert(admin, run.id)).record_counts)).toMatchObject({ restored: 2, skippedEdited: 0 });
    expect((await one("SELECT display_name AS n FROM entities WHERE id = ?", shared.id)).n).toBe("Juan Perez");
  });

  it("opens a run for the area of its query, and leaves the imports to theirs", async () => {
    const d = await describes("Venta de Juan Perez");
    const run = await apply(recordsAdmin, await rule("records", [d.target()]));
    await env.DB.prepare("INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, created_at) VALUES ('imp', ?, 'import', 'An import', ?, 'complete', 1)").bind(T, admin.id).run();
    const lists = async (user: User) => {
      const out = await answer(runList.loader({ request: new Request(`${ORIGIN}/admin/imports/runs`), context: routeCtx(user), params: {} } as any));
      return out.status ?? out.runs.map((r: any) => r.id);
    };
    expect(await openRun(recordsAdmin, run.id)).toMatchObject({ canRevert: true, run: { kind: "bulk" } });
    expect(await openRun(recordsAdmin, "imp")).toEqual({ status: 403 });
    expect(await openRun(importsAdmin, "imp")).toMatchObject({ run: { kind: "import" } });
    expect(await openRun(importsAdmin, run.id)).toEqual({ status: 403 });
    expect(await openRun(authoritiesAdmin, run.id)).toEqual({ status: 403 });
    expect(await askRevert(importsAdmin, run.id)).toEqual({ status: 403 });
    expect(await lists(recordsAdmin)).toEqual([run.id]);
    expect(await lists(importsAdmin)).toEqual(["imp"]);
    expect(await lists(admin)).toEqual([run.id, "imp"]);
    expect(await lists(authoritiesAdmin)).toBe(403);
    // A workspace without imports has the page of a ruling's run too.
    expect(await answer(runPage.loader({ request: new Request(`${ORIGIN}/x`), context: routeCtx(recordsAdmin, [], { tenant: { importsEnabled: false } }), params: { runId: run.id } } as any))).toMatchObject({ canRevert: true });
    const report = async (user: User) => answer(runReport.loader({ request: new Request(`${ORIGIN}/x`), context: routeCtx(user), params: { runId: run.id } } as any));
    expect(await report(recordsAdmin)).toMatchObject({ status: 200, body: { kind: "bulk", counts: { changed: 1 }, leftOut: [] } });
    expect(await report(importsAdmin)).toEqual({ status: 403 });
    // Someone who does the area's work without administering it opens the run and cannot revert it.
    const staff = makeUserContext({ id: w.cat.userId });
    (staff as any).worksInEveryArea = true;
    expect(await openRun(staff, run.id)).toMatchObject({ canRevert: false });
    expect(await askRevert(staff, run.id)).toEqual({ status: 403 });

    const history = await loadRecordHistory(drizzle(env.DB), { context: routeCtx(recordsAdmin), request: new Request(`${ORIGIN}/x`), recordType: "description", recordId: d.id });
    const entry = history.entries.find((x: any) => x.run?.kind === "ruling") as any;
    expect(entry.run).toEqual({ kind: "ruling", message: FORM, href: `/admin/imports/runs/${run.id}` });
  });

  /** The test database, with `hook` run once, before the first batch of at least `size` statements. */
  const beforeBatchOf = (size: number, hook: () => Promise<unknown>) => {
    let fired = false;
    return new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            if (!fired && stmts.length >= size) {
              fired = true;
              await hook();
            }
            return target.batch(stmts);
          };
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
  /** The test database, failing the `nth` batch of at least `size` statements and those after it. */
  const failingFrom = (nth: number, size: number) => {
    let n = 0;
    return new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return (stmts: D1PreparedStatement[]) => (stmts.length >= size && ++n >= nth ? Promise.reject(new Error("D1 is not answering")) : target.batch(stmts));
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
  const many = async (n: number) => {
    const out: QueryTarget[] = [];
    for (let i = 0; i < n; i++) out.push((await describes(`${i} Juan Perez`)).target());
    return out;
  };
  const statusOf = async (runId: string) => (await one("SELECT status FROM stewardship_runs WHERE id = ?", runId)).status;
  const holderOf = async (runId: string) => (await one("SELECT reverted_by_run_id AS r FROM stewardship_runs WHERE id = ?", runId)).r;
  const stillVariant = async () => (await one("SELECT COUNT(*) AS n FROM descriptions WHERE title LIKE '%Juan Perez'")).n;
  const nameOnLink = async (id: string) => (await one("SELECT name_as_recorded AS n FROM description_entities WHERE id = ?", id)).n;

  it("does not change or restore a link that has moved to another person or description", async () => {
    const [d, e, other] = [await describes("Venta"), await person({ own: true }), await person({ own: true })];
    const l = await linkOf(d, e);
    const move = (to: string) => env.DB.prepare("UPDATE description_entities SET entity_id = ? WHERE id = ?").bind(to, l.id).run();
    const taskId = await rule("authorities", [l.target]);
    const first = await apply(authoritiesAdmin, taskId, { db: beforeBatchOf(4, () => move(other.id)) });
    expect(JSON.parse(first.record_counts)).toEqual({ changed: 0, done: 0, left: 1 });
    expect(await nameOnLink(l.id)).toBe("Juan Perez, vecino");

    await move(e.id);
    const run = await apply(authoritiesAdmin, taskId);
    expect(await nameOnLink(l.id)).toBe(`${FORM}, vecino`);
    const racing = await revert(authoritiesAdmin, run.id, { db: beforeBatchOf(5, () => move(other.id)) });
    expect(JSON.parse(racing.record_counts)).toMatchObject({ restored: 0, skippedEdited: 1 });
    expect(await nameOnLink(l.id)).toBe(`${FORM}, vecino`);
    expect((await openRun(authoritiesAdmin, racing.id)).left.rows[0]).toMatchObject({ recordType: "entity-link", referenceCode: d.code, reason: "edited" });
  });

  /** The test database, with `hook` run once before or after the first statement `when` picks, by its text and what is bound. */
  const around = (when: (q: string, bound: unknown[]) => boolean, hook: () => Promise<unknown>, order: "before" | "after") => {
    let fired = false;
    const inner = new WeakMap<object, D1PreparedStatement>();
    const wrap = (q: string, stmt: D1PreparedStatement, bound: unknown[]): D1PreparedStatement => {
      const out = new Proxy(stmt, {
        get(target, prop) {
          const v = (target as any)[prop];
          if (prop === "bind") return (...args: unknown[]) => wrap(q, target.bind(...args), args);
          if (typeof v !== "function") return v;
          return async (...args: unknown[]) => {
            const hit = !fired && when(q, bound);
            if (hit) fired = true;
            if (hit && order === "before") await hook();
            const result = await v.apply(target, args);
            if (hit && order === "after") await hook();
            return result;
          };
        },
      });
      inner.set(out, stmt);
      return out;
    };
    const texts = new WeakMap<object, string>();
    return new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare")
          return (q: string) => {
            const stmt = target.prepare(q);
            texts.set(stmt, q);
            return wrap(q, stmt, []);
          };
        if (prop === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            if (!fired && when("batch", [])) {
              fired = true;
              await hook();
            }
            return target.batch(stmts.map((x) => inner.get(x) ?? x));
          };
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };

  it("does not go on with a run that ended in error, from the start or from a step, and reverts it", async () => {
    const taskId = await rule("records", await many(3));
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    const runId = started[0].params.runId;
    const kept = new Map<string, unknown>();
    await expect(runWorkflow(started[0], { failReport: true, kept })).rejects.toThrow(/not answering/);
    const ended = await one("SELECT * FROM stewardship_runs WHERE id = ?", runId);
    expect(ended).toMatchObject({ status: "error", error_message: "the store is not answering" });
    // Nothing is left to apply, and the page of the run offers the revert.
    expect((await load(recordsAdmin, taskId)).apply).toMatchObject({ offered: false, nothingLeft: true });
    expect(await openRun(recordsAdmin, runId)).toMatchObject({ canRevert: true });
    await expect(runWorkflow(started[0], { kept })).rejects.toThrow();
    await expect(runWorkflow(started[0])).rejects.toThrow();
    expect(await one("SELECT * FROM stewardship_runs WHERE id = ?", runId)).toEqual(ended);
    expect((await revert(recordsAdmin, runId)).status).toBe("complete");
    expect(await stillVariant()).toBe(3);
  });

  it("leaves a running run to its own Workflow", async () => {
    const taskId = await rule("records", await many(51));
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    let tried = false;
    await runWorkflow(started[0], {
      db: beforeBatchOf(4, async () => {
        tried = true;
        await expect(runWorkflow(started[0], { instanceId: "another" })).rejects.toThrow();
        expect(await statusOf(started[0].params.runId)).toBe("running");
      }),
    });
    expect(tried).toBe(true);
    expect(await statusOf(started[0].params.runId)).toBe("complete");
    expect(await stillVariant()).toBe(0);
  });

  it("reverts an application that stopped partway, and does not let it go on", async () => {
    const taskId = await rule("records", await many(51));
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    const run = started[0];
    const kept = new Map<string, unknown>();
    await expect(runWorkflow(run, { db: failingFrom(2, 4), kept })).rejects.toThrow(/not answering/);
    expect(await stillVariant()).toBe(1);
    expect(await openRun(recordsAdmin, run.params.runId)).toMatchObject({ canRevert: true });
    await expect(runWorkflow(run, { kept })).rejects.toThrow();
    await expect(runWorkflow(run)).rejects.toThrow();
    expect(await stillVariant()).toBe(1);
    const undone = await revert(recordsAdmin, run.params.runId);
    expect(JSON.parse(undone.record_counts)).toMatchObject({ restored: 50, skippedEdited: 0 });
    expect(await stillVariant()).toBe(51);
    await expect(runWorkflow(run, { kept })).rejects.toThrow();
    await expect(runWorkflow(run)).rejects.toThrow();
    expect(await stillVariant()).toBe(51);

    // One that stopped before it changed anything has nothing to revert.
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    const empty = started[started.length - 1];
    await expect(runWorkflow(empty, { db: failingFrom(1, 4) })).rejects.toThrow();
    expect(await openRun(recordsAdmin, empty.params.runId)).toMatchObject({ canRevert: false });
    expect(await askRevert(recordsAdmin, empty.params.runId)).toEqual({ ok: false, error: "notComplete" });
    // An import that failed is as it was: not to be reverted.
    await env.DB.prepare("INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, created_at) VALUES ('bad', ?, 'import', 'An import', ?, 'error', 1)").bind(T, admin.id).run();
    expect(await openRun(admin, "bad")).toMatchObject({ canRevert: false });
    expect(await askRevert(admin, "bad")).toEqual({ ok: false, error: "notComplete" });
  });

  it("lets go of its run when a revert stops partway, does not go on with that revert, and reverts the rest with another", async () => {
    const taskId = await rule("records", await many(51));
    const run = await apply(recordsAdmin, taskId);
    expect(await askRevert(recordsAdmin, run.id)).toMatchObject({ status: 302 });
    const stopped = started[1];
    const kept = new Map<string, unknown>();
    await expect(runWorkflow(stopped, { db: failingFrom(2, 4), kept })).rejects.toThrow(/not answering/);
    expect(await stillVariant()).toBe(50);
    expect(await holderOf(run.id)).toBeNull();
    expect((await openRun(recordsAdmin, stopped.params.runId)).counts).toMatchObject({ restored: 50, skippedEdited: 0, alreadyEarlier: 0 });
    const ended = await one("SELECT * FROM stewardship_runs WHERE id = ?", stopped.params.runId);
    await expect(runWorkflow(stopped, { kept })).rejects.toThrow();
    await expect(runWorkflow(stopped)).rejects.toThrow();
    expect(await stillVariant()).toBe(50);
    expect(await holderOf(run.id)).toBeNull();
    expect(await one("SELECT * FROM stewardship_runs WHERE id = ?", stopped.params.runId)).toEqual(ended);

    const rest = await revert(recordsAdmin, run.id, { times: 2 });
    // What the first one restored already has its earlier text: neither restored again nor said to be edited.
    expect(JSON.parse(rest.record_counts)).toMatchObject({ restored: 1, skippedEdited: 0, alreadyEarlier: 50 });
    expect(await stillVariant()).toBe(51);
    expect(await holderOf(run.id)).toBe(rest.id);
  });

  /** The test database, which refuses everything from the `nth` batch of `size` statements or more, `refusals` times. */
  const outage = (nth: number, size: number, refusals: number, after = false) => {
    let n = 0;
    let left = 0;
    const refuse = () => {
      if (left <= 0) return false;
      left -= 1;
      return true;
    };
    const failed = () => Promise.reject(new Error("D1 is not answering"));
    const slow = (stmt: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(stmt, {
        get(target, prop) {
          const v = (target as any)[prop];
          if (prop === "bind") return (...values: unknown[]) => slow(target.bind(...values));
          if (["all", "first", "raw", "run"].includes(String(prop))) return (...a: unknown[]) => (refuse() ? failed() : v.apply(target, a));
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => (left > 0 ? slow(target.prepare(q)) : target.prepare(q));
        if (prop === "batch")
          return async (stmts: D1PreparedStatement[]) => {
            if (stmts.length >= size && ++n === nth) {
              left = refusals;
              if (after) return target.batch(stmts);
            }
            return refuse() ? failed() : target.batch(stmts);
          };
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return { db, over: () => left === 0 };
  };

  it("ends a run in error once the database answers again, however long it takes within the step's retries", async () => {
    const minutes = FAIL_STEP.retries.limit * (parseInt(FAIL_STEP.retries.delay, 10) || 0);
    expect(FAIL_STEP.retries).toMatchObject({ delay: "1 minute", backoff: "constant" });
    expect(minutes).toBeGreaterThan(60);

    const taskId = await rule("records", await many(51));
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    const applying = outage(2, 4, 60);
    await expect(runWorkflow(started[0], { db: applying.db })).rejects.toThrow();
    expect(applying.over()).toBe(true);
    const runId = started[0].params.runId;
    expect(await statusOf(runId)).toBe("error");

    expect(await askRevert(recordsAdmin, runId)).toMatchObject({ status: 302 });
    const reverting = outage(1, 4, 60);
    await expect(runWorkflow(started[1], { db: reverting.db })).rejects.toThrow();
    expect(await statusOf(started[1].params.runId)).toBe("error");
    expect(await holderOf(runId)).toBeNull();
    expect((await revert(recordsAdmin, runId)).status).toBe("complete");
    expect(await stillVariant()).toBe(51);
  });

  it("gives what a failed revert restored, though the step that restored it was not recorded", async () => {
    const taskId = await rule("records", await many(51));
    const run = await apply(recordsAdmin, taskId);
    await env.DB.prepare("UPDATE descriptions SET title = '0 Juan Perez' WHERE title = ?").bind(`0 ${FORM}`).run();
    expect(await askRevert(recordsAdmin, run.id)).toMatchObject({ status: 302 });
    // The first batch is written, and nothing after it.
    await expect(runWorkflow(started[1], { db: outage(1, 4, 60, true).db })).rejects.toThrow();
    const wrote = (await journalOf(started[1].params.runId)).length;
    expect(wrote).toBeGreaterThan(0);
    expect((await openRun(recordsAdmin, started[1].params.runId)).counts).toMatchObject({ restored: wrote });
    // The list of runs says the same as the run's page.
    const listed = (await answer(runList.loader({ request: new Request(`${ORIGIN}/admin/imports/runs`), context: routeCtx(recordsAdmin, started), params: {} } as any))).runs.find((r: any) => r.id === started[1].params.runId);
    expect(JSON.parse(listed.recordCounts)).toMatchObject({ restored: wrote });
    // What a failed one passed over is counted too, once its step is recorded.
    expect(await askRevert(recordsAdmin, run.id)).toMatchObject({ status: 302 });
    await expect(runWorkflow(started[2], { failReport: true })).rejects.toThrow(/not answering/);
    expect((await openRun(recordsAdmin, started[2].params.runId)).counts).toMatchObject({ restored: 50 - wrote, skippedEdited: 0, alreadyEarlier: wrote + 1 });
  });

  it("leaves the end of a failed import as it was, outside a step", async () => {
    await env.DB.prepare("INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, created_at) VALUES ('imp', ?, 'import', 'An import', ?, 'complete', 1)").bind(T, admin.id).run();
    expect(await askRevert(admin, "imp")).toMatchObject({ status: 302 });
    const names: string[] = [];
    await expect(runWorkflow(started[0], { failReport: true, names })).rejects.toThrow(/not answering/);
    expect(names).toEqual(["load-config", "reconcile", "finalize"]);
    expect(await statusOf(started[0].params.runId)).toBe("error");
  });

  it("refuses a name longer than 500 characters before it reads any text", async () => {
    const d = await describes("Venta de Juan Perez");
    const read: string[] = [];
    const reads = (taskId: string, preview: string) =>
      answer(page.loader({ request: new Request(`${ORIGIN}/tareas/${taskId}?${preview}`), context: routeCtx(recordsAdmin, started), params: { taskId } } as any)).then((x) => x.apply);
    for (const ruling of [{ form: "a".repeat(501) }, { variants: ["Juan Perez", "a".repeat(501)] }]) {
      const taskId = await rule("records", [d.target()], { ruling });
      expect(await reads(taskId, "")).toMatchObject({ nameTooLong: true, offered: false, nothingLeft: false, preview: null });
      expect(await reads(taskId, "apply=1")).toMatchObject({ nameTooLong: true, preview: null });
      expect(await press(recordsAdmin, taskId, { cover: "c", seen: ["s"] })).toMatchObject({ status: 400, body: { reason: "name_too_long" } });
      const cover = (await readRulingCover(drizzle(env.DB), T, taskId))!;
      const watched = around((q) => (read.push(q), false), async () => {}, "before");
      await expect(previewRuling(drizzle(watched), makeTenantContext({ id: T }), recordsAdmin, cover)).rejects.toThrow(/500/);
      expect(read).toEqual([]);
    }
    const allowed = await rule("records", [d.target()], { ruling: { form: "a".repeat(500) } });
    expect(await reads(allowed, "apply=1")).toMatchObject({ nameTooLong: false, offered: true });
  });

  it("counts a field that someone has put back by hand, apart from those edited", async () => {
    const [d, e] = [await describes("Venta de Juan Perez", "Compra Juan Perez"), await describes("Carta de Juan Perez")];
    const run = await apply(recordsAdmin, await rule("records", [d.target(), d.target("scope_content"), e.target()]));
    await set("descriptions", d.id, "title", "Venta de Juan Perez");
    await set("descriptions", e.id, "title", "Otra carta");
    const undone = await revert(recordsAdmin, run.id, { times: 2 });
    expect(JSON.parse(undone.record_counts)).toMatchObject({ restored: 1, skippedEdited: 1, alreadyEarlier: 1 });
    expect((await openRun(recordsAdmin, undone.id)).left.rows).toMatchObject([{ referenceCode: e.code, reason: "edited" }]);
  });

  it("does not start a revert that is discarded while its Workflow is starting", async () => {
    const run = await apply(recordsAdmin, await rule("records", await many(2)));
    expect(await askRevert(recordsAdmin, run.id)).toMatchObject({ status: 302 });
    const pending = started[1];
    await env.DB.prepare("UPDATE stewardship_runs SET created_at = created_at - 600000 WHERE id = ?").bind(pending.params.runId).run();
    const db = around(
      (q) => q === "batch" || /^update "?stewardship_runs/i.test(q),
      async () => {
        const form = new FormData();
        form.set("intent", "discard");
        expect(await answer(runPage.action({ request: new Request(`${ORIGIN}/x`, { method: "POST", body: form }), context: routeCtx(recordsAdmin), params: { runId: pending.params.runId } } as any))).toMatchObject({ status: 302 });
      },
      "before",
    );
    await expect(runWorkflow(pending, { db })).rejects.toThrow();
    expect(await statusOf(pending.params.runId)).toBe("error");
    expect(await holderOf(run.id)).toBeNull();
    expect(await stillVariant()).toBe(0);
  });

  it("leaves out whole a record of which the preview showed two versions, and says the same when the step is repeated", async () => {
    const d = await describes("Venta de Juan Perez", "Compra Juan Perez");
    const free = await describes("Carta de Juan Perez");
    const taskId = await rule("records", [d.target(), d.target("scope_content"), free.target()]);
    const first = (await load(recordsAdmin, taskId, true)).apply.preview;
    await set("descriptions", d.id, "extent", "2 folios");
    const second = (await load(recordsAdmin, taskId, true)).apply.preview;
    expect(await press(recordsAdmin, taskId, { cover: first.cover, seen: [first.seen[0], second.seen[1], second.seen[2]] })).toMatchObject({ status: 302 });
    await runWorkflow(started[0], { times: 2 });
    expect(await one("SELECT title, scope_content AS s FROM descriptions WHERE id = ?", d.id)).toEqual({ title: "Venta de Juan Perez", s: "Compra Juan Perez" });
    expect((await openRun(recordsAdmin, started[0].params.runId)).left.rows).toMatchObject([
      { referenceCode: d.code, reason: "changed_since" },
      { referenceCode: d.code, reason: "changed_since" },
    ]);
  });

  it("reads all the fields of a record together, however long the list", async () => {
    const d = await describes("Venta de Juan Perez", "Compra Juan Perez");
    const missing = Array.from({ length: 520 }, (_, i): QueryTarget => ({ recordType: "description", id: `missing-${i}`, referenceCode: `co-missing-${i}`, field: "title", currentValue: "x" }));
    const cover = { form: FORM, variants: VARIANTS, targets: [d.target(), ...missing, d.target("scope_content")] };
    const db = around((q, bound) => /^select/i.test(q) && /from "descriptions"/.test(q) && bound.includes(d.id), () => set("descriptions", d.id, "extent", "2 folios"), "after");
    const preview = await previewRuling(drizzle(db), makeTenantContext({ id: T }), recordsAdmin, cover);
    expect(preview.is).toBe(`c${"l".repeat(520)}c`);
    expect(preview.left.rows.map((r: any) => r.at)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    // One version of the record is in the preview: both fields are still what was shown, or neither is.
    const now = await previewRuling(drizzle(env.DB), makeTenantContext({ id: T }), recordsAdmin, cover);
    expect(preview.seen[0] === now.seen[0]).toBe(preview.seen[521] === now.seen[521]);
  });

  it("does not change or restore a link whose role has changed", async () => {
    const [d, e] = [await describes("Venta"), await person({ own: true })];
    const l = await linkOf(d, e);
    const taskId = await rule("authorities", [l.target]);
    const first = await apply(authoritiesAdmin, taskId, { db: beforeBatchOf(4, () => set("description_entities", l.id, "role", "subject")) });
    expect(JSON.parse(first.record_counts)).toEqual({ changed: 0, done: 0, left: 1 });
    expect(await nameOnLink(l.id)).toBe("Juan Perez, vecino");
    await set("description_entities", l.id, "role", "creator");
    const run = await apply(authoritiesAdmin, taskId);
    const undone = await revert(authoritiesAdmin, run.id, { db: beforeBatchOf(5, () => set("description_entities", l.id, "role", "subject")) });
    expect(JSON.parse(undone.record_counts)).toMatchObject({ restored: 0, skippedEdited: 1 });
    expect(await nameOnLink(l.id)).toBe(`${FORM}, vecino`);
  });

  it("leaves out, and lists, a field marked as changed when the changes were confirmed", async () => {
    const [d, e] = [await describes("Venta"), await person({ own: true })];
    const l = await linkOf(d, e);
    const taskId = await rule("authorities", [e.target(), l.target]);
    const { cover, seen } = (await load(authoritiesAdmin, taskId, true)).apply.preview;
    expect(await press(authoritiesAdmin, taskId, { cover, seen: [seen[0], SEEN_CHANGED] })).toMatchObject({ status: 302 });
    await runWorkflow(started[0]);
    expect(await nameOnLink(l.id)).toBe("Juan Perez, vecino");
    const { run, left } = await openRun(authoritiesAdmin, started[0].params.runId);
    expect(JSON.parse(run.recordCounts)).toEqual({ changed: 1, done: 0, left: 1 });
    expect(left.rows).toMatchObject([{ recordType: "entity-link", referenceCode: d.code, reason: "changed_since" }]);
    expect(await press(authoritiesAdmin, taskId, { cover, seen: ["", SEEN_CHANGED] })).toMatchObject({ body: { reason: "nothing_to_change" } });
  });

  it("leaves out a text that would not fit in a row, of the record or of the journal", async () => {
    const wide = await describes("Venta", Array.from({ length: 1400 }, () => "A\u0301").join(" "));
    // The text fits in the record; the journal would hold it twice.
    const twice = await describes("Carta", `A\u0301 ${"a".repeat(1_000_000)}`);
    const small = await describes("A\u0301");
    // The two fields of a record share its journal row, where each quotation mark takes two bytes.
    const both = await describes("A\u0301", `A\u0301 ${'"'.repeat(500_000)}`);
    const taskId = await rule("records", [wide.target("scope_content"), twice.target("scope_content"), small.target(), both.target(), both.target("scope_content")], { ruling: { form: "李".repeat(500), variants: ["\u00c1"] } });
    const { preview } = (await load(recordsAdmin, taskId, true)).apply;
    expect(preview.is).toBe("llcll");
    expect(preview.left.rows.map((r: any) => [r.referenceCode, r.reason])).toEqual([wide, twice, both, both].map((x) => [x.code, "too_long"]));
    // A page of the preview says the same of a record read for one of its fields.
    expect((await previewRowsAt(drizzle(env.DB), makeTenantContext({ id: T }), recordsAdmin, (await readRulingCover(drizzle(env.DB), T, taskId))!, preview.cover, [3]))![0].reason).toBe("too_long");
    expect(JSON.parse((await apply(recordsAdmin, taskId)).record_counts)).toEqual({ changed: 1, done: 0, left: 0 });
  });

  it("leaves out a link whose whole row would not fit in the journal", async () => {
    const [d, e] = [await describes("Venta"), await person({ own: true })];
    const l = await linkOf(d, e, "X");
    await set("description_entities", l.id, "role_note", '"'.repeat(999_500));
    const taskId = await rule("authorities", [l.target], { ruling: { form: "李".repeat(500), variants: ["X"] } });
    expect((await load(authoritiesAdmin, taskId, true)).apply.preview.left.rows).toMatchObject([{ referenceCode: d.code, reason: "too_long" }]);
  });

  it("mints no revert when a read before it fails, and lets the run go when the Workflow cannot be started", async () => {
    const e = await person({ own: true });
    const run = await apply(authoritiesAdmin, await rule("authorities", [e.target()]));
    const noStewards = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => (/"?lead_tenant_id"?/.test(q) ? (() => { throw new Error("D1 is not answering"); })() : target.prepare(q));
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const ask = (over: Parameters<typeof routeCtx>[2]) => {
      const body = new FormData();
      body.set("intent", "revert");
      body.set("message", "Undo it");
      return answer(runPage.action({ request: new Request(`${ORIGIN}/x`, { method: "POST", body }), context: routeCtx(authoritiesAdmin, started, over), params: { runId: run.id } } as any));
    };
    await expect(ask({ db: noStewards })).rejects.toThrow();
    expect(await rows("SELECT id FROM stewardship_runs WHERE kind = 'revert'")).toEqual([]);
    expect(await holderOf(run.id)).toBeNull();

    expect(await ask({ failCreate: true })).toMatchObject({ status: 302 });
    await Promise.all(waited);
    expect(await rows("SELECT status FROM stewardship_runs WHERE kind = 'revert'")).toEqual([{ status: "error" }]);
    expect(await holderOf(run.id)).toBeNull();
    expect((await revert(authoritiesAdmin, run.id)).status).toBe("complete");
  });

  it("does not block the ruling with a run whose Workflow was not started", async () => {
    const taskId = await rule("records", await many(2));
    const { preview } = (await load(recordsAdmin, taskId, true)).apply;
    const body = new FormData();
    body.set("intent", "apply");
    body.set("cover", preview.cover);
    body.set("seen", JSON.stringify(preview.seen));
    const failed = await answer(page.action({ request: new Request(`${ORIGIN}/x`, { method: "POST", body }), context: routeCtx(recordsAdmin, started, { failCreate: true }), params: { taskId } } as any) as Promise<unknown>);
    expect(failed).toMatchObject({ status: 500, body: { reason: "not_started" } });
    expect((await load(recordsAdmin, taskId)).apply).toMatchObject({ active: false, offered: true });

    // One left pending because the Worker stopped before it started the Workflow.
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    const runId = started[0].params.runId;
    const discard = (user: User, id: string) => {
      const form = new FormData();
      form.set("intent", "discard");
      return answer(runPage.action({ request: new Request(`${ORIGIN}/x`, { method: "POST", body: form }), context: routeCtx(user, started), params: { runId: id } } as any));
    };
    expect(await openRun(recordsAdmin, runId)).toMatchObject({ discardable: null });
    expect(await discard(recordsAdmin, runId)).toEqual({ ok: false, error: "discardFailed" });
    const age = (id: string) => env.DB.prepare("UPDATE stewardship_runs SET created_at = created_at - 600000 WHERE id = ?").bind(id).run();
    await age(runId);
    expect(await openRun(recordsAdmin, runId)).toMatchObject({ discardable: "notStarted" });
    const staff = makeUserContext({ id: w.cat.userId });
    (staff as any).worksInEveryArea = true;
    expect(await openRun(staff, runId)).toMatchObject({ discardable: null });
    expect(await discard(staff, runId)).toEqual({ status: 403 });
    expect(await discard(recordsAdmin, runId)).toMatchObject({ status: 302 });
    expect(await statusOf(runId)).toBe("error");
    // A Workflow that is started after all changes nothing.
    await expect(runWorkflow(started[0])).rejects.toThrow();
    expect(await stillVariant()).toBe(2);

    // And for a revert, which lets its run go; one that is running is not discarded.
    const run = await apply(recordsAdmin, taskId);
    expect(await discard(recordsAdmin, run.id)).toEqual({ ok: false, error: "discardFailed" });
    expect(await askRevert(recordsAdmin, run.id)).toMatchObject({ status: 302 });
    const pending = started[started.length - 1];
    await age(pending.params.runId);
    expect(await discard(recordsAdmin, pending.params.runId)).toMatchObject({ status: 302 });
    expect(await holderOf(run.id)).toBeNull();
    await expect(runWorkflow(pending)).rejects.toThrow();
    expect(await stillVariant()).toBe(0);
  });

  it("lets a run be discarded once it has had no step for longer than its Workflow would try, and then changes nothing more", async () => {
    const taskId = await rule("records", await many(51));
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    const stuck = started[0];
    const kept = new Map<string, unknown>();
    // The database does not answer again before the retries end: the run stays running.
    await expect(runWorkflow(stuck, { db: outage(2, 4, 100_000).db, kept })).rejects.toThrow();
    const runId = stuck.params.runId;
    expect(await statusOf(runId)).toBe("running");
    const discard = async () => {
      const form = new FormData();
      form.set("intent", "discard");
      return answer(runPage.action({ request: new Request(`${ORIGIN}/x`, { method: "POST", body: form }), context: routeCtx(recordsAdmin, started), params: { runId } } as any));
    };
    expect(await openRun(recordsAdmin, runId)).toMatchObject({ discardable: null });
    expect(await discard()).toEqual({ ok: false, error: "discardFailed" });
    await env.DB.prepare("UPDATE stewardship_runs SET last_heartbeat_at = last_heartbeat_at - ? WHERE id = ?").bind(STALLED_MS, runId).run();
    expect(await openRun(recordsAdmin, runId)).toMatchObject({ discardable: "stalled" });
    expect(await discard()).toMatchObject({ status: 302 });
    expect(await statusOf(runId)).toBe("error");
    await expect(runWorkflow(stuck, { kept })).rejects.toThrow();
    expect(await stillVariant()).toBe(1);
    // What it changed is reverted, and the ruling can be applied again.
    expect((await revert(recordsAdmin, runId)).status).toBe("complete");
    expect((await apply(recordsAdmin, taskId)).status).toBe("complete");
  });

  it("offers to discard a stopped revert of an import only while it has changed no record", async () => {
    const old = Date.now() - STALLED_MS - 60_000;
    const insert = (id: string, kind: string, status: string) =>
      env.DB.prepare("INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, created_at, last_heartbeat_at) SELECT ?, tenant_id, ?, 'x', ?, ?, ?, ? FROM descriptions WHERE id = ?")
        .bind(id, kind, w.lead.userId, status, old, old, w.descId).run();
    await insert("imp", "import", "complete");
    await insert("rev", "revert", "running");
    await env.DB.prepare("UPDATE stewardship_runs SET reverted_by_run_id = 'rev' WHERE id = 'imp'").run();
    expect(await openRun(importsAdmin, "rev")).toMatchObject({ discardable: "stalledRevert", stalledPartly: false });
    await env.DB.prepare("INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES ('c-rev', ?, 'description', ?, '{}', 'rev', 'update', 2)").bind(w.descId, w.lead.userId).run();
    expect(await openRun(importsAdmin, "rev")).toMatchObject({ discardable: null, stalledPartly: true });
    const form = new FormData();
    form.set("intent", "discard");
    expect(await answer(runPage.action({ request: new Request(`${ORIGIN}/x`, { method: "POST", body: form }), context: routeCtx(importsAdmin, started), params: { runId: "rev" } } as any))).toEqual({ ok: false, error: "discardFailed" });
    expect(await statusOf("rev")).toBe("running");
    expect(await holderOf("imp")).toBe("rev");
  });

  it("counts what a step wrote when it is run again after the link's role changed or the person was merged", async () => {
    const [d, e, other] = [await describes("Venta"), await person({ own: true }), await person({ own: true })];
    const l = await linkOf(d, e);
    const taskId = await rule("authorities", [l.target, other.target()]);
    expect(await press(authoritiesAdmin, taskId)).toMatchObject({ status: 302 });
    // The step's writes are kept, its end is not recorded, and both records change before it is tried again.
    let ends = 0;
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return async (stmts: D1PreparedStatement[]) => {
          const out = await target.batch(stmts);
          if (stmts.length >= 4 && ends++ === 0) {
            await set("description_entities", l.id, "role", "subject");
            await set("entities", other.id, "merged_into", e.id);
          }
          return out;
        };
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await runWorkflow(started[0], { db, times: 2 });
    const run = await one("SELECT * FROM stewardship_runs WHERE id = ?", started[0].params.runId);
    expect(JSON.parse(run.record_counts)).toEqual({ changed: 2, done: 0, left: 0 });
  });

  it("keeps a field whose earlier text no longer fits in the record's row, lists it, and reverts the rest", async () => {
    const [full, other] = [await describes("Carta", "Juan Perez"), await describes("Juan Perez")];
    const taskId = await rule("records", [full.target("scope_content", "Juan Perez"), other.target()], { ruling: { form: "J", variants: ["Juan Perez"] } });
    const run = await apply(recordsAdmin, taskId);
    expect(JSON.parse(run.record_counts)).toMatchObject({ changed: 2 });
    // Another field has grown to the limit since.
    await set("descriptions", full.id, "arrangement", "b".repeat(1_900_000));
    const undone = await revert(recordsAdmin, run.id);
    expect(undone.status).toBe("complete");
    expect(JSON.parse(undone.record_counts)).toMatchObject({ restored: 1, skippedNoRoom: 1, skippedEdited: 0 });
    expect((await openRun(recordsAdmin, undone.id)).left.rows).toMatchObject([{ referenceCode: full.code, reason: "no_room" }]);
    expect((await one("SELECT title FROM descriptions WHERE id = ?", other.id)).title).toBe("Juan Perez");
  });

  it("restores what shrinks, and what then fits, when one earlier text has no room", async () => {
    const d = await describes("J", "Juan Perez de la Torre");
    const taskId = await rule("records", [d.target("title", "J"), d.target("scope_content", "Juan Perez de la Torre")], { ruling: { form: "Juan", variants: ["J", "Juan Perez de la Torre"] } });
    const run = await apply(recordsAdmin, taskId);
    const { textBytes } = await import("../../app/lib/queries/targets.server");
    const { ROW_BYTES } = await import("../../app/lib/queries/apply.server");
    const { descriptions } = await import("../../app/db/schema");
    const { eq } = await import("drizzle-orm");
    const read = () => drizzle(env.DB).select().from(descriptions).where(eq(descriptions.id, d.id)).get();
    expect(await read()).toMatchObject({ title: "Juan", scopeContent: "Juan" });
    // Another field has grown since, to five bytes from the limit.
    await set("descriptions", d.id, "arrangement", "b");
    await set("descriptions", d.id, "arrangement", "b".repeat(ROW_BYTES - textBytes((await read()) as any) - 4));
    const undone = await revert(recordsAdmin, run.id);
    expect(JSON.parse(undone.record_counts)).toMatchObject({ restored: 1, skippedNoRoom: 1 });
    expect(await read()).toMatchObject({ title: "J", scopeContent: "Juan" });
    expect((await openRun(recordsAdmin, undone.id)).left.rows).toMatchObject([{ reason: "no_room" }]);
  });

  it("counts from the journal what an application had changed when it is discarded", async () => {
    const taskId = await rule("records", [(await describes("Juan Perez")).target()]);
    const run = await apply(recordsAdmin, taskId);
    // Its first batch was written and the end of the step never recorded.
    await env.DB.prepare("UPDATE stewardship_runs SET status = 'running', record_counts = NULL, completed_at = NULL, last_heartbeat_at = 1 WHERE id = ?").bind(run.id).run();
    const { discardRun } = await import("../../app/lib/import/ruling-runs.server");
    expect(await discardRun(drizzle(env.DB), T, run.id)).toBe(true);
    expect((await load(recordsAdmin, taskId)).apply.run).toMatchObject({ id: run.id, status: "error", changed: 1 });
  });

  it("gives every field of a long preview, fifty at a time, and marks those changed since", async () => {
    const targets = await many(120);
    const none = await describes("Otra persona");
    const taskId = await rule("records", [...targets, none.target()]);
    const { preview } = (await load(recordsAdmin, taskId, true)).apply;
    expect(preview.change).toMatchObject({ total: 120 });
    expect(preview.is).toBe(`${"c".repeat(120)}l`);
    const rowsAt = async (at: number[], cover = preview.cover, user = recordsAdmin) =>
      (await answer(page.loader({ request: new Request(`${ORIGIN}/tareas/${taskId}?apply=1&cover=${cover}&at=${at.join(",")}`), context: routeCtx(user, started), params: { taskId } } as any))).apply;
    const last = await rowsAt(Array.from({ length: 20 }, (_, i) => 100 + i));
    expect(last.preview).toBeNull();
    expect(last.rows).toHaveLength(20);
    expect(last.rows[19]).toMatchObject({ referenceCode: targets[119].referenceCode, before: "119 Juan Perez", after: `119 ${FORM}`, seen: preview.seen[119] });
    expect((await rowsAt([120])).rows).toMatchObject([{ referenceCode: none.code, reason: "no_variant" }]);
    await set("descriptions", (targets[100] as any).id, "title", "100 Juan Perez, vecino");
    const [moved] = (await rowsAt([100])).rows;
    expect(moved.seen).not.toBe(preview.seen[100]);
    // At most fifty, only those of the list, and none for another ruling's list.
    expect((await rowsAt(Array.from({ length: 70 }, (_, i) => i))).rows).toHaveLength(50);
    expect((await rowsAt([500, -1, 3])).rows).toHaveLength(1);
    expect((await rowsAt([1], "0000")).rows).toBeNull();
    expect(await rowsAt([1], preview.cover, authoritiesAdmin)).toBeNull();
  });

  it("leaves out whole a record edited since the preview, in any field, and lists its fields again when the step is repeated", async () => {
    const [d, untouched, other] = [await describes("Venta de Juan Perez", "Compra Juan Perez"), await describes("Carta de Juan Perez"), await describes("Pleito de Juan Perez", "Demanda Juan Perez")];
    const taskId = await rule("records", [d.target(), d.target("scope_content"), untouched.target(), other.target(), other.target("scope_content")]);
    expect(await press(recordsAdmin, taskId)).toMatchObject({ status: 302 });
    await set("descriptions", d.id, "title", "Venta de Juan Perez, corregida");
    await set("descriptions", other.id, "extent", "2 folios");
    await runWorkflow(started[0], { times: 2 });
    expect(await one("SELECT title, scope_content AS s FROM descriptions WHERE id = ?", d.id)).toEqual({ title: "Venta de Juan Perez, corregida", s: "Compra Juan Perez" });
    expect(await one("SELECT title, scope_content AS s FROM descriptions WHERE id = ?", other.id)).toEqual({ title: "Pleito de Juan Perez", s: "Demanda Juan Perez" });
    const { run, left } = await openRun(recordsAdmin, started[0].params.runId);
    expect(JSON.parse(run.recordCounts)).toEqual({ changed: 1, done: 0, left: 4 });
    expect(left.rows.map((r: any) => [r.referenceCode, r.labelKey.split(".")[1], r.reason])).toEqual([
      [d.code, "title", "changed_since"],
      [d.code, "scopeContent", "changed_since"],
      [other.code, "title", "changed_since"],
      [other.code, "scopeContent", "changed_since"],
    ]);
  });

  it("does not write a record someone saves a draft of just before the write", async () => {
    const [d, free] = [await describes("Venta de Juan Perez"), await describes("Carta de Juan Perez")];
    const e = await person({ own: true });
    const l = await linkOf(d, e);
    const draft = (type: string, id: string) =>
      env.DB.prepare("INSERT INTO drafts (id, tenant_id, record_id, record_type, user_id, snapshot, updated_at) VALUES (?, ?, ?, ?, ?, '{}', 1)").bind(crypto.randomUUID(), T, id, type, w.cat2.userId).run();
    const first = await apply(recordsAdmin, await rule("records", [d.target(), free.target()]), { db: beforeBatchOf(4, () => draft("description", d.id)) });
    expect(JSON.parse(first.record_counts)).toEqual({ changed: 1, done: 0, left: 1 });
    expect((await one("SELECT title FROM descriptions WHERE id = ?", d.id)).title).toBe("Venta de Juan Perez");
    expect((await openRun(recordsAdmin, first.id)).left.rows).toMatchObject([{ referenceCode: d.code, reason: "draft" }]);
    await env.DB.prepare("DELETE FROM drafts").run();
    const second = await apply(authoritiesAdmin, await rule("authorities", [e.target(), l.target]), {
      db: beforeBatchOf(4, async () => {
        await draft("entity", e.id);
        await draft("description", d.id);
      }),
    });
    expect(JSON.parse(second.record_counts)).toEqual({ changed: 0, done: 0, left: 2 });
  });

  it("counts each step once, however often it is repeated", async () => {
    const run = await apply(recordsAdmin, await rule("records", await many(60)), { times: 3 });
    expect(run).toMatchObject({ steps_completed: 2, total_steps: 2 });
    const undone = await revert(recordsAdmin, run.id, { times: 3 });
    expect(undone).toMatchObject({ steps_completed: 3, total_steps: 3 });
  });

  it("leaves out a field whose variants overlap, and knows the form in a list and with decomposed accents", async () => {
    const d = await describes("a b x");
    const overlap = await rule("records", [d.target()], { ruling: { form: "a b a", variants: ["x", "b a"] } });
    expect((await load(recordsAdmin, overlap, true)).apply.preview.left.rows).toMatchObject([{ referenceCode: d.code, reason: "overlap" }]);
    const e = await person({ own: true, displayName: "Juan Pérez".normalize("NFD"), nameVariants: JSON.stringify(['Juan "el Mozo"']) });
    const quoted = await rule("authorities", [e.target("name_variants")], { ruling: { form: 'Juan "el Mozo"', variants: ["Juan Moso"] } });
    expect((await load(authoritiesAdmin, quoted, true)).apply.preview).toMatchObject({ done: { total: 1 }, left: { total: 0 } });
    const accents = await rule("authorities", [e.target()], { ruling: { form: "Juan Pérez", variants: ["Juan"] } });
    expect((await load(authoritiesAdmin, accents, true)).apply.preview).toMatchObject({ done: { total: 1 }, change: { total: 0 } });
  });

  it("gives a run's message in a record's history only to those who may open the run", async () => {
    const d = await describes("Venta");
    const l = await linkOf(d, await person({ own: true }));
    const run = await apply(authoritiesAdmin, await rule("authorities", [l.target]));
    await revert(authoritiesAdmin, run.id);
    const runsFor = async (user: User) =>
      (await loadRecordHistory(drizzle(env.DB), { context: routeCtx(user), request: new Request(`${ORIGIN}/x`), recordType: "description", recordId: d.id })).entries.flatMap((x: any) => (x.run ? [x.run] : []));
    const seen = await runsFor(recordsAdmin);
    expect(seen.map((r) => r.kind)).toEqual(expect.arrayContaining(["ruling", "ruling-revert"]));
    for (const r of seen) expect(r).toMatchObject({ message: null, href: null });
    expect((await runsFor(authoritiesAdmin)).map((r) => r.message)).toEqual(expect.arrayContaining([FORM, "Undo it"]));
  });
});

// @version v0.12.0
