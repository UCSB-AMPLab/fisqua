/**
 * Tests — the page of a heading, and the comments on a task
 *
 * This suite drives a heading's page (`/tareas/:taskId`) through its
 * loader and action. It pins that:
 *
 *   - the page gives the heading, what the index says of it apart from
 *     what people wrote, the manuscript, similar records by name or sort
 *     form, and the descriptions that mention it, all of the workspace;
 *   - an admin of authorities takes and finishes one; a cataloguer's
 *     answer is approved by an admin, and never by the cataloguer; an
 *     answer with fields missing names them and changes nothing;
 *   - a topic makes no record, and a name that exists is refused until
 *     the person confirms it;
 *   - another workspace, and a volunteer, open neither the page nor its
 *     comments, and no list or card names the heading to them;
 *   - whoever is answering a heading can search the records to link, and
 *     nobody can by naming a task they are not answering;
 *   - the people offered as reviewer can all approve the answer, open the
 *     task and search the records: admins of authorities, or the
 *     federation's stewards when it makes a shared record, and never a
 *     volunteer; the project's waiting work names a heading only to
 *     someone who opens it;
 *   - My work and the board name a heading only to someone who opens it or
 *     may take it, and give no note of one that is not named;
 *   - whoever may take a heading nobody holds opens it and comments on it,
 *     does nothing else to it, and is told nothing of it; once someone
 *     else holds it, it closes to them; the backlog names it to no other;
 *   - everyone who opens the task writes on it, only its author edits a
 *     comment, its author or an admin deletes it, and a closed task's
 *     comments are read and not changed; a possible duplicate takes them
 *     as well, and no other kind does; someone who opened it only as its
 *     doer or reviewer writes nothing once it is no longer theirs;
 *   - a comment is told to the doer, the reviewer and earlier writers
 *     who still open the task, never its author, in one digest line.
 *
 * It also pins that a reviewer is given the citation submitted, whichever
 * answer holds it; that a description catalogued after the heading was
 * filed is found by its code; that a link is given only to a page the
 * person opens; and that the digest names a heading only to someone who
 * still opens it, and a merged pair to whoever is told of a comment on it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember, seedProject, seedRepository } from "../helpers/project-volumes";
import { racingDb } from "../helpers/racing-d1";
import { seedTaskRow } from "../helpers/task-envelope";
import { seedRoleLists } from "../helpers/vocabulary";
import { grantContext, impersonationContext, tenantContext, userContext, type Tenant, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { fileHeadingTask } from "../../app/lib/tasks/headings.server";
import { taskCards } from "../../app/lib/tasks/board.server";
import { openableTasks } from "../../app/lib/tasks/open.server";
import { loadHomeWork } from "../../app/lib/work-pages.server";
import { runNotificationSweep } from "../../app/lib/notification-sweep.server";

const db = () => drizzle(env.DB);
const all = async (query: string, ...binds: unknown[]) => (await env.DB.prepare(query).bind(...binds).all<Record<string, any>>()).results;
const run = (query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).run();
const tenant = (over: Partial<Tenant> = {}) => makeTenantContext({ id: T, workSystemEnabled: true, authoritiesEnabled: true, volunteersEnabled: true, ...over });

async function ctxFor(user: User, over: Partial<Tenant> = {}, DB: D1Database = env.DB) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant(over));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env: { ...env, DB } };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return ctx;
}

async function outcome(go: () => Promise<any>): Promise<{ status: number; data: any }> {
  try {
    const out = await go();
    return out instanceof Response ? { status: out.status, data: await out.json() } : { status: 200, data: out };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}

async function page(user: User, taskId: string, form?: Record<string, string>, over: Partial<Tenant> = {}, DB: D1Database = env.DB) {
  const route: any = await import("../../app/routes/_auth.tareas.$taskId");
  const [held] = await all("SELECT write_id FROM tasks WHERE id = ?", taskId);
  const request = new Request(`https://neogranadina.fisqua.test/tareas/${taskId}`, form ? { method: "POST", body: new URLSearchParams({ writeId: held.write_id, ...form }) } : {});
  const args = { request, context: await ctxFor(user, over, DB), params: { taskId } };
  return outcome(() => (form ? route.action(args) : route.loader(args)));
}

const state = async (id: string) => (await all("SELECT state FROM tasks WHERE id = ?", id))[0].state;

let admin: User, admin2: User, cat: User, vol: User, stranger: User;

async function person(name: string, over: Partial<User>, tenantId = T) {
  const row = await createTestUser({ name, tenantId });
  await run("UPDATE users SET is_authorities_admin = ?, locale = 'en' WHERE id = ?", over.isAuthoritiesAdmin ? 1 : 0, row.id);
  if (over.standing) await run("INSERT OR REPLACE INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)", tenantId, row.id, over.standing);
  return makeUserContext({ id: row.id, email: row.email, name, tenantId, ...over });
}

async function file(heading: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  const out = await fileHeadingTask({ db: db(), tenant: tenant(), now: 1000 }, {
    heading: { heading: "Test, Ana", proposedType: "person", proposedRole: "mentioned", evidenceRef: "TEST 1", ...heading } as never,
    load: "Test index",
    quotations: [{ text: "See Test, A.", quote: "Test, Ana, 12", quoteRef: "TEST 1" }],
    ...over,
  });
  if (!out.ok) throw new Error(JSON.stringify(out));
  return out.taskId;
}

/** A heading given to someone, with the project open to them. */
async function given(to: User, heading?: Record<string, unknown>) {
  const id = await file(heading);
  const [{ project_id }] = await all("SELECT project_id FROM tasks WHERE id = ?", id);
  await seedMember(project_id, to.id, "cataloguer").catch(() => undefined);
  await run("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1000 WHERE id = ?", to.id, admin2.id, id);
  return id;
}

