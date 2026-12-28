/**
 * Tests — which comment a request may answer or change
 *
 * This suite drives the comments API of the volume screens. It pins that
 * a reply is taken only under the first comment of a thread on the same
 * entry, page or flag, wherever the write comes from, and that every
 * other parent has one answer, whether or not it exists; and that
 * editing, deleting and resolving a comment have one answer, with one
 * body, for a comment that does not exist and for one the person may not
 * read, given before the body of the request is looked at. A Volunteer
 * standing beside other access comments where no volunteers are taken.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestEntity } from "../helpers/entities";
import { insertRow } from "../helpers/media-pipeline";
import { holdVolume, seedEntry, seedMember, seedPage, seedProject, seedVolume } from "../helpers/project-volumes";
import { racingDb } from "../helpers/racing-d1";
import { seedThread } from "../helpers/record-threads";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import { createComment } from "../../app/lib/comments.server";

const db = drizzle(env.DB);
let user: User, volumeId: string, entry: string, page: string, hidden: string, hiddenEntry: string, theirs: string, theirEntry: string;

const comment = async (over: Record<string, unknown>) => {
  const id = crypto.randomUUID();
  await insertRow("comments", { id, tenant_id: T, volume_id: volumeId, author_id: user.id, text: "A test comment", created_at: 1, updated_at: 1, ...over });
  return id;
};

async function call(route: "" | ".$id" | ".$id.resolve", method: string, id: string, body: string, DB: D1Database = env.DB) {
  const mod: any = route === "" ? await import("../../app/routes/api.comments") : route === ".$id" ? await import("../../app/routes/api.comments.$id") : await import("../../app/routes/api.comments.$id.resolve");
  const context = new RouterContextProvider();
  context.set(userContext, user);
  context.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  context.set(grantContext, null);
  (context as any).cloudflare = { env: { ...env, DB } };
  const request = new Request("https://neogranadina.fisqua.test/api/comments", { method, headers: { "Content-Type": "application/json" }, ...(method === "DELETE" ? {} : { body }) });
  const res: Response = await mod.action({ request, context, params: { id } }).catch((e: unknown) => {
    if (e instanceof Response) return e;
    throw e;
  });
  return { status: res.status, body: await res.text(), type: res.headers.get("Content-Type") };
}

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ name: "Member" });
  user = makeUserContext({ id: u.id, email: u.email, standing: "cataloguer" });
  const volume = async (tenantId: string, member: boolean) => {
    const projectId = await seedProject(user.id, tenantId);
    const id = await seedVolume({ projectId, tenantId });
    await holdVolume(projectId, id, 1, tenantId);
    if (member) await seedMember(projectId, user.id, "member", "cataloguer");
    return id;
  };
  volumeId = await volume(T, true);
  hidden = await volume(T, false);
  theirs = await volume(OTHER, true);
  entry = await seedEntry(volumeId, 0);
  page = await seedPage(volumeId, 1);
  hiddenEntry = await seedEntry(hidden, 0);
  theirEntry = await seedEntry(theirs, 0, "unassigned", OTHER);
});

describe("the parent of a reply", () => {
  it("is the first comment of a thread on the same entry, page or flag", async () => {
    const onEntry = await comment({ entry_id: entry });
    const onPage = await comment({ page_id: page });
    const reply = (parentId: string, target: object) => call("", "POST", "", JSON.stringify({ volumeId, parentId, text: "A reply", ...target }));
    expect((await reply(onEntry, { entryId: entry })).status).toBe(200);
    expect((await reply(onPage, { pageId: page })).status).toBe(200);

    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Person A" });
    const refused = {
      "does not exist": "nothing",
      "is a reply": await comment({ entry_id: entry, parent_id: onEntry }),
      "is on another entry": await comment({ entry_id: await seedEntry(volumeId, 1) }),
      "is on a page": onPage,
      "is on a volume they do not open": await comment({ volume_id: hidden, entry_id: hiddenEntry }),
      "is in another workspace": await comment({ tenant_id: OTHER, volume_id: theirs, entry_id: theirEntry }),
      "is on a record": await seedThread("entity", "ent-a", user.id),
      "was deleted": await comment({ entry_id: entry, deleted_at: 5, deleted_by: user.id }),
    };
    const answers = new Set<string>();
    for (const [why, parentId] of Object.entries(refused)) {
      const out = await reply(parentId, { entryId: entry });
      expect([why, out.status]).toEqual([why, 400]);
      answers.add(out.body);
    }
    expect([...answers]).toHaveLength(1);
    // The write itself checks it, whoever calls it.
    await expect(createComment(db, { target: { kind: "entry", entryId: entry }, volumeId, parentId: onPage, authorId: user.id, authorRole: null, text: "A reply" })).rejects.toMatchObject({ status: 400 });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE text = 'A reply'").first<{ n: number }>())!.n).toBe(2);
  });
});

describe("a comment written as the access is taken away", () => {
  it("is not added, edited, resolved or deleted, and the answer says why", async () => {
    const id = await comment({ entry_id: entry });
    const before = await env.DB.prepare("SELECT * FROM comments").all();
    const membership = await env.DB.prepare("SELECT * FROM project_members WHERE user_id = ?").bind(user.id).all<Record<string, unknown>>();
    const out: Record<string, unknown> = {};
    for (const [name, route, method, body] of [
      ["add", "", "POST", { volumeId, entryId: entry, text: "A new comment" }],
      ["edit", ".$id", "PATCH", { body: "Other words" }],
      ["resolve", ".$id.resolve", "POST", { resolved: true }],
      ["delete", ".$id", "DELETE", {}],
    ] as const) {
      const leaves = racingDb(async () => void (await env.DB.prepare("DELETE FROM project_members WHERE user_id = ?").bind(user.id).run()));
      const res = await call(route, method, id, JSON.stringify(body), leaves);
      out[name] = [res.status, res.body];
      for (const m of membership.results) await insertRow("project_members", m);
    }
    const refused = [403, JSON.stringify({ error: "access_changed" })];
    expect(out).toEqual({ add: refused, edit: refused, resolve: refused, delete: refused });
    expect((await env.DB.prepare("SELECT * FROM comments").all()).results).toEqual(before.results);
  });
});

describe("a Volunteer standing beside other access, where the workspace takes no volunteers", () => {
  it("adds and edits as anyone else on the project does, and not as a volunteer who is only that", async () => {
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 0 WHERE id = ?").bind(T).run();
    user = makeUserContext({ id: user.id, email: user.email, standing: "volunteer", isRecordsAdmin: true });
    await storeAccess(user);
    const id = await comment({ entry_id: entry });
    expect((await call("", "POST", "", JSON.stringify({ volumeId, entryId: entry, text: "A new comment" }))).status).toBe(200);
    expect((await call(".$id", "PATCH", id, JSON.stringify({ body: "Other words" }))).status).toBe(200);
    // The other access is taken away before the write: only the Volunteer standing is left.
    const only = racingDb(async () => void (await env.DB.prepare("UPDATE users SET is_records_admin = 0 WHERE id = ?").bind(user.id).run()));
    expect(await call(".$id", "PATCH", id, JSON.stringify({ body: "Again" }), only)).toMatchObject({ status: 403, body: JSON.stringify({ error: "access_changed" }) });
  });
});

describe("a comment the person may not read", () => {
  it("has the answer of one that does not exist, whatever the request's body", async () => {
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Person A" });
    const unseen = {
      "does not exist": "nothing",
      "on a volume of a project they are not in": await comment({ volume_id: hidden, entry_id: hiddenEntry }),
      "in another workspace": await comment({ tenant_id: OTHER, volume_id: theirs, entry_id: theirEntry }),
      "on a record": await seedThread("entity", "ent-a", user.id),
    };
    for (const [route, method, good] of [[".$id", "PATCH", { body: "Other words" }], [".$id", "DELETE", {}], [".$id.resolve", "POST", { resolved: true }]] as const) {
      const answers = new Set<string>();
      for (const [which, id] of Object.entries(unseen)) {
        for (const body of [JSON.stringify(good), '{"other":1}', "not JSON"]) {
          const out = await call(route, method, id, body);
          expect([which, method, out.status]).toEqual([which, method, 404]);
          answers.add(`${out.type} ${out.body}`);
        }
      }
      expect([...answers]).toEqual(['application/json {"error":"not_found"}']);
    }
  });

  it("is told apart from one they read and may not change, and from a body that is wrong", async () => {
    const mine = await comment({ entry_id: entry });
    const other = (await createTestUser()).id;
    const someoneElses = await comment({ page_id: page, author_id: other });
    expect((await call(".$id", "PATCH", mine, '{"other":1}')).status).toBe(400);
    expect((await call(".$id.resolve", "POST", mine, "not JSON")).status).toBe(400);
    expect((await call(".$id", "PATCH", mine, '{"body":"Other words"}')).status).toBe(200);
    expect((await call(".$id", "PATCH", someoneElses, '{"body":"Other words"}')).status).toBe(403);
    expect((await call(".$id", "DELETE", someoneElses, "")).status).toBe(403);
    // Only a lead reopens a thread.
    expect((await call(".$id.resolve", "POST", mine, '{"resolved":true}')).status).toBe(200);
    expect((await call(".$id.resolve", "POST", mine, '{"resolved":false}')).status).toBe(403);
  });
});

// @version v0.12.0
