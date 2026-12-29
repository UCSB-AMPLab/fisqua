/**
 * Tests — the history of a record, as its page reads it
 *
 * This suite drives the loaders of the four history pages (entities,
 * places, descriptions, repositories) over real rows of the journal, the
 * operations ledger and the tasks. It pins that the three are joined by
 * time, newest first, with nothing lost or repeated where a page ends
 * among entries of the same moment; that a task the reader may not see
 * is left out and never named on the change it caused; that a journal
 * row another workspace wrote on a shared person never names a record
 * the reader cannot open, nor that workspace's run or task; that a
 * change names its fields, with the records they point at and the run
 * or the task it came from; that a field's structured value shows the
 * records it names and no id, and one the page does not know is said to
 * have changed and no more; that a change of reference code by a change
 * file is shown with both codes and the former code added, and a manifest
 * it replaced with the SHA-256 of both; that a task is linked, and its note given,
 * only when its own page opens for the reader; that a note no task
 * caused, on a shared person, is given only where it was written and to
 * stewards; that a reviewer is named only for a review that took place;
 * that a comment thread is listed when it was started and when it was
 * resolved, without its text, to those who read it and nobody else;
 * that a link between a description and a person or place is listed for
 * both, a shared person's only for the workspace's own descriptions;
 * and who may open the page.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { insertRow } from "../helpers/media-pipeline";
import en from "../../app/locales/en/descriptions";
import es from "../../app/locales/es/descriptions";
import { seedMember, seedProject, seedRepository } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { seedThread, shareFederation } from "../helpers/record-threads";
import { recordingD1 } from "../helpers/recording-d1";
import { tenantContext, userContext, type Tenant, type User } from "../../app/context";

const PAGES = {
  entities: () => import("../../app/routes/_auth.admin.entities.$id.history"),
  places: () => import("../../app/routes/_auth.admin.places.$id.history"),
  descriptions: () => import("../../app/routes/_auth.admin.descriptions.$id.history"),
  repositories: () => import("../../app/routes/_auth.admin.repositories.$id.history"),
};

async function load(kind: keyof typeof PAGES, id: string, user: User, opts: { before?: string; tenant?: Partial<Tenant>; db?: D1Database } = {}): Promise<{ status: number; data: any }> {
  const page = await PAGES[kind]();
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, importsEnabled: true, ...opts.tenant }));
  (ctx as any).cloudflare = { env: { ...env, DB: opts.db ?? env.DB } };
  const url = `https://neogranadina.fisqua.test/admin/${kind}/${id}/history${opts.before ? `?before=${encodeURIComponent(opts.before)}` : ""}`;
  try {
    return { status: 200, data: await page.loader({ request: new Request(url), context: ctx, params: { id } } as any) };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}

let admin: User, records: User, authorities: User;
let repositoryId: string;

async function change(recordType: string, recordId: string, at: number, over: Record<string, unknown> = {}): Promise<string> {
  const id = (over.id as string) ?? crypto.randomUUID();
  await insertRow("changelog", {
    record_id: recordId, record_type: recordType, user_id: admin.id, note: null, run_id: null, kind: "update", created_at: at,
    ...over,
    id, diff: JSON.stringify(over.diff ?? { notes: { old: "a", new: "b" } }),
  });
  return id;
}
async function operation(sourceId: string, targetId: string | null, at: number, over: Record<string, unknown> = {}): Promise<string> {
  const id = (over.id as string) ?? crypto.randomUUID();
  await insertRow("authority_operations", {
    federation_id: makeTenantContext().federationId, record_type: "entity", operation: "merge", source_id: sourceId, target_id: targetId,
    user_id: admin.id, detail: JSON.stringify({ reason: "Same person", movedLinks: 2 }), created_at: at, ...over, id,
  });
  return id;
}
/** The proposal of a task, which its page reads besides the task. */
const proposalRow = (taskId: string, recordId: string, citedDescriptionId: string, payload?: string) =>
  insertRow("proposal_tasks", {
    task_id: taskId, tenant_id: T, proposer_tenant_id: OTHER, kind: "change", record_type: "entity", record_id: recordId, cited_description_id: citedDescriptionId, created_at: 1,
    payload: payload ?? JSON.stringify({ action: "change", recordType: "entity", recordId, baseUpdatedAt: 1, changes: { history: "Born in Tunja" }, cited: { descriptionId: citedDescriptionId } }),
  });
async function task(recordType: string, recordId: string, at: number, over: Parameters<typeof seedTaskRow>[0]): Promise<string> {
  const id = await seedTaskRow({ kind: "authorities.proposal", subjectType: "proposal", createdAt: at, ...over });
  await insertRow("task_records", { task_id: id, record_type: recordType, record_id: recordId, access: "work" });
  return id;
}

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const person = async (name: string, flags: Partial<User>) => {
    const row = await createTestUser({ name, isAdmin: flags.isAdmin });
    return makeUserContext({ id: row.id, email: row.email, name, standing: "cataloguer", ...flags });
  };
  admin = await person("Admin", { isAdmin: true });
  records = await person("Records", { isRecordsAdmin: true });
  authorities = await person("Authorities", { isAuthoritiesAdmin: true });
  repositoryId = await seedRepository();
  await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Person A" });
  await createTestEntity({ id: "ent-b", entityCode: "ne-b00001", displayName: "Person B" });
});