/** The record search, naming a task. */
const search = async (user: User, taskId: string, path: "entities" | "places" = "entities", q = "Ana") => {
  const route: any = path === "entities" ? await import("../../app/routes/_auth.admin.entities") : await import("../../app/routes/_auth.admin.places");
  const request = new Request(`https://neogranadina.fisqua.test/admin/${path}?_search=true&q=${encodeURIComponent(q)}&taskId=${taskId}`);
  return outcome(async () => route.loader({ request, context: await ctxFor(user), params: {} }));
};

const CREATE = { intent: "submit", answer: "create", recordType: "person", name: "Ana Test", surname: "Test", givenName: "Ana", office: "test office", citedDescriptionId: "d-a", citedNameAsWritten: "Test, Ana", citedRole: "mentioned" };

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  await run("UPDATE federations SET shared_authorities_enabled = 0");
  await run("UPDATE tenants SET entity_code_prefix = 'qa', place_code_prefix = 'qb' WHERE id = ?", T);
  admin = await person("Admin", { isAuthoritiesAdmin: true, standing: "reviewer" });
  admin2 = await person("Second admin", { isAuthoritiesAdmin: true, standing: "reviewer" });
  cat = await person("Cataloguer", { standing: "cataloguer" });
  vol = await person("Volunteer", { standing: "volunteer" });
  stranger = await person("Stranger", { isAuthoritiesAdmin: true, standing: "reviewer" }, OTHER);
  await seedRepository(T, "r-a");
  await createTestDescription({ id: "d-a", tenantId: T, repositoryId: "r-a", descriptionLevel: "item", referenceCode: "TEST 1", title: "A letter" });
  await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, [
    { list: "entity_role", code: "mentioned", position: 1 },
    { list: "place_role", code: "mentioned", position: 1 },
  ]);
});

