/**
 * Tests — the Comments pages of records
 *
 * This suite drives the loaders and actions of the four Comments pages
 * (descriptions, repositories, entities, places), and the loaders of the
 * records' own pages, which give the number of open threads for the link
 * in the header. It pins that a thread is started, answered, resolved,
 * reopened, edited and deleted through the page; that a text that is
 * empty or too long, and a comment that is gone, are answered with a
 * reason and change nothing; that on a person a federation shares the
 * loader's data holds nothing of another workspace's threads, except for
 * a steward, who is told whose each one is; who may open the pages; and
 * that volunteers may not, nor anyone in a workspace without the work
 * system.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedRepository } from "../helpers/project-volumes";
import { seedThread, shareFederation } from "../helpers/record-threads";
import { grantContext, impersonationContext, tenantContext, userContext, type Tenant, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";

const PAGES = {
  descriptions: () => import("../../app/routes/_auth.admin.descriptions.$id.comments"),
  repositories: () => import("../../app/routes/_auth.admin.repositories.$id.comments"),
  entities: () => import("../../app/routes/_auth.admin.entities.$id.comments"),
  places: () => import("../../app/routes/_auth.admin.places.$id.comments"),
};
const RECORDS = {
  descriptions: () => import("../../app/routes/_auth.admin.descriptions.$id"),
  repositories: () => import("../../app/routes/_auth.admin.repositories.$id"),
  entities: () => import("../../app/routes/_auth.admin.entities.$id"),
  places: () => import("../../app/routes/_auth.admin.places.$id"),
};
type Kind = keyof typeof PAGES;
const IDS: Record<Kind, string> = { descriptions: "d-a", repositories: "r-a", entities: "ent-a", places: "pl-a" };
const KINDS = Object.keys(IDS) as Kind[];

interface Answer {
  status: number;
  data: any;
}
async function call(page: any, fn: "loader" | "action", kind: Kind, user: User, opts: { form?: Record<string, string>; tenant?: Partial<Tenant>; id?: string } = {}): Promise<Answer> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, ...opts.tenant }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  const id = opts.id ?? IDS[kind];
  const request = new Request(`https://neogranadina.fisqua.test/admin/${kind}/${id}/comments`, opts.form ? { method: "POST", body: new URLSearchParams(opts.form) } : {});
  try {
    const out = await page[fn]({ request, context: ctx, params: { id } });
    return out?.type === "DataWithResponseInit" ? { status: out.init?.status ?? 200, data: out.data } : { status: 200, data: out };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}
const open = async (kind: Kind, user: User, opts = {}) => call(await PAGES[kind](), "loader", kind, user, opts);
const act = async (kind: Kind, user: User, form: Record<string, string>, opts = {}) => call(await PAGES[kind](), "action", kind, user, { form, ...opts });
const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE deleted_at IS NULL").first<{ n: number }>())!.n;

let admin: User, records: User, authorities: User, theirs: User;

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const person = async (name: string, flags: Partial<User>) => {
    const u = await createTestUser({ name, isAdmin: flags.isAdmin, tenantId: flags.tenantId });
    return makeUserContext({ id: u.id, email: u.email, name, standing: "cataloguer", ...flags });
  };
  admin = await person("Admin", { isAdmin: true });
  records = await person("Records", { isRecordsAdmin: true });
  authorities = await person("Authorities", { isAuthoritiesAdmin: true });
  theirs = await person("Their admin", { isAdmin: true, tenantId: OTHER });
  await seedRepository(T, IDS.repositories);
  await createTestDescription({ id: IDS.descriptions, tenantId: T, repositoryId: IDS.repositories, descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" });
  await createTestEntity({ id: IDS.entities, entityCode: "ne-a00001", displayName: "Person A" });
  await createTestPlace({ id: IDS.places, placeCode: "nl-a00001", displayName: "Place A" });
});

describe("the page", () => {
  it("starts, answers, resolves, reopens, edits and deletes on each type of record, and the record's page counts the open threads", async () => {
    for (const kind of KINDS) {
      const start = await act(kind, admin, { _action: "startThread", body: "Is the date right?" });
      expect(start).toEqual({ status: 200, data: { ok: true } });
      const first = (await open(kind, admin)).data;
      expect(first.record).toMatchObject({ id: IDS[kind] });
      expect(first.threads).toHaveLength(1);
      const [thread] = first.threads;
      expect(thread).toMatchObject({ workspace: null, resolved: null, moderated: true, comments: [{ author: "Admin", body: "Is the date right?" }] });
      const counted = async () => (await call(await RECORDS[kind](), "loader", kind, admin)).data.openThreads;
      expect(await counted()).toBe(1);

      expect((await act(kind, admin, { _action: "reply", threadId: thread.id, body: "It is." })).data).toEqual({ ok: true });
      expect((await act(kind, admin, { _action: "resolve", threadId: thread.id })).data).toEqual({ ok: true });
      expect((await open(kind, admin)).data.threads[0].resolved).toMatchObject({ by: "Admin" });
      expect(await counted()).toBe(0);
      expect((await act(kind, admin, { _action: "reopen", threadId: thread.id })).data).toEqual({ ok: true });
      expect((await act(kind, admin, { _action: "editComment", commentId: thread.id, body: "Is the year right?" })).data).toEqual({ ok: true });
      const again = (await open(kind, admin)).data.threads[0];
      expect(again.resolved).toBeNull();
      expect(again.comments.map((c: any) => c.body)).toEqual(["Is the year right?", "It is."]);
      expect((await act(kind, admin, { _action: "deleteComment", commentId: thread.id })).data).toEqual({ ok: true });
      expect((await open(kind, admin)).data.threads).toEqual([]);
    }
  });

  it("answers with the reason, and changes nothing, for a text it cannot keep, a comment that is gone and an act it does not know", async () => {
    const thread = await seedThread("entity", IDS.entities, admin.id);
    const before = await count();
    for (const body of ["   ", "x".repeat(2001)]) {
      expect(await act("entities", admin, { _action: "startThread", body })).toEqual({ status: 400, data: { ok: false, error: "length" } });
      expect(await act("entities", admin, { _action: "reply", threadId: thread, body })).toEqual({ status: 400, data: { ok: false, error: "length" } });
    }
    expect(await act("entities", admin, { _action: "reply", threadId: "gone", body: "Hello" })).toEqual({ status: 404, data: { ok: false, error: "gone" } });
    expect(await act("places", admin, { _action: "resolve", threadId: thread })).toEqual({ status: 404, data: { ok: false, error: "gone" } });
    expect(await act("entities", authorities, { _action: "editComment", commentId: thread, body: "Mine" })).toEqual({ status: 403, data: { ok: false, error: "forbidden" } });
    expect((await act("entities", admin, { _action: "publish" })).status).toBe(422);
    expect(await count()).toBe(before);
  });
});

describe("a person two workspaces share", () => {
  it("gives nothing of the other workspace's threads in the loader's data, and answers no act on one", async () => {
    await shareFederation();
    const thread = await seedThread("entity", IDS.entities, theirs.id, { tenant_id: OTHER, text: "Secret words" });
    const own = await seedThread("entity", IDS.entities, authorities.id);
    for (const data of [(await open("entities", authorities)).data, (await call(await RECORDS.entities(), "loader", "entities", authorities)).data]) {
      const json = JSON.stringify(data);
      for (const hidden of [thread, "Secret words", "Their admin", theirs.id, OTHER]) expect(json).not.toContain(hidden);
    }
    expect((await open("entities", authorities)).data.threads.map((t: any) => t.id)).toEqual([own]);
    for (const form of [{ _action: "reply", threadId: thread, body: "Hello" }, { _action: "resolve", threadId: thread }, { _action: "editComment", commentId: thread, body: "x" }, { _action: "deleteComment", commentId: thread }]) {
      expect(await act("entities", authorities, form as any)).toEqual({ status: 404, data: { ok: false, error: "gone" } });
    }
  });

  it("gives a steward every workspace's threads, says whose each is, and offers them the deletion of no one else's comment there", async () => {
    await shareFederation();
    const thread = await seedThread("entity", IDS.entities, theirs.id, { tenant_id: OTHER });
    const { data } = await open("entities", admin);
    expect(data.threads).toMatchObject([{ id: thread, workspace: expect.any(String), moderated: false }]);
    expect((await call(await RECORDS.entities(), "loader", "entities", admin)).data.openThreads).toBe(1);
    expect((await act("entities", admin, { _action: "reply", threadId: thread, body: "From the steward" })).data).toEqual({ ok: true });
    expect(await act("entities", admin, { _action: "deleteComment", commentId: thread })).toEqual({ status: 403, data: { ok: false, error: "forbidden" } });
    const there = { tenant: { id: OTHER, slug: "other" } };
    expect((await open("entities", { ...theirs }, there)).data.threads[0].comments.map((c: any) => c.author)).toEqual(["Their admin", "Admin"]);
  });
});

describe("who may open it", () => {
  it("opens to whoever opens the record, and to no one else", async () => {
    const volunteer = makeUserContext({ id: records.id, standing: "volunteer" });
    const refused: Array<[Kind, User, number, object?]> = [
      ["descriptions", authorities, 403],
      ["repositories", authorities, 403],
      ["entities", records, 403],
      ["places", records, 403],
      ...KINDS.map((k): [Kind, User, number] => [k, volunteer, 403]),
      ...KINDS.map((k): [Kind, User, number, object] => [k, admin, 404, { tenant: { workSystemEnabled: false } }]),
      ["entities", admin, 404, { tenant: { authoritiesEnabled: false } }],
      ["descriptions", admin, 404, { tenant: { id: OTHER } }],
      ["repositories", admin, 404, { tenant: { id: OTHER } }],
      ["entities", admin, 404, { id: "missing" }],
    ];
    for (const [kind, user, status, opts] of refused) {
      expect([kind, (await open(kind, user, opts)).status]).toEqual([kind, status]);
      expect([kind, (await act(kind, user, { _action: "startThread", body: "Hello" }, opts)).status]).toEqual([kind, status]);
    }
    expect(await count()).toBe(0);
    expect((await open("descriptions", records)).status).toBe(200);
    expect((await open("places", authorities)).status).toBe(200);
  });

  it("gives the record's page no count, and so no link, without the work system", async () => {
    await seedThread("entity", IDS.entities, admin.id);
    expect((await call(await RECORDS.entities(), "loader", "entities", admin, { tenant: { workSystemEnabled: false } })).data.openThreads).toBeNull();
  });
});

// @version v0.12.0