describe("joining the three sources", () => {
  it("gives every entry once, newest first, across pages that end among entries of one moment", async () => {
    const projectId = await seedProject(admin.id);
    const expected: Array<{ id: string; at: number }> = [];
    // 126 entries over 14 moments, nine to each, three from every source.
    for (let moment = 1; moment <= 14; moment += 1) {
      for (let i = 0; i < 3; i += 1) {
        const at = moment * 1000;
        expected.push({ id: await change("entity", "ent-a", at), at });
        expected.push({ id: await operation(i % 2 ? "ent-a" : "ent-b", i % 2 ? "ent-b" : "ent-a", at), at });
        expected.push({ id: await task("entity", "ent-a", at, { projectId, originUserId: admin.id }), at });
      }
    }
    expected.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    // Neither another record's rows nor another type's with the same id.
    await change("entity", "ent-b", 500);
    await change("place", "ent-a", 500);

    const seen: any[] = [];
    let before: string | undefined;
    const sizes: number[] = [];
    do {
      const { data } = await load("entities", "ent-a", admin, { before });
      expect(data.latest).toBe(before === undefined);
      sizes.push(data.entries.length);
      seen.push(...data.entries);
      before = data.earlier ?? undefined;
    } while (before);
    expect(sizes).toEqual([50, 50, 26]);
    expect(seen.map((e) => e.id)).toEqual(expected.map((e) => e.id));
    expect(new Set(seen.map((e) => e.type))).toEqual(new Set(["change", "operation", "task"]));
  });

  it("offers nothing earlier when the last page is exactly full, and starts from the latest on a cursor it cannot read", async () => {
    for (let i = 0; i < 50; i += 1) await change("entity", "ent-a", 1000);
    expect((await load("entities", "ent-a", admin)).data).toMatchObject({ earlier: null, latest: true });
    const { data } = await load("entities", "ent-a", admin, { before: "nonsense" });
    expect(data.entries).toHaveLength(50);
    expect(data.latest).toBe(true);
  });

  it("reads each source through its index and in a number of statements that does not follow the entries", async () => {
    const projectId = await seedProject(admin.id);
    const statementsFor = async (n: number) => {
      for (let i = 0; i < n; i += 1) {
        await change("entity", "ent-a", i);
        await operation("ent-b", "ent-a", i);
        await task("entity", "ent-a", i, { projectId, originUserId: admin.id });
      }
      const { db, statements } = recordingD1();
      await load("entities", "ent-a", admin, { db });
      return statements;
    };
    const few = await statementsFor(1);
    expect(await statementsFor(20)).toHaveLength(few.length);
    const planOf = async (table: string) => {
      const [read] = few.filter((s) => s.sql.includes(`from "${table}"`));
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill(null)).all<{ detail: string }>();
      return plan.results.map((p) => p.detail).join("\n");
    };
    expect(await planOf("changelog")).toContain("changelog_record_idx");
    // Without collected statistics, as here, the ledger is read by the record and never through the whole federation.
    // The tasks, those that cover the record and those that caused fifty changes, are reached by their ids and never through the whole workspace.
    await createTestEntity({ id: "ent-c", entityCode: "ne-c00001" });
    for (let i = 0; i < 50; i += 1) await change("entity", "ent-c", i, { task_id: await task("entity", "ent-b", i, { projectId, originUserId: admin.id }) });
    const full = recordingD1();
    await load("entities", "ent-c", authorities, { db: full.db });
    const taskReads = full.statements.filter((s) => /"tasks"/.test(s.sql));
    expect(taskReads.some((s) => s.binds >= 50)).toBe(true);
    for (const read of taskReads) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill(null)).all<{ detail: string }>();
      expect(plan.results.map((p) => p.detail)).toContainEqual(expect.stringMatching(/^SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 \(id=\?\)/));
    }
    const ledger = await planOf("authority_operations");
    expect(ledger).toContain("authority_operations_source_idx");
    expect(ledger).toContain("authority_operations_target_idx");
    expect(ledger).not.toMatch(/authority_operations_federation_idx|SCAN authority_operations/);
  });
});

