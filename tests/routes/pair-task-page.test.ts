/**
 * Tests — the possible-duplicate task's page and who reaches it
 *
 * This suite drives `/tareas/:taskId` for a possible-duplicate task
 * (`app/lib/tasks/authority-task-page.server.ts`), the evidence route
 * and the volunteer's confinement against workerd's D1. It pins that:
 *
 *   - the page shows both records side by side with each side's
 *     descriptions, and says what the person may do;
 *   - the doer answers "merge" with a survivor and evidence, the answer
 *     goes to review, and an authorities admin approves it: the records
 *     are merged; approving with another survivor needs a note;
 *   - the doer may file a split task on either record, unassigned, in the
 *     workspace's standing project;
 *   - a volunteer reaches the page, the evidence route and the split page
 *     only for a task they hold; another volunteer gets a 404, and no
 *     volunteer reaches the duplicates list or a record's page;
 *   - To review lists a task with no volume to the members of its
 *     project;
 *   - anyone else, a Cataloguer with no part in the task included, gets a
 *     404, while the authorities area still opens it;
 *   - what the journal says of how a record was made is given by the
 *     rules of the record's history: a note a task wrote, only to whoever
 *     opens that task; one no task wrote, on a shared record, to the
 *     workspace whose run wrote it and to stewards; and nothing of
 *     another workspace's run but its date;
 *   - a closed task opens when one of its records was merged away or
 *     deleted since, says which and changes nothing; a record that is
 *     another workspace's keeps the page closed, a survivor that is
 *     another workspace's is not named, and the facts stored for a pair
 *     are not given once a record is deleted;
 *   - "Make a task" on a record's page files a split task on it, or a
 *     possible-duplicate task on it and the record a code names,
 *     unassigned in the standing project.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as FED, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember } from "../helpers/project-volumes";
import { seedAnsweredPair, seedHeadingTask, seedPairTask } from "../helpers/waiting-tasks";
import { openableTasks } from "../../app/lib/tasks/open.server";
import { evidenceFor } from "../helpers/merge-evidence";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { confineVolunteer } from "../../app/lib/volunteer.server";
import { pairKey } from "../../app/lib/authority-duplicates.server";
import { ensureStandingProject } from "../../app/lib/projects.server";
import { provenanceLine } from "../../app/lib/provenance-line";
import { reviewableBy } from "../../app/lib/tasks/subject-task.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";

const tenant = (id = T) => makeTenantContext({ id, name: "Neogranadina", workSystemEnabled: true, volunteersEnabled: true, authoritiesEnabled: true });

async function ctxFor(user: User, workspace = T) {
  const c: any = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, tenant(workspace));
  c.set(grantContext, null);
  c.cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: c, params: {} } as any, async () => new Response(null));
  return c;
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

async function page(user: User, taskId: string, workspace = T) {
  const route = await import("../../app/routes/_auth.tareas.$taskId");
  return route.loader({ request: new Request(`http://neogranadina.fisqua.test/tareas/${taskId}`), context: await ctxFor(user, workspace), params: { taskId } } as any) as Promise<any>;
}

async function act(user: User, taskId: string, fields: Record<string, string>) {
  const route = await import("../../app/routes/_auth.tareas.$taskId");
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  const res = (await route.action({ request: new Request(`http://neogranadina.fisqua.test/tareas/${taskId}`, { method: "POST", body }), context: await ctxFor(user), params: { taskId } } as any)) as Response;
  return { status: res.status, body: (await res.json()) as any };
}

async function confined(user: User, path: string): Promise<number> {
  const c = await ctxFor(user);
  try {
    await confineVolunteer({ request: new Request(`https://neogranadina.fisqua.test${path}`, { headers: { "Sec-Fetch-Dest": "empty" } }), context: c, params: {} } as any, async () => new Response(null));
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

const writeId = async (id: string) => (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(id).first<{ w: string }>())!.w;
const stateOf = async (id: string) => (await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(id).first<{ state: string }>())!.state;

describe("the possible-duplicate task's page", () => {
  let admin: User, cat: User, vol: User, vol2: User;
  let a: string, b: string, taskId: string, projectId: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const person = async (name: string, over: Partial<User> = {}) => storeAccess(makeUserContext({ id: (await createTestUser({ name })).id, name, ...over }));
    admin = await person("admin", { isAuthoritiesAdmin: true, standing: "cataloguer" });
    cat = await person("cat", { standing: "cataloguer" });
    vol = await person("vol", { standing: "volunteer" });
    vol2 = await person("vol2", { standing: "volunteer" });
    a = (await createTestEntity({ entityCode: "ne-pt0001", displayName: "Diego Holguín" })).id;
    b = (await createTestEntity({ entityCode: "ne-pt0002", displayName: "Diego Olguín" })).id;
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id IN (?, ?)").bind(T, a, b).run();
    projectId = (await ensureStandingProject(drizzle(env.DB), tenant(), admin.id)).id;
    await seedMember(projectId, cat.id, "member", "cataloguer");
    await seedMember(projectId, vol.id, "member", "volunteer");
    const dup = await import("../../app/lib/duplicates-page.server");
    await dup.duplicatesAction({
      request: new Request("http://neogranadina.fisqua.test/admin/decisions/duplicates", { method: "POST", body: (() => { const f = new FormData(); f.set("_action", "makeTasks"); f.set("recordKind", "entities"); f.set("pair", pairKey(a, b)); f.set("assigneeId", cat.id); return f; })() }),
      context: await ctxFor(admin),
    } as any);
    taskId = (await env.DB.prepare("SELECT id FROM tasks").first<{ id: string }>())!.id;
  });

  it("shows both records with their descriptions, and what the doer may do", async () => {
    await evidenceFor(b, a);
    const data = await page(cat, taskId);
    expect(data.page).toBe("pair");
    expect([data.a.code, data.b.code].sort()).toEqual(["ne-pt0001", "ne-pt0002"]);
    expect(data.a.descriptions.length + data.b.descriptions.length).toBeGreaterThan(0);
    expect(data.may).toMatchObject({ answer: true, review: false });
  });

  it("gives each record's outside identifiers, the people named with it and its origin, and links records only for who works in authorities", async () => {
    await env.DB.prepare("UPDATE entities SET wikidata_id = 'Q-prueba-1' WHERE id = ?").bind(a).run();
    await evidenceFor(b, a);
    const companion = (await createTestEntity({ entityCode: "ne-pt0009", displayName: "Testigo de prueba" })).id;
    await env.DB.prepare(
      "INSERT INTO description_entities (id, description_id, entity_id, role, sequence, created_at) SELECT 'de-companion', description_id, ?, 'mentioned', 1, 1 FROM description_entities WHERE entity_id = ? LIMIT 1",
    ).bind(companion, a).run();
    const forAdmin = await page(admin, taskId);
    const side = [forAdmin.a, forAdmin.b].find((r: { id: string }) => r.id === a);
    expect(side.wikidataId).toBe("Q-prueba-1");
    expect(side.entities.map((e: { id: string }) => e.id)).toContain(companion);
    expect(side.origin.createdAt).toEqual(expect.any(Number));
    expect(side.descriptions[0].roleLabels).toHaveLength(1);
    expect(forAdmin.may.openRecords).toBe(true);
    await env.DB.prepare("UPDATE tasks SET assignee_id = ? WHERE id = ?").bind(vol.id, taskId).run();
    expect((await page(vol, taskId)).may.openRecords).toBe(false);
  });

  it("takes a merge answer to review, and an authorities admin approves it", async () => {
    const result = { answer: "merge", survivorId: a, evidence: await evidenceFor(b, a), note: "Same notary" };
    expect((await act(cat, taskId, { intent: "submit", writeId: await writeId(taskId), result: JSON.stringify(result) })).body).toEqual({ ok: true });
    expect(await stateOf(taskId)).toBe("in_review");
    const review = await page(admin, taskId);
    expect(review.may.review).toBe(true);
    expect(review.result).toMatchObject({ answer: "merge", survivorId: a });
    const edited = { ...result, survivorId: b, evidence: await evidenceFor(a, b) };
    expect((await act(admin, taskId, { intent: "edit", writeId: await writeId(taskId), result: JSON.stringify(edited) })).body).toMatchObject({ ok: false, reason: "note_required" });
    expect((await act(admin, taskId, { intent: "approve", writeId: await writeId(taskId) })).body).toEqual({ ok: true });
    expect((await env.DB.prepare("SELECT merged_into AS m FROM entities WHERE id = ?").bind(b).first<{ m: string }>())!.m).toBe(a);
  });

  it("lets the doer file a split task on either record, unassigned, in the standing project", async () => {
    expect((await act(cat, taskId, { intent: "file_split", recordId: a })).body).toMatchObject({ ok: true });
    const split = await env.DB.prepare("SELECT kind, subject_id, state, project_id FROM tasks WHERE kind = 'authorities.split'").first<Record<string, string>>();
    expect(split).toEqual({ kind: "authorities.split", subject_id: a, state: "backlog", project_id: projectId });
  });

  it("admits a volunteer only to a task they hold, and keeps them off the list and record pages", async () => {
    await env.DB.prepare("UPDATE tasks SET assignee_id = ? WHERE id = ?").bind(vol.id, taskId).run();
    expect(await status(page(vol, taskId))).toBe(200);
    expect(await status(page(vol2, taskId))).toBe(404);
    expect(await confined(vol, `/tareas/${taskId}`)).toBe(200);
    expect(await confined(vol, `/admin/decisions/evidence?a=${a}&b=${b}`)).toBe(200);
    expect(await confined(vol, `/admin/entities/${a}/split`)).toBe(200);
    expect(await confined(vol, "/admin/decisions/duplicates")).toBe(404);
    expect(await confined(vol, `/admin/entities/${a}`)).toBe(404);
    const evidence = await import("../../app/routes/_auth.admin.decisions.evidence");
    const load = async (u: User) =>
      status(evidence.loader({ request: new Request(`http://neogranadina.fisqua.test/admin/decisions/evidence?a=${a}&b=${b}`), context: await ctxFor(u), params: {} } as any));
    expect(await load(vol)).toBe(200);
    expect(await load(vol2)).toBe(404);
  });

  it("closes the page to a Cataloguer with no part in the task, and keeps it open to the authorities area", async () => {
    const other = makeUserContext({ id: (await createTestUser({ name: "other" })).id, standing: "cataloguer" });
    expect(await status(page(other, taskId))).toBe(404);
    const staff: User = { ...makeUserContext({ id: (await createTestUser({ name: "staff" })).id, standing: "cataloguer" }), worksInEveryArea: true };
    expect(await status(page(staff, taskId))).toBe(200);
  });

  describe("what the journal says of how a record was made", () => {
    const journal = (id: string, recordId: string, over: { note?: string; taskId?: string; runId?: string }) =>
      env.DB.prepare("INSERT INTO changelog (id, record_id, record_type, user_id, diff, kind, note, task_id, run_id, created_at) VALUES (?, ?, 'entity', ?, '{}', 'create', ?, ?, ?, 1000)")
        .bind(id, recordId, admin.id, over.note ?? null, over.taskId ?? null, over.runId ?? null).run();
    const share = () => env.DB.prepare("UPDATE entities SET tenant_id = NULL WHERE id IN (?, ?)").bind(a, b).run();
    const originOf = (data: any, id: string) => [data.a, data.b].find((r: { id: string }) => r.id === id).origin;
    let otherAdmin: User;
    beforeEach(async () => {
      await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(FED, OTHER).run();
      otherAdmin = makeUserContext({ id: (await createTestUser({ name: "other-admin", tenantId: OTHER })).id, tenantId: OTHER, isAuthoritiesAdmin: true, standing: "cataloguer" });
      await env.DB.prepare("UPDATE tasks SET assignee_id = ? WHERE id = ?").bind(vol.id, taskId).run();
    });

    it("gives a note a task wrote only to whoever opens that task", async () => {
      await share();
      await seedHeadingTask({ id: "h-origin", name: "Encabezado de prueba" });
      await journal("cl-a", a, { note: "Nota sobre un documento reservado", taskId: "h-origin" });
      await seedPairTask({ id: "p-other", pair: [a, b], tenantId: OTHER });
      expect(originOf(await page(admin, taskId), a).journal).toMatchObject({ userName: "admin", note: "Nota sobre un documento reservado" });
      const forVolunteer = await page(vol, taskId);
      expect(originOf(forVolunteer, a).journal).toEqual({ userName: "admin", note: null, createdAt: 1000, run: null });
      const elsewhere = await page(otherAdmin, "p-other", OTHER);
      expect(originOf(elsewhere, a).journal).toMatchObject({ note: null });
      for (const data of [forVolunteer, elsewhere]) expect(JSON.stringify(data)).not.toMatch(/reservado|h-origin/);
    });

    it("gives a note no task wrote, on a shared record, to stewards, and on the workspace's own record to whoever opens it", async () => {
      await journal("cl-a", a, { note: "Nota del espacio" });
      expect(originOf(await page(vol, taskId), a).journal.note).toBe("Nota del espacio");
      await share();
      for (const user of [vol, admin]) expect(JSON.stringify(await page(user, taskId))).not.toContain("Nota del espacio");
      const steward = makeUserContext({ id: (await createTestUser({ name: "steward", isSuperAdmin: true } as any)).id, isSuperAdmin: true, isAdmin: true });
      expect(originOf(await page(steward, taskId), a).journal.note).toBe("Nota del espacio");
    });

    it("says of another workspace's run only that there was one, and keeps the reasoning of the automatic process to stewards", async () => {
      await share();
      await env.DB.prepare("INSERT INTO stewardship_runs (id, tenant_id, federation_id, kind, message, user_id, status, created_at) VALUES ('run-1', ?, ?, 'import', 'Mensaje de la importación', ?, 'complete', 900)").bind(T, FED, admin.id).run();
      await journal("cl-a", a, { note: "Nota de la importación", runId: "run-1" });
      await env.DB.prepare("INSERT INTO authority_operations (id, federation_id, record_type, operation, source_id, user_id, detail, created_at) VALUES ('op-1', ?, 'entity', 'resolve', ?, ?, ?, 800)").bind(FED, a, admin.id, JSON.stringify({ decisionSource: "agent", reasoning: "Razonamiento de prueba" })).run();
      await seedPairTask({ id: "p-other", pair: [a, b], tenantId: OTHER });
      const here = originOf(await page(admin, taskId), a);
      expect(here.journal).toMatchObject({ note: "Nota de la importación", run: { visible: true, message: "Mensaje de la importación" } });
      expect(here.pipeline).toMatchObject({ decisionSource: "agent", reasoning: null });
      const elsewhere = await page(otherAdmin, "p-other", OTHER);
      expect(originOf(elsewhere, a).journal).toMatchObject({ note: null, run: { visible: false, message: null, filename: null } });
      expect(JSON.stringify(elsewhere)).not.toMatch(/importación|Razonamiento/);
    });

    it("names no record of another workspace that this one was split from", async () => {
      await share();
      const foreign = (await createTestEntity({ entityCode: "ne-pt0010", displayName: "Registro ajeno" })).id;
      await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(OTHER, foreign).run();
      await env.DB.prepare("INSERT INTO authority_operations (id, federation_id, record_type, operation, source_id, target_id, user_id, created_at) VALUES ('op-2', ?, 'entity', 'split', ?, ?, ?, 800)").bind(FED, foreign, a, admin.id).run();
      const data = await page(admin, taskId);
      expect(originOf(data, a).splitFrom).toHaveLength(1);
      expect(JSON.stringify(data)).not.toContain(foreign);
    });
  });

  describe("a closed task whose record is gone", () => {
    const opens = async (user: User, id: string) => (await openableTasks(drizzle(env.DB), await ctxFor(user), [{ task: { id }, href: `/tareas/${id}` }])).has(id);
    const remove = async (id: string, owner: string | null, journaled = true) => {
      const [code] = (await env.DB.prepare("SELECT entity_code AS c FROM entities WHERE id = ?").bind(id).all<{ c: string }>()).results;
      const diff = Object.fromEntries(Object.entries({ id, federationId: FED, tenantId: owner, entityCode: code.c, displayName: "Nombre borrado" }).map(([k, v]) => [k, { old: v, new: null }]));
      if (journaled) await env.DB.prepare("INSERT INTO changelog (id, record_id, record_type, user_id, diff, kind, created_at) VALUES (?, ?, 'entity', ?, ?, 'delete', 2000)").bind(`del-${id}`, id, admin.id, JSON.stringify(diff)).run();
      await env.DB.prepare("DELETE FROM entities WHERE id = ?").bind(id).run();
    };
    beforeEach(async () => {
      await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 5 WHERE id = ?").bind(taskId).run();
    });

    it("opens a done merge with the merged record's code, and says it was merged", async () => {
      await seedAnsweredPair({ id: "t-merged", pair: [a, b], result: { answer: "merge", survivorId: a, note: "Nota" }, by: cat.id });
      await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(a, b).run();
      const data = await page(admin, "t-merged");
      const [left, gone] = data.a.id === a ? [data.a, data.b] : [data.b, data.a];
      expect(left.gone).toBeNull();
      expect(gone).toMatchObject({ code: "ne-pt0002", gone: "merged", goneInto: "ne-pt0001" });
      expect(data.result).toMatchObject({ answer: "merge", survivorId: a });
      expect(Object.entries(data.may).filter(([k, v]) => v && k !== "openRecords")).toEqual([]);
      expect(await opens(admin, "t-merged")).toBe(true);
    });

    it("opens a merge of two places too", async () => {
      const { createTestPlace } = await import("../helpers/places");
      for (const id of ["l1", "l2"]) await createTestPlace({ id, placeCode: `nl-pt${id}`, displayName: "Tunja" });
      await env.DB.prepare("UPDATE places SET merged_into = 'l1' WHERE id = 'l2'").run();
      await seedAnsweredPair({ id: "t-places", pair: ["l1", "l2"], recordType: "place", result: { answer: "merge", survivorId: "l1", note: "" }, by: cat.id });
      const data = await page(admin, "t-places");
      expect([data.a.gone, data.b.gone, data.b.code, data.b.goneInto]).toEqual([null, "merged", "nl-ptl2", "nl-ptl1"]);
    });

    it("opens with a deleted record's code, for whoever could open it, and offers nothing", async () => {
      await remove(b, T);
      for (const user of [admin, cat]) {
        const data = await page(user, taskId);
        const gone = data.a.id === b ? data.a : data.b;
        expect(gone).toMatchObject({ code: "ne-pt0002", name: "ne-pt0002", gone: "deleted", origin: null, descriptions: [] });
        expect(Object.entries(data.may).filter(([k, v]) => v && k !== "openRecords")).toEqual([]);
        expect(JSON.stringify(data)).not.toContain("Nombre borrado");
      }
      expect(await opens(admin, taskId)).toBe(true);
      expect(await status(page(vol2, taskId))).toBe(404);
      expect((await act(admin, taskId, { intent: "file_split", recordId: b })).body.ok).toBe(false);
    });

    it("gives only the id of a deleted record that was another workspace's, or that no journal row tells of", async () => {
      await remove(b, OTHER);
      await remove(a, T, false);
      const data = await page(admin, taskId);
      expect([data.a, data.b].map((r) => [r.code, r.gone])).toEqual([data.a.id, data.b.id].map((id) => [id, "deleted"]));
      expect(JSON.stringify(data)).not.toMatch(/ne-pt000/);
    });

    it("says nothing of a survivor that is another workspace's, in the record's sources or outside them", async () => {
      await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(FED, OTHER).run();
      const into = async (code: string, name: string, owner: string) => {
        const id = (await createTestEntity({ entityCode: code, displayName: name })).id;
        await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(owner, id).run();
        await env.DB.prepare("UPDATE entities SET tenant_id = NULL, merged_into = ?, sources = ? WHERE id = ?").bind(id, `Ficha\n${provenanceLine("Merged into", name, code, "2026-12-01")}`, a).run();
        return id;
      };
      await remove(b, T);
      const own = await into("ne-pt0008", "Registro propio", T);
      const sideA = (data: any) => (data.a.id === a ? data.a : data.b);
      expect(sideA(await page(admin, taskId))).toMatchObject({
        mergedInto: own, goneInto: "ne-pt0008", sources: { is: "parts", parts: ["Ficha\nMerged into ", { name: "Registro propio", code: "ne-pt0008" }, " on 2026-12-01"] },
      });
      const foreign = await into("ne-pt0009", "Registro ajeno", OTHER);
      const data = await page(admin, taskId);
      expect.soft(sideA(data)).toMatchObject({ gone: "merged", mergedInto: null, goneInto: null });
      expect.soft(sideA(data).sources).toEqual({ is: "parts", parts: ["Ficha\nMerged into ", { name: null, code: null, href: null }, " on 2026-12-01"] });
      for (const held of [foreign, "Registro ajeno", "ne-pt0009"]) expect.soft(JSON.stringify(data)).not.toContain(held);
      // A line written over, whose name cannot be told from the rest.
      await env.DB.prepare("UPDATE entities SET sources = 'Merged into Registro ajeno (ne-abc234), ver caja 3' WHERE id = ?").bind(a).run();
      expect.soft(JSON.stringify(await page(admin, taskId))).not.toMatch(/ajeno|ne-abc234/);
    });

    it("gives none of the facts stored for the pair once a record is deleted", async () => {
      const [first, second] = [a, b].sort();
      await env.DB.prepare("INSERT INTO duplicate_candidates (id_a, id_b, federation_id, tenant_id, facts, weight, computed_at) VALUES (?, ?, ?, ?, ?, 4, 1)")
        .bind(first, second, FED, T, JSON.stringify({ warning: null, offices: ["Oficio de prueba"], associates: [], documents: [], dates: { a: "1593", b: "1594", overlap: true }, places: [], more: { associates: 0, documents: 0, places: 0 } })).run();
      expect((await page(admin, taskId)).facts).toMatchObject({ offices: ["Oficio de prueba"] });
      await remove(b, T);
      const data = await page(admin, taskId);
      expect.soft(data.facts).toBeNull();
      expect.soft(JSON.stringify(data)).not.toMatch(/Oficio de prueba|159[34]/);
    });

    it("stays closed when the record is another workspace's, and while the task is open", async () => {
      await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(OTHER, b).run();
      expect(await status(page(admin, taskId))).toBe(404);
      expect(await opens(admin, taskId)).toBe(false);
      await seedPairTask({ id: "t-open", pair: [a, "never-there"] });
      expect(await status(page(admin, "t-open"))).toBe(404);
      expect(await opens(admin, "t-open")).toBe(false);
    });
  });

  it("lists a task with no volume in To review to a member of its project", async () => {
    const result = { answer: "apart", note: "Different fathers" };
    await act(cat, taskId, { intent: "submit", writeId: await writeId(taskId), result: JSON.stringify(result) });
    const rev = makeUserContext({ id: (await createTestUser({ name: "rev" })).id, standing: "reviewer" });
    await seedMember(projectId, rev.id, "member", "reviewer");
    const actor = await loadTaskActor(drizzle(env.DB), tenant(), rev);
    expect((await reviewableBy(drizzle(env.DB), tenant(), actor)).map((t) => t.id)).toEqual([taskId]);
  });

  it("files a split or a pair from a record's page, unassigned in the standing project", async () => {
    const dup = await import("../../app/lib/duplicates-page.server");
    const fileFrom = async (fields: Record<string, string>) => {
      const f = new FormData();
      f.set("_action", "fileFromRecord");
      f.set("recordKind", "entities");
      for (const [k, v] of Object.entries(fields)) f.set(k, v);
      return dup.duplicatesAction({ request: new Request("http://neogranadina.fisqua.test/admin/decisions/duplicates", { method: "POST", body: f }), context: await ctxFor(admin) } as any) as Promise<any>;
    };
    expect(await fileFrom({ recordId: a, kind: "split" })).toMatchObject({ ok: true });
    const c = (await createTestEntity({ entityCode: "ne-pt0003", displayName: "Diego Holguín" })).id;
    expect(await fileFrom({ recordId: a, kind: "pair", otherCode: "ne-nope" })).toEqual({ ok: false, reason: "no_such_record" });
    expect(await fileFrom({ recordId: a, kind: "pair", otherCode: "ne-pt0003" })).toMatchObject({ ok: true });
    const rows = (await env.DB.prepare("SELECT kind, subject_id, state, project_id FROM tasks WHERE id != ? ORDER BY kind").bind(taskId).all<Record<string, string>>()).results;
    expect(rows).toEqual([
      { kind: "authorities.duplicate-pair", subject_id: pairKey(a, c), state: "backlog", project_id: projectId },
      { kind: "authorities.split", subject_id: a, state: "backlog", project_id: projectId },
    ]);
  });
});

// @version v0.12.0