describe("the page of a heading", () => {
  it("gives the heading, the index's words, the manuscript and similar records of the workspace", async () => {
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Ana Test", sortName: "Test, Ana" });
    const id = await given(cat, { uncertain: true, externalCandidates: [{ scheme: "lcsh", id: "sh-test-1", label: "Fasting" }] });
    const { status, data } = await page(cat, id);
    expect(status).toBe(200);
    expect(data).toMatchObject({
      page: "heading",
      heading: { heading: "Test, Ana", proposedType: "person", uncertain: true, candidates: [{ id: "sh-test-1", href: "https://id.loc.gov/authorities/subjects/sh-test-1" }] },
      cited: { id: "d-a", referenceCode: "TEST 1" },
      quotations: [{ body: "See Test, A.", quote: "Test, Ana, 12", isSystem: true }],
      comments: { list: [], open: true, refIds: {} },
      opens: { records: false, authorities: false },
      answer: null,
      filer: "Test index",
      may: { answer: true, review: false, approve: false },
      waived: { create: false, other: false },
    });
    expect(data.similar.map((r: any) => r.id)).toEqual(["ent-a"]);
  });

  it("is taken and finished by an admin of authorities, and a topic makes no record", async () => {
    const id = await file({ heading: "Fasting", proposedType: "topic" });
    expect(await page(admin, id, { intent: "take" })).toMatchObject({ status: 200 });
    expect((await page(admin, id)).data.waived).toEqual({ create: true, other: true });
    expect(await page(admin, id, { intent: "submit", answer: "topic", topicName: "Fasting" })).toEqual({ status: 200, data: { ok: true } });
    expect(await state(id)).toBe("done");
    expect(await all("SELECT id FROM entities")).toEqual([]);
    expect((await page(admin, id)).data).toMatchObject({ answer: { answer: "topic", name: "Fasting" }, record: null, may: { answer: false } });
  });

  it("names the fields an answer lacks, and changes nothing", async () => {
    const id = await given(admin);
    const errors = async (form: Record<string, string>) => {
      const out = await page(admin, id, { intent: "submit", ...form });
      expect(out).toMatchObject({ status: 400, data: { reason: "invalid_result" } });
      return Object.keys(out.data.errors);
    };
    expect(await errors({})).toEqual(["answer"]);
    expect(await errors({ answer: "not_needed", reason: " " })).toEqual(["reason"]);
    expect(await errors({ answer: "topic" })).toEqual(["topicName"]);
    expect(await errors({ answer: "link" })).toEqual(["recordId"]);
    expect(await errors({ ...CREATE, office: "" })).toEqual(["office"]);
    expect(await state(id)).toBe("assigned");
  });

  it("has a cataloguer's answer approved by an admin, and not by the cataloguer", async () => {
    const id = await given(cat);
    expect(await page(cat, id, CREATE)).toEqual({ status: 200, data: { ok: true } });
    expect(await state(id)).toBe("in_review");
    expect(await all("SELECT id FROM entities")).toEqual([]);
    expect((await page(cat, id, { intent: "approve" })).data.ok).toBe(false);
    expect((await page(cat, id)).data.may).toMatchObject({ review: false, approve: false });
    expect((await page(admin, id)).data).toMatchObject({ may: { review: true, approve: true }, answer: { answer: "create", record: { name: "Ana Test" } } });
    expect(await page(admin, id, { intent: "approve" })).toEqual({ status: 200, data: { ok: true } });
    expect((await page(cat, id)).data).toMatchObject({ record: { name: "Ana Test", type: "entity" }, answer: { answer: "create" } });
    expect(await all("SELECT role FROM description_entities WHERE description_id = 'd-a'")).toEqual([{ role: "mentioned" }]);
  });

  it("gives the citation submitted, whichever answer holds it, and links what the person opens", async () => {
    await run("UPDATE users SET is_records_admin = 1 WHERE id = ?", admin.id);
    admin = { ...admin, isRecordsAdmin: true };
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Someone" });
    const { citedDescriptionId: _, ...typed } = CREATE;
    const link = { intent: "submit", answer: "link", recordType: "entity", recordId: "ent-a", citedReference: "TEST 1", citedRole: "mentioned", citedNameAsWritten: "As written" };
    for (const form of [{ ...typed, citedReference: "TEST 1", citedNameAsWritten: "As written" }, link]) {
      const id = await given(cat, { evidenceRef: "TEST 99" });
      expect(await page(cat, id, form)).toEqual({ status: 200, data: { ok: true } });
      expect((await page(admin, id)).data).toMatchObject({
        answer: { cited: { descriptionId: "d-a", role: "mentioned", nameAsWritten: "As written", referenceCode: "TEST 1", title: "A letter" } },
        opens: { records: true, authorities: true },
        comments: { refIds: { "TEST 1": "d-a" } },
      });
    }
  });

  it("says when the manuscript submitted no longer exists, and asks for another one or none", async () => {
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Someone" });
    await createTestDescription({ id: "d-b", tenantId: T, repositoryId: "r-a", descriptionLevel: "item", referenceCode: "TEST 2", title: "Another letter" });
    const link = { answer: "link", recordType: "entity", recordId: "ent-a", citedRole: "mentioned", citedNameAsWritten: "As written" };
    const id = await given(cat, { evidenceRef: "TEST 99" });
    expect(await page(cat, id, { intent: "submit", ...link, citedReference: "TEST 2" })).toEqual({ status: 200, data: { ok: true } });
    expect((await page(admin, id)).data.answer.cited).toMatchObject({ descriptionId: "d-b", missing: false });
    await run("DELETE FROM descriptions WHERE id = 'd-b'");
    expect((await page(admin, id)).data.answer.cited).toMatchObject({ descriptionId: "d-b", referenceCode: null, missing: true });
    expect((await page(admin, id, { intent: "approve" })).data).toMatchObject({ ok: false, reason: "subject_not_found" });
    const kept = await page(admin, id, { intent: "edit", note: "Checked", ...link, citedDescriptionId: "d-b" });
    expect(kept).toMatchObject({ status: 400, data: { errors: { "cited.descriptionId": ["required"] } } });
    expect(await page(admin, id, { intent: "edit", note: "Checked", ...link, citedReference: "TEST 1" })).toEqual({ status: 200, data: { ok: true } });
    expect(await all("SELECT description_id FROM description_entities")).toEqual([{ description_id: "d-a" }]);
  });

  it("finds the manuscript of the code once it is catalogued", async () => {
    const id = await given(cat, { evidenceRef: "TEST 2" });
    expect((await page(cat, id)).data).toMatchObject({ cited: null, citedFixed: false });
    await createTestDescription({ id: "d-b", tenantId: OTHER, repositoryId: await seedRepository(OTHER, "r-b"), descriptionLevel: "item", referenceCode: "TEST 2", title: "Elsewhere" });
    expect((await page(cat, id)).data.cited).toBeNull();
    await createTestDescription({ id: "d-c", tenantId: T, repositoryId: "r-a", descriptionLevel: "item", referenceCode: "TEST 2", title: "A later letter" });
    expect((await page(cat, id)).data).toMatchObject({ cited: { id: "d-c", title: "A later letter" }, citedFixed: false });
  });

  it("closes to someone who has become a volunteer", async () => {
    const id = await given(cat);
    await run("UPDATE tasks SET reviewer_id = ? WHERE id = ?", vol.id, id);
    for (const user of [{ ...cat, standing: "volunteer" as const }, vol]) {
      expect((await page(user, id)).status).toBe(404);
      expect((await page(user, id, { _action: "addComment", body: "Hello" })).status).toBe(404);
      expect([...(await openableTasks(db(), await ctxFor(user), [{ task: { id }, href: `/tareas/${id}` }]))]).toEqual([]);
    }
  });

  it("refuses a name that exists until the person confirms it, and links the record that exists", async () => {
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Ana Test" });
    const id = await given(admin);
    expect(await page(admin, id, CREATE)).toMatchObject({ status: 409, data: { reason: "record_exists" } });
    expect(await page(admin, id, { intent: "submit", answer: "link", recordType: "entity", recordId: "ent-a", citedDescriptionId: "d-a", citedRole: "mentioned" })).toEqual({ status: 200, data: { ok: true } });
    expect(await all("SELECT entity_id FROM description_entities")).toEqual([{ entity_id: "ent-a" }]);
    const other = await given(admin);
    expect(await page(admin, other, { ...CREATE, confirmNew: "1" })).toEqual({ status: 200, data: { ok: true } });
  });

  it("opens to nobody of another workspace and to no volunteer, and no list names it to them", async () => {
    const id = await file();
    for (const form of [undefined, { intent: "take" }, { _action: "addComment", body: "Hello" }] as (Record<string, string> | undefined)[]) {
      expect((await page(stranger, id, form, { id: OTHER })).status).toBe(404);
      expect([403, 404]).toContain((await page(vol, id, form)).status);
    }
    expect(await all("SELECT id FROM comments WHERE author_id IS NOT NULL")).toEqual([]);
    const card = [{ task: { id }, href: `/tareas/${id}` }];
    expect([...(await openableTasks(db(), await ctxFor(admin), card))]).toEqual([id]);
    expect([...(await openableTasks(db(), await ctxFor(stranger, { id: OTHER }), card))]).toEqual([]);
    expect([...(await openableTasks(db(), await ctxFor(vol), card))]).toEqual([]);
    const scope = (u: User, workspace: string) => ({ userId: u.id, workspaces: [{ id: workspace, slug: "x", name: "X", origin: "", current: true, seesAll: true }] });
    const cards = async (u: User, workspace: string) => JSON.stringify(await taskCards(db(), scope(u, workspace) as never, { states: ["backlog"], limit: 50 }, { now: 2000 }));
    expect(await cards(admin, T)).toContain("Test, Ana");
    expect(await cards(stranger, OTHER)).not.toContain("Test, Ana");
  });

  it("is counted on Home in the doer's work and in the admins' reviews", async () => {
    const id = await given(cat);
    const home = async (user: User) => loadHomeWork(new Request("https://neogranadina.fisqua.test/"), (await ctxFor(user)) as never);
    expect(await home(cat)).toMatchObject({ myWork: 1 });
    expect(await home(admin)).toMatchObject({ toReview: 0 });
    await page(cat, id, CREATE);
    expect(await home(admin)).toMatchObject({ toReview: 1 });
  });

  it("lets whoever is answering it search the records, and nobody else by naming it", async () => {
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Ana Test" });
    const id = await given(cat);
    const other = await person("Other cataloguer", { standing: "cataloguer" });
    expect((await search(cat, id)).status).toBe(200);
    expect((await search(cat, id, "places")).status).toBe(200);
    expect((await search(other, id)).status).not.toBe(200);
    expect((await search(cat, id, "entities", "A")).data).toEqual([]);
    expect((await search(cat, id, "entities", "%%")).data).toEqual([]);
    expect((await search(cat, id, "places", "__")).data).toEqual([]);
    // A reviewer who can only send the answer back chooses no record; an admin of authorities does.
    const reviewer = await person("Plain reviewer", { standing: "reviewer" });
    await run("UPDATE tasks SET state = 'in_review', review_required = 1, reviewer_id = ? WHERE id = ?", reviewer.id, id);
    expect((await search(reviewer, id)).status).not.toBe(200);
    expect((await search(admin, id)).status).toBe(200);
    expect((await search(cat, id)).status).not.toBe(200);
    expect((await search(cat, "no-such-task")).status).not.toBe(200);
    await run("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE id = ?", id);
    expect((await search(cat, id)).status).not.toBe(200);
  });
});