describe("tasks", () => {
  it("names a task and links it for someone who may see it, on its own entry and on the change it caused", async () => {
    const projectId = await seedProject(admin.id);
    await seedMember(projectId, authorities.id, "cataloguer");
    const doer = await createTestUser({ name: "Doer" });
    const reviewer = await createTestUser({ name: "Reviewer" });
    const id = await task("entity", "ent-a", 1000, { projectId, originUserId: admin.id, assigneeId: doer.id, reviewerId: reviewer.id, state: "in_review", reviewRequired: true });
    await change("entity", "ent-a", 2000, { user_id: doer.id, reviewed_by: reviewer.id, task_id: id });
    for (const user of [admin, authorities]) {
      const { data } = await load("entities", "ent-a", user);
      expect(data.entries).toHaveLength(2);
      expect(data.entries[0]).toMatchObject({ type: "change", person: "Doer", reviewer: "Reviewer", task: { kindLabelKey: "work:kind.authorities.proposal" } });
      expect(data.entries[1]).toMatchObject({ type: "task", id, person: "Doer", reviewer: "Reviewer", state: "in_review" });
      expect(data.entries[1].task).toEqual(data.entries[0].task);
    }
  });

  it("leaves out a task the reader may not see, and lists the change it caused without its name", async () => {
    const outsider = await createTestUser({ name: "Project owner" });
    const projectId = await seedProject(outsider.id);
    const doer = await createTestUser({ name: "Doer" });
    const id = await task("entity", "ent-a", 1000, { projectId, originUserId: outsider.id, assigneeId: doer.id });
    const changed = await change("entity", "ent-a", 2000, { user_id: doer.id, task_id: id });
    const { data } = await load("entities", "ent-a", authorities);
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]).toMatchObject({ id: changed, type: "change", person: "Doer", task: null });
    expect(JSON.stringify(data)).not.toMatch(new RegExp(`${id}|kind\\.authorities|Project owner`));
  });

  it("names a task to whoever has access to it, whatever their standing, and to no one in a workspace without the work system", async () => {
    const projectId = await seedProject(admin.id);
    // An authorities admin whose standing is Volunteer: the task's page opens for them.
    const volunteer = { ...authorities, standing: "volunteer" as const };
    const given = await task("entity", "ent-a", 1000, { projectId, originUserId: admin.id, assigneeId: volunteer.id, kind: "authorities.split", subjectType: "entity", subjectId: "ent-a" });
    await change("entity", "ent-a", 2000, { task_id: given, note: "Two people" });
    const { entries } = (await load("entities", "ent-a", volunteer)).data;
    const named = { kindLabelKey: "work:kind.authorities.split", href: `/tareas/${given}` };
    expect(entries).toMatchObject([{ type: "change", task: named, note: "Two people" }, { type: "task", id: given, task: named }]);
    // Someone else's task in a project they are not in stays hidden.
    await task("entity", "ent-b", 1000, { projectId, originUserId: admin.id });
    expect((await load("entities", "ent-b", volunteer)).data.entries).toEqual([]);
    expect((await load("entities", "ent-a", admin, { tenant: { workSystemEnabled: false } })).data.entries.map((e: any) => [e.type, e.task])).toEqual([["change", null]]);
  });

  it("links a proposal, and gives the note of its approval, only to a steward and its proposer", async () => {
    const projectId = await seedProject(admin.id);
    const proposer = { ...authorities, isCollabAdmin: true };
    const other = await createTestUser({ name: "Area admin" });
    const areaAdmin = makeUserContext({ id: other.id, email: other.email, standing: "reviewer", isAuthoritiesAdmin: true, isCollabAdmin: true });
    const id = await task("entity", "ent-a", 1000, { projectId, originUserId: proposer.id });
    const cited = await createTestDescription({ tenantId: T, repositoryId, descriptionLevel: "item", referenceCode: "co-test-9", title: "A letter" });
    await proposalRow(id, "ent-a", cited.id);
    await change("entity", "ent-a", 2000, { task_id: id, note: "Cites the private letter" });
    await operation("ent-a", "ent-b", 3000, { detail: JSON.stringify({ reason: "Cites the private letter", taskId: id }) });
    for (const user of [admin, proposer]) {
      const { entries } = (await load("entities", "ent-a", user)).data;
      expect(entries.map((e: any) => e.task?.href)).toEqual([`/tareas/${id}`, `/tareas/${id}`, `/tareas/${id}`]);
      expect(entries[0].reason).toBe("Cites the private letter");
      expect(entries[1].note).toBe("Cites the private letter");
    }
    // The area's admin sees the task on the board, and its page is a 404 for them.
    const { data } = await load("entities", "ent-a", areaAdmin);
    expect(data.entries.map((e: any) => e.task)).toEqual(Array(3).fill({ kindLabelKey: "work:kind.authorities.proposal", href: null }));
    expect(JSON.stringify(data)).not.toContain("private letter");
  });

  it("gives no link to a proposal its page cannot read", async () => {
    const projectId = await seedProject(admin.id);
    const cited = await createTestDescription({ tenantId: T, repositoryId, descriptionLevel: "item", referenceCode: "co-test-9", title: "A letter" });
    for (const payload of ["{}", "[]", '{"action":"change","changes":{}}']) {
      const id = await task("entity", "ent-a", 1000, { projectId, originUserId: admin.id });
      await proposalRow(id, "ent-a", cited.id, payload);
    }
    const { entries } = (await load("entities", "ent-a", admin)).data;
    expect(entries.map((e: any) => e.task.href)).toEqual([null, null, null]);
  });

  it("names a reviewer only when a review took place, and the one an open task waits for", async () => {
    const projectId = await seedProject(admin.id);
    const doer = await createTestUser({ name: "Doer" });
    const reviewer = await createTestUser({ name: "Reviewer" });
    const pair = { projectId, originUserId: admin.id, kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: "ent-a|ent-b", assigneeId: doer.id, reviewerId: reviewer.id };
    const waived = await task("entity", "ent-a", 1000, { ...pair, state: "done", reviewRequired: false, closedAt: 2, result: "{}" });
    await task("entity", "ent-a", 2000, { ...pair, state: "withdrawn", closedAt: 2 });
    await task("entity", "ent-a", 3000, { ...pair, state: "withdrawn", closedAt: 2, reviewerId: null, reviewerPool: "federation_stewards", stewardRequired: true });
    await task("entity", "ent-a", 4000, { ...pair, state: "done", reviewRequired: true, reviewOutcome: "edited", closedAt: 2, result: "{}" });
    await task("entity", "ent-a", 5000, { ...pair, state: "in_progress" });
    await task("entity", "ent-a", 5500, { ...pair, state: "in_review", reviewRequired: true, result: "{}" });
    await operation("ent-a", "ent-b", 6000, { operation: "separate", user_id: doer.id, detail: JSON.stringify({ reason: "Different dates", taskId: waived }) });
    const { entries } = (await load("entities", "ent-a", admin)).data;
    expect(entries.map((e: any) => [e.person, e.reviewer, e.reviewedByStewards ?? false])).toEqual([
      ["Doer", null, false],
      ["Doer", "Reviewer", false],
      // Not submitted yet, on shared records: the stewards will review it, whoever is named.
      ["Doer", null, true],
      ["Doer", "Reviewer", false],
      ["Doer", null, false],
      ["Doer", null, false],
      ["Doer", null, false],
    ]);
  });

  it("links a possible duplicate one of whose records was deleted only once it is closed", async () => {
    const projectId = await seedProject(admin.id);
    const pair = (b: string, over = {}) => task("entity", "ent-a", 1000, { projectId, originUserId: admin.id, kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: `ent-a|${b}`, ...over });
    const closed = { state: "withdrawn", closedAt: 1 } as const;
    const whole = await pair("ent-b", closed);
    const past = await pair("ent-deleted", closed);
    const open = await pair("ent-deleted");
    const hrefs = new Map((await load("entities", "ent-a", admin)).data.entries.map((e: any) => [e.id, e.task.href]));
    expect(hrefs).toEqual(new Map([[whole, `/tareas/${whole}`], [past, `/tareas/${past}`], [open, null]]));
  });

  it("gives the doer and the reviewer of the task an operation carries out, to those who see the task", async () => {
    const projectId = await seedProject(admin.id);
    const doer = await createTestUser({ name: "Doer" });
    const reviewer = await createTestUser({ name: "Reviewer" });
    const id = await task("entity", "ent-c", 1000, { projectId, originUserId: admin.id, kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: "ent-a|ent-b", assigneeId: doer.id, reviewerId: reviewer.id, state: "done", reviewRequired: true, reviewOutcome: "approved", closedAt: 2, result: "{}" });
    await operation("ent-a", "ent-b", 3000, { operation: "separate", user_id: reviewer.id, detail: JSON.stringify({ reason: "Different dates", taskId: id }) });
    expect((await load("entities", "ent-a", admin)).data.entries).toMatchObject([
      { type: "operation", operation: "separate", person: "Doer", reviewer: "Reviewer", reason: "Different dates", task: { kindLabelKey: "work:kind.authorities.duplicate-pair", href: `/tareas/${id}` } },
    ]);
    // Not on the board of someone outside the project, so the ledger's own person stands; its page opens for whoever works in authorities.
    expect((await load("entities", "ent-a", authorities)).data.entries).toMatchObject([{ type: "operation", person: "Reviewer", reviewer: null, reason: "Different dates", task: null }]);
    await operation("ent-a", "ent-b", 4000, { detail: JSON.stringify({ reason: "By hand" }) });
    expect((await load("entities", "ent-a", admin)).data.entries[0]).toMatchObject({ person: "Admin", reviewer: null, reason: "By hand", task: null });
  });
});

describe("comment threads", () => {
  const WORK = { tenant: { workSystemEnabled: true } };

  it("lists when each was started and resolved, linked and without the text, among the other entries", async () => {
    const thread = await seedThread("entity", "ent-a", authorities.id, { created_at: 1000, resolved_at: 3000, resolved_by: admin.id, text: "Secret words" });
    await seedThread("entity", "ent-a", admin.id, { parent_id: thread, created_at: 1500 });
    await seedThread("entity", "ent-a", admin.id, { created_at: 1600, deleted_at: 1700 });
    const edited = await change("entity", "ent-a", 2000);
    const { data } = await load("entities", "ent-a", authorities, WORK);
    const href = `/admin/entities/ent-a/comments#${thread}`;
    expect(data.entries).toMatchObject([
      { type: "thread", action: "resolve", at: 3000, person: "Admin", reviewer: null, href },
      { type: "change", id: edited },
      { type: "thread", action: "start", at: 1000, person: "Authorities", reviewer: null, href },
    ]);
    expect(JSON.stringify(data)).not.toContain("Secret words");
    // Not where the threads have no page.
    expect((await load("entities", "ent-a", authorities, { tenant: { workSystemEnabled: false } })).data.entries.map((e: any) => e.id)).toEqual([edited]);
    const description = await createTestDescription({ tenantId: T, repositoryId, descriptionLevel: "item", referenceCode: "co-test-t", title: "T" });
    for (const [kind, type, id] of [["descriptions", "description", description.id], ["repositories", "repository", repositoryId]] as const) {
      await seedThread(type, id, records.id);
      expect((await load(kind, id, records, WORK)).data.entries).toMatchObject([{ type: "thread", action: "start" }]);
    }
  });

  it("loses none and repeats none where a page ends among entries of one moment", async () => {
    const expected: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const id = await seedThread("entity", "ent-a", admin.id, { created_at: 1000, resolved_at: 1000, resolved_by: admin.id });
      expected.push(`${id} start`, `${id} resolve`);
    }
    for (let i = 0; i < 10; i += 1) expected.push(`${await change("entity", "ent-a", 1000)} change`);
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const { data } = await load("entities", "ent-a", admin, { before, ...WORK });
      seen.push(...data.entries.map((e: any) => (e.type === "thread" ? `${e.href.split("#")[1]} ${e.action}` : `${e.id} change`)));
      before = data.earlier ?? undefined;
    } while (before);
    expect(seen).toHaveLength(90);
    expect([...seen].sort()).toEqual([...expected].sort());
  });

  it("on a shared person, is told only to the staff of its workspace and to stewards", async () => {
    await shareFederation();
    const other = await createTestUser({ name: "Their admin", isAdmin: true, tenantId: OTHER });
    const thread = await seedThread("entity", "ent-a", other.id, { tenant_id: OTHER, resolved_at: 5, resolved_by: other.id });
    const json = JSON.stringify((await load("entities", "ent-a", authorities, WORK)).data);
    for (const hidden of [thread, "Their admin", OTHER]) expect(json).not.toContain(hidden);
    expect((await load("entities", "ent-a", admin, WORK)).data.entries).toHaveLength(2);
  });

  it("are read through the record's own index", async () => {
    const { db, statements } = recordingD1();
    await load("entities", "ent-a", admin, { db, ...WORK });
    const [read, ...more] = statements.filter((s) => /from "?comments"?/i.test(s.sql));
    expect(more).toEqual([]);
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill(null)).all<{ detail: string }>()).results.map((p) => p.detail);
    expect(plan.filter((d) => /comments/.test(d))).toEqual(Array(2).fill(expect.stringContaining("comment_entity_idx (entity_id=?")));
  });
});