describe("changing who reviews a heading", () => {
  const reviewers = async (user: User, taskId: string, form?: Record<string, string>) => {
    const route: any = await import("../../app/routes/api.tasks.$taskId.reviewer");
    const [held] = await all("SELECT write_id FROM tasks WHERE id = ?", taskId);
    const request = new Request("https://neogranadina.fisqua.test/x", form ? { method: "POST", body: new URLSearchParams({ writeId: held.write_id, ...form }) } : {});
    const args = { request, context: await ctxFor(user), params: { taskId } };
    return outcome(() => (form ? route.action(args) : route.loader(args)));
  };
  const names = async (user: User, taskId: string) => (await reviewers(user, taskId)).data.people.map((p: any) => p.name).sort();
  const waiting = async (user: User, taskId: string) => {
    const [{ project_id }] = await all("SELECT project_id FROM tasks WHERE id = ?", taskId);
    const route: any = await import("../../app/routes/_auth.projects.$id.pendientes");
    return outcome(async () => route.loader({ request: new Request("https://neogranadina.fisqua.test/x"), context: await ctxFor(user), params: { id: project_id } }));
  };
  const leads = async (user: User, taskId: string) => {
    const [{ project_id }] = await all("SELECT project_id FROM tasks WHERE id = ?", taskId);
    await seedMember(project_id, user.id, "lead").catch(() => undefined);
  };
  const steward = async () => {
    const one = await person("Steward", { standing: "reviewer" });
    await run("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'steward', 1)", crypto.randomUUID(), one.id, DEFAULT_TEST_FEDERATION_ID);
    return one;
  };
  const topic = { intent: "submit", answer: "topic", topicName: "Fasting" };

  it("offers those who may approve the answer, and never a volunteer; the one chosen opens it and searches", async () => {
    const helper = await person("Volunteer admin", { isAuthoritiesAdmin: true, standing: "volunteer" });
    const lead = await person("Lead", { standing: "cataloguer" });
    await person("Plain reviewer", { standing: "reviewer" });
    for (const answer of [topic, CREATE]) {
      const id = await given(cat);
      await leads(lead, id);
      expect(await page(cat, id, answer)).toEqual({ status: 200, data: { ok: true } });
      expect(await names(lead, id)).toEqual(["Admin", "Second admin"]);
      expect((await reviewers(lead, id, { reviewerId: helper.id })).data).toMatchObject({ ok: false, reason: "cannot" });
      expect((await reviewers(lead, id, { reviewerId: admin.id })).data).toEqual({ ok: true });
      expect((await page(lead, id)).data.reviewerChange).toMatchObject({ taskId: id, name: "Admin", cannot: false });
      expect((await page(cat, id)).data.reviewerChange).toBeNull();
      expect((await page(admin, id)).data).toMatchObject({ reviewer: "Admin", may: { review: true, approve: true } });
      expect((await search(admin, id)).status).toBe(200);
      await run("UPDATE users SET is_authorities_admin = 0 WHERE id = ?", admin.id);
      expect((await page(lead, id)).data.reviewerChange).toMatchObject({ cannot: true });
      await run("UPDATE users SET is_authorities_admin = 1 WHERE id = ?", admin.id);
    }
  });

  it("leaves a shared record to the stewards, also when the sharing began after the answer", async () => {
    const one = await steward();
    const id = await given(cat);
    expect(await page(cat, id, CREATE)).toEqual({ status: 200, data: { ok: true } });
    const own = await given(cat);
    expect(await page(cat, own, topic)).toEqual({ status: 200, data: { ok: true } });
    await run("UPDATE federations SET shared_authorities_enabled = 1");
    expect(await names(admin, own)).toEqual(["Admin", "Second admin"]);
    expect(await names(admin, id)).toEqual(["Steward"]);
    // The steward belongs to no project of the workspace and administers nothing in it.
    const queue: any = await import("../../app/routes/_auth.por-revisar");
    const { data: review } = await outcome(async () => queue.loader({ request: new Request("https://neogranadina.fisqua.test/por-revisar"), context: await ctxFor(one), params: {} }));
    expect(review.open.map((c: any) => [c.task.id, c.record.label])).toEqual([[id, "Test, Ana"]]);
    expect((await loadHomeWork(new Request("https://neogranadina.fisqua.test/"), (await ctxFor(one)) as any)).toReview).toBe(1);
    expect((await page(admin, id)).data.may).toMatchObject({ approve: false });
    expect((await reviewers(admin, id, { reviewerId: one.id })).data).toEqual({ ok: true });
    expect((await page(one, id)).data).toMatchObject({ reviewerChange: { name: "Steward", cannot: false }, may: { approve: true } });
    expect((await search(one, id)).status).toBe(200);
    expect(await page(one, id, { intent: "approve" })).toEqual({ status: 200, data: { ok: true } });
    expect(await all("SELECT tenant_id FROM entities")).toEqual([{ tenant_id: null }]);
    // Submitted while the records are shared, it is the stewards' from the start, and stays so for the one who takes it.
    const shared = await given(cat, { heading: "Other, Ana" });
    expect(await page(cat, shared, { ...CREATE, name: "Ana Other", surname: "Other" })).toEqual({ status: 200, data: { ok: true } });
    expect((await reviewers(admin, shared)).status).toBe(403);
    expect((await page(admin, shared)).data).toMatchObject({ reviewerChange: null, reviewedByStewards: true });
    await run("UPDATE tasks SET reviewer_pool = NULL, reviewer_id = ? WHERE id = ?", one.id, shared);
    expect((await page(one, shared)).data.may).toMatchObject({ approve: true });
    expect((await search(one, shared)).status).toBe(200);
  });

  it("is listed as waiting only to those who open it", async () => {
    const id = await given(cat);
    await page(cat, id, topic);
    const lead = await person("Lead", { standing: "cataloguer" });
    await leads(lead, id);
    await leads(vol, id);
    const listed = await waiting(lead, id);
    expect(listed.data.waiting.map((c: any) => [c.task.id, c.record.label])).toEqual([[id, "Test, Ana"]]);
    expect(Object.keys(listed.data.reviewerChanges)).toEqual([id]);
    const closed = await waiting(vol, id);
    expect(closed.data).toMatchObject({ waiting: [], reviewerChanges: {}, onBoard: 1 });
    expect(JSON.stringify(closed.data)).not.toContain("Test, Ana");
  });
});