describe("the links of a person or place", () => {
  const letter = (code: string, tenantId = T, repository = repositoryId) =>
    createTestDescription({ tenantId, repositoryId: repository, descriptionLevel: "item", referenceCode: code, title: `Letter ${code}` });
  const link = (descriptionId: string, at: number, kind: "link" | "unlink", record: Record<string, string>) =>
    change("description", descriptionId, at, { kind, diff: { id: "l-1", descriptionId, role: "mentioned", ...record } });

  it("are listed in the history of both sides, with the description each names", async () => {
    await createTestPlace({ id: "place-a", placeCode: "nl-a00001", displayName: "Tunja" });
    const { id } = await letter("co-test-1");
    const edited = await change("entity", "ent-a", 1500);
    const added = await link(id, 1000, "link", { entityId: "ent-a" });
    const removed = await link(id, 2000, "unlink", { entityId: "ent-a" });
    await link(id, 3000, "link", { entityId: "ent-b" });
    const place = await link(id, 4000, "link", { placeId: "place-a" });
    const record = { name: "Letter co-test-1", code: "co-test-1", href: `/admin/descriptions/${id}` };
    expect((await load("entities", "ent-a", admin)).data.entries).toMatchObject([
      { id: removed, type: "link", action: "unlink", role: "mentioned", record },
      { id: edited, type: "change" },
      { id: added, type: "link", action: "link", record },
    ]);
    expect((await load("places", "place-a", admin)).data.entries).toMatchObject([{ id: place, type: "link", record }]);
    expect((await load("descriptions", id, admin)).data.entries).toHaveLength(4);
  });

  it("are those of the workspace's own descriptions when the federation shares the record", async () => {
    await shareFederation();
    const theirs = await letter("xx-secret-1", OTHER, await seedRepository(OTHER));
    await link(theirs.id, 1000, "link", { entityId: "ent-a" });
    const ours = await link((await letter("co-test-1")).id, 2000, "link", { entityId: "ent-a" });
    expect((await load("entities", "ent-a", admin)).data.entries.map((e: any) => e.id)).toEqual([ours]);
  });

  it("are still those of its own descriptions once the workspace owns the record", async () => {
    await shareFederation();
    const theirs = await letter("xx-secret-1", OTHER, await seedRepository(OTHER));
    await link(theirs.id, 1000, "link", { entityId: "ent-a" });
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = 'ent-a'").bind(T).run();
    const ours = await link((await letter("co-test-1")).id, 2000, "link", { entityId: "ent-a" });
    expect((await load("entities", "ent-a", admin)).data.entries.map((e: any) => e.id)).toEqual([ours]);
  });

  it("are not listed one by one when a merge moved them", async () => {
    const { id } = await letter("co-test-1");
    const merged = await operation("ent-b", "ent-a", 5000);
    await link(id, 5000, "unlink", { entityId: "ent-b" });
    await link(id, 5000, "link", { entityId: "ent-a" });
    for (const record of ["ent-a", "ent-b"]) expect((await load("entities", record, admin)).data.entries).toMatchObject([{ id: merged, movedLinks: 2 }]);
  });

  it("are paged with the other entries, and read through their own index", async () => {
    const { id } = await letter("co-test-1");
    for (let i = 0; i < 30; i += 1) {
      await link(id, 1000, "link", { entityId: "ent-a" });
      await change("entity", "ent-a", 1000);
    }
    const { db, statements } = recordingD1();
    const first = (await load("entities", "ent-a", admin, { db })).data;
    const second = (await load("entities", "ent-a", admin, { before: first.earlier })).data;
    expect([first.entries.length, second.entries.length, second.earlier]).toEqual([50, 10, null]);
    expect(new Set([...first.entries, ...second.entries].map((e: any) => e.id)).size).toBe(60);
    const read = statements.find((s) => s.sql.includes("$.entityId"))!;
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill(null)).all<{ detail: string }>();
    expect(plan.results.map((p) => p.detail).join("\n")).toContain("changelog_linked_record_idx (<expr>=?");
  });
});

describe("a person shared by two workspaces", () => {
  it("never names what the reader cannot open in the rows another workspace wrote", async () => {
    const theirs = await createTestUser({ tenantId: OTHER, name: "Their editor" });
    await createTestEntity({ id: "ent-private", entityCode: "ne-p00001", displayName: "Private person" });
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = 'ent-private'").bind(OTHER).run();
    const theirRepository = await seedRepository(OTHER);
    const theirDescription = await createTestDescription({ tenantId: OTHER, repositoryId: theirRepository, descriptionLevel: "item", referenceCode: "xx-secret-1", title: "Secret title" });
    await insertRow("stewardship_runs", { id: "run-theirs", tenant_id: OTHER, kind: "import", message: "Secret import", user_id: theirs.id, status: "complete", created_at: 1 });
    const theirProject = await seedProject(theirs.id, OTHER);
    const taskId = await task("entity", "ent-a", 500, { projectId: theirProject, originUserId: theirs.id, tenantId: OTHER });

    await change("entity", "ent-a", 1000, { user_id: theirs.id, diff: { mergedInto: { old: null, new: "ent-private" } } });
    await change("entity", "ent-a", 2000, { user_id: theirs.id, kind: "link", diff: { id: "l-1", descriptionId: theirDescription.id, entityId: "ent-a", role: "mentioned" } });
    await change("entity", "ent-a", 3000, { user_id: theirs.id, run_id: "run-theirs", task_id: taskId });
    await operation("ent-private", "ent-a", 4000, { user_id: theirs.id });

    const { data } = await load("entities", "ent-a", admin);
    expect(data.entries.map((e: any) => e.type)).toEqual(["operation", "change", "link", "change"]);
    const [op, run, link, merged] = data.entries;
    expect(op.record).toEqual({ name: null, code: null, href: null });
    expect(run).toMatchObject({ run: { kind: "import", message: null, href: null }, task: null });
    expect(link.record).toEqual({ name: null, code: null, href: null });
    expect(merged.fields).toEqual([{ field: "mergedInto", before: { is: "empty" }, after: { is: "record", record: { name: null, code: null, href: null } } }]);
    expect(JSON.stringify(data)).not.toMatch(/Secret|secret|Private person|ent-private|run-theirs/);
    expect(JSON.stringify(data)).not.toContain(theirDescription.id);
    expect(JSON.stringify(data)).not.toContain(taskId);
  });

  it("resolves the records a merge, a split and a change file name inside a value, and never prints an id", async () => {
    await createTestEntity({ id: "ent-private", entityCode: "ne-p00001", displayName: "Private (the elder) person" });
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = 'ent-private'").bind(OTHER).run();
    const card = "Catalog card";
    const merged = `${card}\nMerged into Private (the elder) person (ne-p00001) on 2026-12-01`;
    await change("entity", "ent-a", 1000, { diff: { mergedInto: { old: null, new: "ent-private" }, sources: { old: card, new: merged } } });
    await change("entity", "ent-a", 2000, { diff: { sources: { old: merged, new: `${merged}\nSplit into Old name (ne-b00001) on 2026-12-02` } } });
    await change("entity", "ent-a", 3000, {
      diff: {
        functionFields: { old: { id: "fn-row-1", function: "Alcalde", dateStart: null }, new: { id: "fn-row-1", function: "Alcalde", dateStart: "1593" } },
        foldedInto: { old: null, new: [{ record: "ent-private", row: "fn-row-2" }, { record: "ent-b", row: "fn-row-3" }] },
      },
    });
    const { data } = await load("entities", "ent-a", admin);
    const closed = { name: null, code: null, href: null };
    const b = { name: "Person B", code: "ne-b00001", href: "/admin/entities/ent-b" };
    expect(data.entries.map((e: any) => e.fields)).toEqual([
      [
        { field: "functionFields", before: { is: "text", text: "Alcalde" }, after: { is: "text", text: "Alcalde; 1593" } },
        { field: "foldedInto", before: { is: "empty" }, after: { is: "records", records: [closed, b] } },
      ],
      [
        {
          field: "sources",
          before: { is: "parts", parts: [`${card}\nMerged into `, closed, " on 2026-12-01"] },
          after: { is: "parts", parts: [`${card}\nMerged into `, closed, " on 2026-12-01\nSplit into ", b, " on 2026-12-02"] },
        },
      ],
      [
        { field: "mergedInto", before: { is: "empty" }, after: { is: "record", record: closed } },
        { field: "sources", before: { is: "text", text: card }, after: { is: "parts", parts: [`${card}\nMerged into `, closed, " on 2026-12-01"] } },
      ],
    ]);
    expect(JSON.stringify(data)).not.toMatch(/the elder|ne-p00001|ent-private|fn-row/);
  });

  it("reads each line a merge or a split added whole, whatever its name holds, and leaves other text as stored", async () => {
    const closed = { name: null, code: null, href: null };
    const b = { name: "Person B", code: "ne-b00001", href: "/admin/entities/ent-b" };
    const cases: Array<[string, unknown[] | "text" | "changed"]> = [
      ["Merged into Juan (scribe) on 1593-06-01 in Lima (ne-abc234) on 2026-12-01", ["Merged into ", closed, " on 2026-12-01"]],
      ["Merged into the collection in 2002\nBox 3\nSplit into Ana (ne-b00001) on 2026-12-01", ["Merged into the collection in 2002\nBox 3\nSplit into ", b, " on 2026-12-01"]],
      ["Merged into the collection (Tunja) in 2002", "text"],
      ["Merged into the collection (ms-123456) in 2002\nBox 3", "text"],
      ["The card says: Merged into Ana (ne-b00001) on 2026-12-01", "text"],
      ["Acquired (ms-123456) on 2002-01-01", "text"],
      // A line written over, whose name cannot be told from the rest.
      ["Card\nSplit from Ana Secret (ne-abc234), see box 3\nBox 4", "changed"],
      // A record that had no code.
      ["Merged into Ana Secret (null) on 2026-12-01", ["Merged into ", closed, " on 2026-12-01"]],
      // The line ends a browser's text box writes.
      ["Card\r\nSplit from Ana (ne-b00001) on 2026-12-01\r\nBox 4", ["Card\r\nSplit from ", b, " on 2026-12-01\r\nBox 4"]],
    ];
    for (const [i, [text]] of cases.entries()) await change("entity", "ent-a", 1000 - i, { diff: { sources: { old: null, new: text } } });
    const { data } = await load("entities", "ent-a", admin);
    expect(data.entries.map((e: any) => e.fields[0].after)).toEqual(cases.map(([text, as]) => (as === "text" ? { is: "text", text } : as === "changed" ? { is: "changed" } : { is: "parts", parts: as })));
    expect(JSON.stringify(data)).not.toMatch(/scribe|Secret|ne-abc234/);
  });

  it("gives a note or a reason no task caused only in the workspace that wrote it, and to stewards", async () => {
    const theirs = await createTestUser({ tenantId: OTHER, name: "Their editor" });
    for (const [id, tenantId] of [["run-ours", T], ["run-theirs", OTHER]]) await insertRow("stewardship_runs", { id, tenant_id: tenantId, kind: "import", message: "A file", user_id: theirs.id, status: "complete", created_at: 1 });
    for (const id of ["ent-a", "ent-own"]) {
      if (id === "ent-own") {
        await createTestEntity({ id, entityCode: "ne-o00001", displayName: "Our person" });
        await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(T, id).run();
      }
      await change("entity", id, 1000, { user_id: theirs.id, kind: "create", note: `Minted from pending decision ${id}` });
      await change("entity", id, 2000, { user_id: theirs.id, run_id: "run-theirs", note: "Their file's note" });
      await change("entity", id, 3000, { user_id: theirs.id, run_id: "run-ours", note: "Our file's note" });
      await change("entity", id, 4000, { user_id: theirs.id, note: "By hand" });
      await operation(id, "ent-b", 5000, { user_id: theirs.id, detail: JSON.stringify({ reason: "Their reason" }) });
    }
    const words = async (id: string, user: User) => (await load("entities", id, user)).data.entries.map((e: any) => (e.type === "operation" ? e.reason : e.note));
    const all = (id: string) => ["Their reason", "By hand", "Our file's note", "Their file's note", `Minted from pending decision ${id}`];
    // The seed gives each workspace a federation of its own: with no other workspace in it, there is nobody to keep a note from.
    expect(await words("ent-a", authorities)).toEqual(all("ent-a"));
    const { federation_id: apart } = (await env.DB.prepare("SELECT federation_id FROM tenants WHERE id = ?").bind(OTHER).first<{ federation_id: string }>())!;
    await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(makeTenantContext().federationId, OTHER).run();
    onTestFinished(async () => void (await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(apart, OTHER).run()));
    expect(await words("ent-a", authorities)).toEqual([null, null, "Our file's note", null, null]);
    expect(await words("ent-a", admin)).toEqual(all("ent-a"));
    expect(await words("ent-own", authorities)).toEqual(all("ent-own"));
    await insertRow("federation_memberships", { id: "fm-1", federation_id: makeTenantContext().federationId, user_id: authorities.id, role: "steward", created_at: 1 });
    expect(await words("ent-a", authorities)).toEqual(all("ent-a"));
  });
});