describe("a heading on My work and on the board", () => {
  const open = async (path: "mi-trabajo" | "tablero", user: User, search = "") => {
    const route: any = path === "tablero" ? await import("../../app/routes/_auth.tablero") : await import("../../app/routes/_auth.mi-trabajo");
    return (await outcome(async () => route.loader({ request: new Request(`https://neogranadina.fisqua.test/${path}${search}`), context: await ctxFor(user), params: {} }))).data;
  };
  const named = (data: unknown) => ["Test, Ana", "TEST 1", "Look again"].filter((text) => JSON.stringify(data).includes(text));

  it("is named to its doer, with the note it was sent back with, until they become a volunteer", async () => {
    const [back, done] = [await given(cat), await given(cat)];
    await page(cat, back, { intent: "submit", answer: "topic", topicName: "X" });
    expect((await page(admin, back, { intent: "send_back", note: "Look again" })).status).toBe(200);
    await run("UPDATE tasks SET state = 'done', review_required = 0, closed_at = 2 WHERE id = ?", done);
    const before = await open("mi-trabajo", cat, "?done=1");
    expect(before.toDo.map((c: any) => [c.record.label, c.href, c.volumeCode])).toEqual([["Test, Ana", `/tareas/${back}`, "TEST 1"]]);
    expect(before.sentBack[back].note).toBe("Look again");
    expect(before.done.map((c: any) => c.record.label)).toEqual(["Test, Ana"]);
    await run("UPDATE workspace_standings SET standing = 'volunteer' WHERE user_id = ?", cat.id);
    const after = await open("mi-trabajo", { ...cat, standing: "volunteer" }, "?done=1");
    for (const [cards, id] of [[after.toDo, back], [after.done, done]] as const) {
      expect(cards.map((c: any) => [c.task.id, c.href, c.volumeCode, c.record.hidden])).toEqual([[id, null, null, true]]);
    }
    expect(after.sentBack).toEqual({});
    expect(named(after)).toEqual([]);
  });

  it("is named on the board only to someone who opens it, or may take it", async () => {
    const other = await person("Other cataloguer", { standing: "cataloguer" });
    const id = await given(cat);
    const [{ project_id }] = await all("SELECT project_id FROM tasks WHERE id = ?", id);
    await seedMember(project_id, other.id, "cataloguer");
    const board = async (user: User) => (await open("tablero", user, "?closed=1")) as any;
    const cards = (data: any) => [...data.columns.flatMap((c: any) => c.cards), ...data.closed.cards].map((c: any) => [c.task.id, c.record.label, c.href]);
    expect(cards(await board(cat))).toEqual([[id, "Test, Ana", `/tareas/${id}`]]);
    expect(cards(await board(other))).toEqual([[id, null, null]]);
    expect(named(await board(other))).toEqual([]);
    await run("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL WHERE id = ?", id);
    expect(cards(await board(other))).toEqual([[id, "Test, Ana", `/tareas/${id}`]]);
    await run("UPDATE tasks SET state = 'done', assignee_id = ?, assigned_by = ?, assigned_at = 1, review_required = 0, closed_at = 2 WHERE id = ?", cat.id, admin.id, id);
    expect(cards(await board(other))).toEqual([[id, null, null]]);
  });

  it("is named on the board of another workspace to someone who opens it there", async () => {
    await run("UPDATE tenants SET federation_id = ?, crowdsourcing_enabled = 1, authorities_enabled = 1 WHERE id = ?", DEFAULT_TEST_FEDERATION_ID, OTHER);
    const staff = await person("Federation staff", { standing: "cataloguer" });
    await run("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)", crypto.randomUUID(), staff.id, DEFAULT_TEST_FEDERATION_ID);
    const out = await fileHeadingTask({ db: db(), tenant: { ...tenant(), id: OTHER }, now: 1000 }, { heading: { heading: "Elsewhere, Ana", proposedType: "person" } as never, load: "Test index" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    const [{ project_id }] = await all("SELECT project_id FROM tasks WHERE id = ?", out.taskId);
    await seedMember(project_id, staff.id, "cataloguer");
    const data: any = await open("tablero", { ...staff, worksInEveryArea: true }, `?workspace=${OTHER}`);
    expect(data.columns.flatMap((c: any) => c.cards).map((c: any) => [c.task.id, c.record.label])).toEqual([[out.taskId, "Elsewhere, Ana"]]);
  });
});

describe("a heading nobody has been given", () => {
  it("is read by whoever may take it until someone holds it, and named to nobody else", async () => {
    const id = await file();
    const [{ project_id }] = await all("SELECT project_id FROM tasks WHERE id = ?", id);
    const route: any = await import("../../app/routes/_auth.projects.$id.pendientes");
    const backlog = async (user: User, form?: Record<string, string>) => {
      const request = new Request("https://neogranadina.fisqua.test/x", form ? { method: "POST", body: new URLSearchParams(form) } : {});
      const args = { request, context: await ctxFor(user), params: { id: project_id } };
      return outcome(() => (form ? route.action(args) : route.loader(args)));
    };
    await seedMember(project_id, vol.id, "lead");
    await seedMember(project_id, cat.id, "cataloguer");
    for (const user of [admin, cat]) expect((await backlog(user)).data.backlog.map((c: any) => [c.record.label, c.href])).toEqual([["Test, Ana", `/tareas/${id}`]]);
    const { data } = await backlog(vol);
    expect(data.backlog.map((c: any) => [c.task.id, c.href, c.record])).toEqual([[id, null, { label: null, type: null, page: null, hidden: true }]]);
    for (const named of ["Test, Ana", "TEST 1"]) expect(JSON.stringify(data)).not.toContain(named);
    expect((await page(vol, id)).status).toBe(404);
    const nobody = await person("No standing", {});
    expect((await page({ ...nobody, standing: null }, id)).status).toBe(404);

    // Someone who reviews and leads as a volunteer is offered neither as its doer nor as its reviewer.
    const offered = (await backlog(admin)).data;
    expect(offered.reviewers.map((p: any) => p.id)).toEqual([vol.id]);
    expect(offered.openTo["authorities.heading"]).toEqual([cat.id]);

    // Before they take it they read it, and do nothing else to the task.
    const other = await person("Other cataloguer", { standing: "cataloguer" });
    expect((await page(cat, id)).data).toMatchObject({ may: { take: true, answer: false, review: false, approve: false, release: false, withdraw: false }, comments: { open: true } });
    expect((await search(cat, id)).status).not.toBe(200);
    const refused: Record<string, string>[] = [{ intent: "submit", answer: "topic", topicName: "X" }, { intent: "withdraw", note: "X" }, { intent: "release", note: "X" }, { intent: "approve" }];
    for (const form of refused) expect((await page(cat, id, form)).status).toBeGreaterThanOrEqual(400);
    expect(await state(id)).toBe("backlog");
    expect((await page(other, id)).status).toBe(200);
    expect(await page(other, id, { _action: "addComment", body: "Which Ana?" })).toEqual({ status: 200, data: { ok: true } });

    expect(await backlog(cat, { _action: "take", taskId: id })).toMatchObject({ status: 200, data: { ok: true } });
    expect((await page(cat, id)).data.may).toMatchObject({ take: false, answer: true });
    expect((await page(other, id)).status).toBe(404);
    expect((await page(other, id, { _action: "addComment", body: "Again" })).status).toBe(404);
  });
});

describe("notices", () => {
  const sweep = async () => {
    const sent: { to: string; html: string }[] = [];
    await runNotificationSweep(db(), { now: Date.now() + 1000, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (to, _subject, html) => void sent.push({ to, html }) });
    return sent;
  };
  const notice = (kind: string, user: User, taskId: string) => run("INSERT INTO notification_outbox (id, user_id, kind, task_id, actor_user_id, created_at) VALUES (?, ?, ?, ?, ?, 1)", crypto.randomUUID(), user.id, kind, taskId, admin2.id);

  it("name a heading only to someone who still opens it", async () => {
    const id = await given(cat);
    await run("UPDATE tasks SET reviewer_id = ? WHERE id = ?", stranger.id, id);
    await notice("task_assigned", cat, id);
    await notice("task_in_review", stranger, id);
    const sent = await sweep();
    expect(sent.map((m) => m.to)).toEqual([cat.email]);
    expect(sent[0].html).toContain("Test, Ana");
    await run("UPDATE workspace_standings SET standing = 'volunteer' WHERE user_id = ?", cat.id);
    await notice("task_assigned", cat, id);
    expect(await sweep()).toEqual([]);
  });

  it("of any task say nothing to someone whom the workspace's pages no longer admit", async () => {
    const id = await given(cat);
    const [{ project_id }] = await all("SELECT project_id FROM tasks WHERE id = ?", id);
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Ana Test" });
    await createTestEntity({ id: "ent-b", entityCode: "ne-b00001", displayName: "Ana Test" });
    const pair = await seedTaskRow({ projectId: project_id, originUserId: admin.id, assigneeId: cat.id, state: "assigned", kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: "ent-a|ent-b" });
    const tell = async () => {
      for (const task of [id, pair]) await notice("task_assigned", cat, task);
      return (await sweep()).map((m) => [m.to, m.html.includes(`/tareas/${id}"`), m.html.includes(`/tareas/${pair}"`)]);
    };
    // A project of the workspace admits them, with no standing.
    await run("DELETE FROM workspace_standings WHERE user_id = ?", cat.id);
    expect(await tell()).toEqual([[cat.email, true, true]]);
    await run("DELETE FROM project_members WHERE user_id = ?", cat.id);
    expect(await tell()).toEqual([]);
  });

  it("say nothing of a heading to someone who only may take it", async () => {
    const id = await file();
    expect((await page(cat, id, { _action: "addComment", body: "Which Ana?" })).status).toBe(200);
    expect((await page(admin, id, { _action: "addComment", body: "The older one" })).status).toBe(200);
    expect(await all("SELECT user_id FROM notification_outbox WHERE task_id = ?", id)).toEqual([]);
    // Nor are they told what was written for them while they held it.
    for (const kind of ["task_assigned", "task_comment"]) await notice(kind, cat, id);
    expect(await sweep()).toEqual([]);
  });

  it("name a pair that was merged after a comment on it", async () => {
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Ana Test" });
    await createTestEntity({ id: "ent-b", entityCode: "ne-b00001", displayName: "Ana Test" });
    const pair = await seedTaskRow({ projectId: await seedProject(admin.id), originUserId: admin.id, state: "backlog", kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: "ent-a|ent-b" });
    await run("UPDATE entities SET merged_into = 'ent-a' WHERE id = 'ent-b'");
    await notice("task_comment", admin, pair);
    const [sent] = await sweep();
    expect(sent.html).toContain("ne-a00001 · ne-b00001");
    expect(sent.html).toContain(`/tareas/${pair}"`);
  });
});

describe("comments on a task", () => {
  const say = (user: User, id: string, body: string) => page(user, id, { _action: "addComment", body });
  const mine = async (id: string) => (await all("SELECT id FROM comments WHERE task_id = ? AND author_id IS NOT NULL AND deleted_at IS NULL", id)).map((r) => r.id);

  it("are written by whoever opens it, edited by their author and deleted by the author or an admin", async () => {
    const id = await given(cat);
    expect(await say(cat, id, " Which Ana? ")).toEqual({ status: 200, data: { ok: true } });
    expect(await say(admin, id, " ")).toEqual({ status: 400, data: { ok: false, error: "length" } });
    const [commentId] = await mine(id);
    expect((await page(admin, id, { _action: "editComment", commentId, body: "X" })).data).toEqual({ ok: false, error: "forbidden" });
    expect((await page(cat, id, { _action: "editComment", commentId, body: "Which one?" })).data).toEqual({ ok: true });
    expect((await page(admin, id)).data.comments.list).toMatchObject([{ body: "Which one?", author: "Cataloguer" }]);
    expect((await page(admin, id, { _action: "deleteComment", commentId })).data).toEqual({ ok: true });
    expect((await page(cat, id, { _action: "deleteComment", commentId })).status).toBe(404);
  });

  it("are not written by a doer or a reviewer whose part in the task ended before the write", async () => {
    const id = await given(cat);
    const reader = await person("Reader", { standing: "reviewer" });
    await say(cat, id, "Which Ana?");
    const [commentId] = await mine(id);
    const late = (user: User, change: string, form: Record<string, string>) => page(user, id, form, {}, racingDb(async () => void (await run(change, id))));
    const refused = { status: 403, data: { ok: false, error: "access_changed" } };
    const given2 = `UPDATE tasks SET assignee_id = '${admin2.id}' WHERE id = ?`;
    expect(await late(cat, given2, { _action: "addComment", body: "Late" })).toEqual(refused);
    await run("UPDATE tasks SET assignee_id = ?, reviewer_id = ? WHERE id = ?", cat.id, reader.id, id);
    expect(await late(cat, given2, { _action: "editComment", commentId, body: "Late" })).toEqual(refused);
    expect(await late(reader, "UPDATE tasks SET reviewer_id = NULL WHERE id = ?", { _action: "addComment", body: "Late" })).toEqual(refused);
    await run("UPDATE tasks SET assignee_id = ? WHERE id = ?", cat.id, id);
    await run("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?", cat.id);
    expect(await say({ ...cat, standing: null }, id, "Late")).toEqual(refused);
    // An admin of authorities opens it whoever has it.
    expect((await late(admin2, `UPDATE tasks SET assignee_id = '${cat.id}' WHERE id = ?`, { _action: "addComment", body: "Mine" })).status).toBe(200);
    expect((await all("SELECT text FROM comments WHERE task_id = ? AND author_id IS NOT NULL ORDER BY created_at", id)).map((r) => r.text)).toEqual(["Which Ana?", "Mine"]);
  });

  it("cannot be reached through another task", async () => {
    const [one, two] = [await given(cat), await given(cat, { heading: "Other" })];
    await say(cat, one, "On the first");
    const [commentId] = await mine(one);
    expect((await page(cat, two, { _action: "editComment", commentId, body: "X" })).status).toBe(404);
    expect((await page(admin, two, { _action: "deleteComment", commentId })).status).toBe(404);
  });

  it("are read and not changed once the task is closed", async () => {
    const id = await given(cat);
    await say(cat, id, "Before");
    const [commentId] = await mine(id);
    await run("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE id = ?", id);
    expect((await page(cat, id)).data.comments).toMatchObject({ open: false, list: [{ body: "Before" }] });
    for (const form of [{ _action: "addComment", body: "After" }, { _action: "editComment", commentId, body: "After" }, { _action: "deleteComment", commentId }] as Record<string, string>[]) {
      expect(await page(admin, id, form)).toEqual({ status: 409, data: { ok: false, error: "closed" } });
    }
  });

  it("are taken by a possible duplicate, and by no other kind", async () => {
    const projectId = await seedProject(admin.id);
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Ana Test" });
    await createTestEntity({ id: "ent-b", entityCode: "ne-b00001", displayName: "Ana Test" });
    const pair = await seedTaskRow({ projectId, originUserId: admin.id, state: "backlog", kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: "ent-a|ent-b" });
    const split = await seedTaskRow({ projectId, originUserId: admin.id, state: "backlog", kind: "authorities.split", subjectType: "entity", subjectId: "ent-a" });
    expect(await say(admin, pair, "The same person?")).toEqual({ status: 200, data: { ok: true } });
    expect((await page(admin, pair)).data.comments.list).toMatchObject([{ body: "The same person?" }]);
    expect((await say(admin, split, "X").catch(() => ({ status: 400 }))).status).not.toBe(200);
    expect(await mine(split)).toEqual([]);
  });

  it("are told to the doer, the reviewer and earlier writers who still open the task, in one line", async () => {
    const id = await given(cat);
    await run("UPDATE tasks SET reviewer_id = ? WHERE id = ?", admin2.id, id);
    const gone = await person("Gone", { isAuthoritiesAdmin: true, standing: "reviewer" });
    for (const [n, author] of [stranger, gone].entries()) await run("INSERT INTO comments (id, tenant_id, task_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, 'Earlier', 1, 1)", `c-${n}`, T, id, author.id);
    const told = async () => (await all("SELECT user_id FROM notification_outbox WHERE kind = 'task_comment' ORDER BY user_id")).map((r) => r.user_id);
    await say(admin, id, "First");
    expect(await told()).toEqual([cat.id, admin2.id, gone.id].sort());
    await run("DELETE FROM notification_outbox");
    await say(cat, id, "Second");
    await say(cat, id, "Third");
    expect(new Set(await told())).toEqual(new Set([admin.id, admin2.id, gone.id]));
    // Someone who loses the right to open the task is told nothing by the digest.
    await run("UPDATE users SET is_authorities_admin = 0 WHERE id = ?", gone.id);
    await run("DELETE FROM workspace_standings WHERE user_id = ?", gone.id);
    const sent: { to: string; html: string }[] = [];
    await runNotificationSweep(db(), { now: Date.now() + 1000, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (to, _subject, html) => void sent.push({ to, html }) });
    expect(sent.map((m) => m.to).sort()).toEqual([admin.email, admin2.email].sort());
    for (const { html } of sent) {
      expect(html).toContain("New comments on 1 task you are taking part in");
      expect(html.split(`/tareas/${id}"`)).toHaveLength(2);
    }
  });
});

// @version v0.12.0