describe("what each entry says", () => {
  let descriptionId: string;
  beforeEach(async () => {
    descriptionId = (await createTestDescription({ tenantId: T, repositoryId, descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" })).id;
  });

  it("gives the fields a change wrote with both values, naming the records they point at and leaving out the version stamps", async () => {
    const parent = await createTestDescription({ tenantId: T, repositoryId, descriptionLevel: "file", referenceCode: "co-test-0", title: "The file" });
    await change("description", descriptionId, 1000, {
      note: "Checked on the image",
      diff: {
        title: { new: "A <b>letter</b>" }, extent: { old: "", new: null }, hasDigital: { old: false, new: true }, position: { old: 3, new: 4 },
        parentId: { old: null, new: parent.id }, oldFieldName: { old: ["x", "y"], new: { a: 1 } }, updatedAt: { old: 1, new: 2 }, updatedBy: { old: "u", new: "v" },
      },
    });
    const { data } = await load("descriptions", descriptionId, records);
    expect(data.record).toEqual({ id: descriptionId, name: "A letter", code: "co-test-1" });
    expect(data.entries[0]).toMatchObject({ type: "change", action: "update", note: "Checked on the image", person: "Admin", reviewer: null, run: null });
    expect(data.entries[0].fields).toEqual([
      { field: "title", before: { is: "empty" }, after: { is: "text", text: "A <b>letter</b>" } },
      { field: "extent", before: { is: "empty" }, after: { is: "empty" } },
      { field: "hasDigital", before: { is: "flag", value: false }, after: { is: "flag", value: true } },
      { field: "position", before: { is: "text", text: "3" }, after: { is: "text", text: "4" } },
      { field: "parentId", before: { is: "empty" }, after: { is: "record", record: { name: "The file", code: "co-test-0", href: `/admin/descriptions/${parent.id}` } } },
      { field: "oldFieldName", before: { is: "changed" }, after: { is: "changed" } },
    ]);
  });

  it("names the items a change of a list removed and added, beside its two whole values", async () => {
    const codes = (...ids: string[]) => JSON.stringify(ids.map((id) => ({ provider: "agn", id })));
    await change("entity", "ent-a", 1000, {
      diff: {
        functions: { old: "Escribano\nTestigo\nTestigo\nCura", new: "Escribano\nTestigo\nAlcalde" },
        nameVariants: { old: '["Ana","Anna"]', new: '["Anna","Ana"]' },
        legacyIds: { old: codes("1", "2"), new: codes("2") },
        notes: { old: "a", new: "b" },
      },
    });
    const { fields } = (await load("entities", "ent-a", admin)).data.entries[0];
    expect(fields.map((f: any) => [f.field, f.items])).toEqual([
      ["functions", { removed: ["Testigo", "Cura"], added: ["Alcalde"] }],
      ["nameVariants", undefined],
      ["legacyIds", { removed: ["agn: 1"], added: [] }],
      ["notes", undefined],
    ]);
    expect(fields[2]).toMatchObject({ before: { is: "text", text: "agn: 1; agn: 2" }, after: { is: "text", text: "agn: 2" } });
  });

  it("reads as a list only the columns that hold one, and gives free text exactly as stored", async () => {
    await change("description", descriptionId, 1000, {
      diff: {
        dateExpression: { old: "[1593]", new: '[{"year":1593}]' }, genre: { old: "[]", new: '["Letter","Copy"]' },
        legacyIds: { old: "[]", new: '[{"provider":"atom","id":"77"}]' }, tenantId: { old: "ws-1", new: "ws-2" }, internalNotes: { old: { a: 1 }, new: null },
      },
    });
    await change("repository", repositoryId, 1000, { diff: { otherNames: { old: null, new: '["The archive"]' } } });
    await change("entity", "ent-a", 1000, { diff: { nameVariants: { old: "[]", new: '["Ana","Anna"]' }, primaryFunctionId: { old: null, new: "term-unknown" }, wikidataId: { old: null, new: "Q1" } } });
    const fieldsOf = async (kind: keyof typeof PAGES, id: string) => (await load(kind, id, admin)).data.entries[0].fields;
    const [empty, changed] = [{ is: "empty" }, { is: "changed" }];
    const text = (value: string) => ({ is: "text", text: value });
    expect(await fieldsOf("descriptions", descriptionId)).toEqual([
      { field: "dateExpression", before: text("[1593]"), after: text('[{"year":1593}]') },
      { field: "genre", before: empty, after: text("Letter; Copy") },
      { field: "legacyIds", before: empty, after: text("atom: 77") },
      { field: "tenantId", before: changed, after: changed },
      { field: "internalNotes", before: changed, after: changed },
    ]);
    expect(await fieldsOf("repositories", repositoryId)).toEqual([{ field: "otherNames", before: empty, after: text("The archive") }]);
    expect(await fieldsOf("entities", "ent-a")).toEqual([
      { field: "nameVariants", before: empty, after: text("Ana; Anna") },
      { field: "primaryFunctionId", before: changed, after: changed },
      { field: "wikidataId", before: empty, after: text("Q1") },
    ]);
  });

  it("shows a change of reference code with both codes, and the code the record leaves among its former ones", async () => {
    const kept = [{ provider: "agn", id: "x-1" }];
    await change("description", descriptionId, 1000, {
      note: "Test exchange",
      diff: {
        referenceCode: { old: "co-test-1", new: "co-test-2" },
        legacyIds: { old: JSON.stringify(kept), new: JSON.stringify([...kept, { provider: "former-reference-code", id: "co-test-1" }]) },
      },
    });
    const [entry] = (await load("descriptions", descriptionId, records)).data.entries;
    expect(entry).toMatchObject({ type: "change", action: "update", note: "Test exchange", run: null });
    expect(entry.fields).toEqual([
      { field: "referenceCode", before: { is: "text", text: "co-test-1" }, after: { is: "text", text: "co-test-2" } },
      {
        field: "legacyIds", before: { is: "text", text: "agn: x-1" }, after: { is: "text", text: "agn: x-1; former-reference-code: co-test-1" },
        items: { removed: [], added: ["former-reference-code: co-test-1"] },
      },
    ]);
  });

  it("shows a manifest replaced with the SHA-256 of both, and one whose earlier SHA-256 is not known", async () => {
    await change("description", descriptionId, 1000, { diff: { manifestSha256: { old: "a1b2", new: "c3d4" } } });
    await change("description", descriptionId, 2000, { diff: { manifestSha256: { old: null, new: "e5f6" } } });
    const { entries } = (await load("descriptions", descriptionId, records)).data;
    expect(entries.map((e: any) => e.fields)).toEqual([
      [{ field: "manifestSha256", before: { is: "empty" }, after: { is: "text", text: "e5f6" } }],
      [{ field: "manifestSha256", before: { is: "text", text: "a1b2" }, after: { is: "text", text: "c3d4" } }],
    ]);
    for (const language of [en, es]) expect(language.fields.manifestSha256).toMatch(/SHA-256/);
  });

  it("gives a creation without its fields", async () => {
    await change("description", descriptionId, 1000, { kind: "create", diff: { title: { old: null, new: "A letter" } } });
    expect((await load("descriptions", descriptionId, records)).data.entries[0]).toMatchObject({ type: "change", action: "create", fields: [] });
  });

  it("names the other record and the role of a link, linking the record for those who may open it", async () => {
    const other = await createTestDescription({ tenantId: T, repositoryId, descriptionLevel: "item", referenceCode: "co-test-2", title: "A reply" });
    await createTestPlace({ id: "pl-a", placeCode: "nl-a00001", label: "Place A", displayName: "Place A" });
    await change("description", descriptionId, 1000, { kind: "link", diff: { id: "l-1", descriptionId, entityId: "ent-a", role: "witness" } });
    await change("description", descriptionId, 2000, { kind: "unlink", diff: { id: "l-2", descriptionId, placeId: "pl-a", role: "mentioned" } });
    await change("description", descriptionId, 3000, { kind: "link", diff: { id: "l-3", descriptionAId: other.id, descriptionBId: descriptionId } });
    const asAdmin = (await load("descriptions", descriptionId, admin)).data.entries;
    expect(asAdmin).toMatchObject([
      { type: "link", action: "link", role: null, record: { name: "A reply", code: "co-test-2", href: `/admin/descriptions/${other.id}` } },
      { type: "link", action: "unlink", role: "mentioned", record: { name: "Place A", href: "/admin/places/pl-a" } },
      { type: "link", action: "link", role: "witness", record: { name: "Person A", code: "ne-a00001", href: "/admin/entities/ent-a" } },
    ]);
    const asRecords = (await load("descriptions", descriptionId, records)).data.entries;
    expect(asRecords[2].record).toEqual({ name: "Person A", code: "ne-a00001", href: null });
  });

  it("gives the message of an import and of its reversal, linked for those who work in imports", async () => {
    await insertRow("stewardship_runs", { id: "run-1", tenant_id: T, kind: "import", message: "First batch", user_id: admin.id, status: "complete", created_at: 1 });
    await insertRow("stewardship_runs", { id: "run-2", tenant_id: T, kind: "revert", message: "Wrong file", user_id: admin.id, status: "complete", reverts_run_id: "run-1", created_at: 2 });
    await change("description", descriptionId, 1000, { run_id: "run-1" });
    await change("description", descriptionId, 2000, { run_id: "run-2" });
    expect((await load("descriptions", descriptionId, admin)).data.entries.map((e: any) => e.run)).toEqual([
      { kind: "revert", message: "Wrong file", href: "/admin/imports/runs/run-2" },
      { kind: "import", message: "First batch", href: "/admin/imports/runs/run-1" },
    ]);
    expect((await load("descriptions", descriptionId, records)).data.entries[0].run).toEqual({ kind: "revert", message: "Wrong file", href: null });
    expect((await load("descriptions", descriptionId, admin, { tenant: { importsEnabled: false } })).data.entries[0].run.href).toBeNull();
  });

  it("gives an operation with its direction, the other record, the reason and the counts", async () => {
    await operation("ent-b", "ent-a", 1000);
    expect((await load("entities", "ent-a", admin)).data.entries).toMatchObject([
      { type: "operation", operation: "merge", direction: "target", record: { name: "Person B", href: "/admin/entities/ent-b" }, reason: "Same person", movedLinks: 2, person: "Admin" },
    ]);
  });
});

describe("who may open it", () => {
  it("opens to whoever opens the record, and to no one else", async () => {
    const description = await createTestDescription({ tenantId: T, repositoryId, descriptionLevel: "item", referenceCode: "co-test-9", title: "T" });
    await change("repository", repositoryId, 1000);
    expect((await load("repositories", repositoryId, records)).data.entries).toHaveLength(1);
    expect((await load("descriptions", description.id, authorities)).status).toBe(403);
    expect((await load("repositories", repositoryId, authorities)).status).toBe(403);
    expect((await load("entities", "ent-a", records)).status).toBe(403);
    expect((await load("descriptions", description.id, { ...admin }, { tenant: { id: OTHER } })).status).toBe(404);
    expect((await load("repositories", repositoryId, { ...admin }, { tenant: { id: OTHER } })).status).toBe(404);
    expect((await load("descriptions", "missing", admin)).status).toBe(404);
  });
});

// @version v0.12.0
