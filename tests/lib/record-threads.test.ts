/**
 * Tests — comment threads on records
 *
 * This suite drives `app/lib/record-threads.server.ts` over real rows.
 * It pins that a thread is started, answered, resolved, reopened,
 * edited and deleted as its rules say on each of the four types of
 * record; that a reply goes only under a first comment of the same
 * record that the reader can read, takes that thread's workspace and
 * reopens a resolved one; that on a person or a place a federation
 * shares, a workspace's threads are read and answered by its own staff
 * and by stewards, and nobody else is given anything of them, their
 * number included; that the author edits, and the author or an admin of
 * the area deletes, in the thread's own workspace; that a thread deleted
 * while a reply is being written takes no reply; that an edit, a
 * resolution or a deletion is refused when the comment was deleted, or a
 * task was made from the thread, after it was checked; and that the reads
 * go through the narrow indexes.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createGrantUser, createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { seedProject, seedRepository } from "../helpers/project-volumes";
import { racingAfter, racingDb } from "../helpers/racing-d1";
import { recordingD1 } from "../helpers/recording-d1";
import { seedThread, shareFederation } from "../helpers/record-threads";
import { seedTaskRow } from "../helpers/task-envelope";
import type { Tenant, User } from "../../app/context";
import type { HistoryRecordType } from "../../app/lib/record-history";
import { accessRefusal } from "../../app/lib/privilege-guards.server";
import {
  countOpenThreads,
  deleteThreadComment,
  editThreadComment,
  listThreads,
  replyInThread,
  setThreadResolved,
  startThread,
  threadAccess,
} from "../../app/lib/record-threads.server";

const db = drizzle(env.DB);
const row = async (id: string) => (await env.DB.prepare("SELECT * FROM comments WHERE id = ?").bind(id).first<Record<string, any>>())!;
const status = async (p: Promise<unknown>) => p.then(() => 200, (e) => { if (e instanceof Response) return e.status; throw e; });

let admin: User, colleague: User, staff: User, theirs: User;
const here = makeTenantContext({ id: T });
const there: Tenant = makeTenantContext({ id: OTHER, slug: "other", name: "Other archive" });
const ids: Record<HistoryRecordType, string> = { description: "d-a", repository: "r-a", entity: "ent-a", place: "pl-a" };
const TYPES = Object.keys(ids) as HistoryRecordType[];

const access = (user: User, type: HistoryRecordType, id = ids[type], tenant = here, on: D1Database = env.DB) => threadAccess(drizzle(on), user, tenant, { type, id });

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const person = async (name: string, flags: Partial<User>) => {
    const u = await createTestUser({ name, isAdmin: flags.isAdmin, tenantId: flags.tenantId });
    // The areas they work in, on their row as a write reads them again.
    await env.DB.prepare("UPDATE users SET is_authorities_admin = ?, is_records_admin = ? WHERE id = ?").bind(flags.isAuthoritiesAdmin ? 1 : 0, flags.isRecordsAdmin ? 1 : 0, u.id).run();
    return makeUserContext({ id: u.id, email: u.email, name, standing: "cataloguer", ...flags });
  };
  admin = await person("Admin", { isAdmin: true });
  colleague = await person("Colleague", { isAuthoritiesAdmin: true, isRecordsAdmin: true, standing: "reviewer" });
  staff = await createGrantUser("staff", { name: "Staff" });
  theirs = await person("Their admin", { isAdmin: true, tenantId: OTHER });
  await seedRepository(T, ids.repository);
  await createTestDescription({ id: ids.description, tenantId: T, repositoryId: ids.repository, descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" });
  await createTestEntity({ id: ids.entity, entityCode: "ne-a00001", displayName: "Person A" });
  await createTestPlace({ id: ids.place, placeCode: "nl-a00001", displayName: "Place A" });
});

describe("a thread", () => {
  it("is started, answered, resolved and reopened on each type of record", async () => {
    for (const type of TYPES) {
      const a = await access(admin, type);
      const b = await access(colleague, type);
      const id = await startThread(db, a, "  Is the date right?\r\nThe cover says 1594.  ", 1000);
      expect(await row(id)).toMatchObject({ tenant_id: T, [`${type}_id`]: ids[type], volume_id: null, parent_id: null, author_id: admin.id, text: "Is the date right?\nThe cover says 1594." });
      const reply = await replyInThread(db, b, id, "It is 1594.", 2000);
      expect(await row(reply)).toMatchObject({ tenant_id: T, [`${type}_id`]: ids[type], parent_id: id, author_id: colleague.id });
      expect(await countOpenThreads(db, a)).toBe(1);
      expect(await setThreadResolved(db, b, id, true, 3000)).toBe(true);
      expect(await row(id)).toMatchObject({ resolved_at: 3000, resolved_by: colleague.id });
      // Resolving it again changes nothing.
      expect(await setThreadResolved(db, a, id, true, 4000)).toBe(false);
      expect(await row(id)).toMatchObject({ resolved_at: 3000, resolved_by: colleague.id });
      expect(await countOpenThreads(db, a)).toBe(0);
      expect((await listThreads(db, a)).map((t) => t.resolved)).toEqual([{ by: "Colleague", at: 3000 }]);
      await setThreadResolved(db, a, id, false, 5000);
      expect(await row(id)).toMatchObject({ resolved_at: null, resolved_by: null });
      // A reply reopens a resolved thread.
      await setThreadResolved(db, a, id, true, 6000);
      await replyInThread(db, a, id, "One more thing.", 7000);
      expect(await row(id)).toMatchObject({ resolved_at: null, resolved_by: null });
      expect(await listThreads(db, a)).toMatchObject([{ id, workspace: null, resolved: null, lastAt: 7000, comments: [{ author: "Admin" }, { author: "Colleague" }, { author: "Admin" }] }]);
    }
  });

  it("takes text of 1 to 2,000 characters, a line break counting as one", async () => {
    const a = await access(admin, "entity");
    expect(await status(startThread(db, a, " \r\n ", 1))).toBe(400);
    expect(await status(startThread(db, a, "x".repeat(2001), 1))).toBe(400);
    const id = await startThread(db, a, `${"x".repeat(1000)}\r\n${"x".repeat(999)}`, 1);
    expect(await status(replyInThread(db, a, id, "", 2))).toBe(400);
    expect(await status(editThreadComment(db, a, id, "x".repeat(2001), 2))).toBe(400);
  });

  it("lists the open threads first, by their last comment, and then the resolved, by when they were", async () => {
    const seed = (id: string, over: Record<string, unknown>) => seedThread("place", ids.place, admin.id, { id, ...over });
    await seed("t-old", { created_at: 1 });
    await seed("t-answered", { created_at: 2 });
    await seed("t-new", { created_at: 5 });
    await seed("t-reply", { created_at: 9, parent_id: "t-answered" });
    await seed("t-done", { created_at: 3, resolved_at: 20, resolved_by: admin.id });
    await seed("t-done-later", { created_at: 4, resolved_at: 30, resolved_by: admin.id });
    await seed("t-gone", { created_at: 8, deleted_at: 9, deleted_by: admin.id, text: "Removed words" });
    const threads = await listThreads(db, await access(admin, "place"));
    expect(threads.map((t) => t.id)).toEqual(["t-answered", "t-new", "t-old", "t-done-later", "t-done"]);
    expect(JSON.stringify(threads)).not.toContain("Removed words");
  });

  it("takes a reply only under a first comment of the same record", async () => {
    await createTestEntity({ id: "ent-b", entityCode: "ne-b00001" });
    const a = await access(admin, "entity");
    const id = await startThread(db, a, "A question", 1);
    const reply = await replyInThread(db, a, id, "An answer", 2);
    expect(await status(replyInThread(db, a, reply, "Deeper", 3))).toBe(404);
    expect(await status(replyInThread(db, await access(admin, "entity", "ent-b"), id, "Elsewhere", 3))).toBe(404);
    expect(await status(replyInThread(db, a, "no-such-comment", "Nowhere", 3))).toBe(404);
    expect(await status(setThreadResolved(db, a, reply, true, 3))).toBe(404);
    await deleteThreadComment(db, a, id, 4);
    expect(await status(replyInThread(db, a, id, "Too late", 5))).toBe(404);
  });

  it("deleted while a reply is being written takes no reply", async () => {
    const id = await startThread(db, await access(admin, "entity"), "A question", 1);
    const racing = racingDb(async () => void (await deleteThreadComment(db, await access(admin, "entity"), id, 2)));
    expect(await status(replyInThread(drizzle(racing), await access(colleague, "entity"), id, "An answer", 3))).toBe(404);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM comments WHERE parent_id = ?").bind(id).first<{ n: number }>())!.n).toBe(0);
  });
});

describe("editing and deleting", () => {
  it("lets the author alone edit, and marks a comment edited only when its text changed", async () => {
    const a = await access(colleague, "description");
    const id = await startThread(db, a, "A question", 1);
    expect(await status(editThreadComment(db, await access(admin, "description"), id, "Other words", 2))).toBe(403);
    await editThreadComment(db, a, id, " A question ", 3);
    expect(await row(id)).toMatchObject({ edited_at: null, updated_at: 1 });
    await editThreadComment(db, a, id, "A better question", 4);
    expect(await row(id)).toMatchObject({ text: "A better question", edited_at: 4, updated_at: 4 });
    expect(await status(editThreadComment(db, await access(colleague, "repository"), id, "Elsewhere", 5))).toBe(404);
  });

  it("lets the author or an admin of the area delete, and takes the replies with a first comment", async () => {
    const byAdmin = await access(admin, "description");
    const byStaff = await access(staff, "description");
    const id = await startThread(db, byAdmin, "A question", 1);
    const mine = await replyInThread(db, byStaff, id, "Mine", 2);
    const other = await replyInThread(db, byAdmin, id, "Another's", 3);
    expect(await status(deleteThreadComment(db, byStaff, other, 4))).toBe(403);
    await deleteThreadComment(db, byStaff, mine, 5);
    expect(await row(mine)).toMatchObject({ deleted_at: 5, deleted_by: staff.id });
    expect(await status(deleteThreadComment(db, byStaff, mine, 6))).toBe(404);
    expect(await status(deleteThreadComment(db, byStaff, id, 6))).toBe(403);
    await deleteThreadComment(db, await access(colleague, "description"), id, 7);
    expect(await row(id)).toMatchObject({ deleted_at: 7, deleted_by: colleague.id });
    expect(await row(other)).toMatchObject({ deleted_at: 7 });
    expect(await row(mine)).toMatchObject({ deleted_at: 5 });
    expect(await listThreads(db, byAdmin)).toEqual([]);
  });
});

describe("an act another one gets ahead of", () => {
  const READ = /^select .* from "comments"/i;
  const ASKED = /f\.origin_kind/;
  /** Runs `act` over a database in which `hook` lands after the first read that `matches`. */
  async function late(matches: RegExp, hook: () => Promise<unknown>, act: (on: ReturnType<typeof drizzle>) => Promise<unknown>) {
    const racing = racingAfter((q) => matches.test(q), async () => void (await hook()));
    const out = await status(act(drizzle(racing.db)));
    expect(racing.fired()).toBe(true);
    return out;
  }
  const file = async (threadId: string) =>
    seedTaskRow({ projectId: await seedProject(admin.id), originUserId: admin.id, originKind: "thread", originRef: threadId, kind: "authorities.follow-up", subjectType: "entity", subjectId: ids.entity, state: "backlog" });

  it("is refused when the comment was deleted meanwhile, and writes nothing", async () => {
    const a = await access(admin, "entity");
    const gone = async (id: string) => deleteThreadComment(db, await access(colleague, "entity"), id, 9);
    const start = (over: Record<string, unknown> = {}) => seedThread("entity", ids.entity, admin.id, over);
    const edited = await start();
    expect(await late(READ, () => gone(edited), (on) => editThreadComment(on, a, edited, "Other words", 10))).toBe(404);
    const resolved = await start();
    expect(await late(ASKED, () => gone(resolved), (on) => setThreadResolved(on, a, resolved, true, 10))).toBe(404);
    const reopened = await start({ resolved_at: 5, resolved_by: admin.id });
    expect(await late(READ, () => gone(reopened), (on) => setThreadResolved(on, a, reopened, false, 10))).toBe(404);
    const deleted = await start();
    expect(await late(ASKED, () => gone(deleted), (on) => deleteThreadComment(on, a, deleted, 10))).toBe(404);
    for (const id of [edited, resolved, reopened, deleted]) expect(await row(id)).toMatchObject({ deleted_at: 9, deleted_by: colleague.id, text: "A test comment" });
  });

  it("is refused when the person's access was taken away meanwhile, and writes nothing", async () => {
    const mine = await seedThread("entity", ids.entity, colleague.id);
    const others = await seedThread("entity", ids.entity, admin.id);
    const before = await env.DB.prepare("SELECT * FROM comments ORDER BY id").all();
    const a = await access(colleague, "entity");
    for (const write of [
      (on: any) => startThread(on, a, "A new thread", 10),
      (on: any) => replyInThread(on, a, others, "A reply", 10),
      (on: any) => editThreadComment(on, a, mine, "Other words", 10),
      (on: any) => setThreadResolved(on, a, others, true, 10),
      (on: any) => deleteThreadComment(on, a, others, 10),
    ]) {
      await env.DB.prepare("UPDATE users SET is_authorities_admin = 1 WHERE id = ?").bind(colleague.id).run();
      const taken = racingDb(async () => void (await env.DB.prepare("UPDATE users SET is_authorities_admin = 0 WHERE id = ?").bind(colleague.id).run()));
      expect(accessRefusal(await write(drizzle(taken)).then(() => null, (e: unknown) => e))).toBe("access_changed");
    }
    expect((await env.DB.prepare("SELECT * FROM comments ORDER BY id").all()).results).toEqual(before.results);
  });

  it("is refused when a task was made from the thread meanwhile", async () => {
    const a = await access(admin, "entity");
    for (const act of [(on: any, id: string) => setThreadResolved(on, a, id, true, 10), (on: any, id: string) => deleteThreadComment(on, a, id, 10)]) {
      const id = await seedThread("entity", ids.entity, admin.id);
      expect(await late(ASKED, () => file(id), (on) => act(on, id))).toBe(409);
      expect(await row(id)).toMatchObject({ resolved_at: null, deleted_at: null });
    }
  });

  it("is refused too when that task is closed before the refusal is worked out", async () => {
    const a = await access(admin, "entity");
    const id = await seedThread("entity", ids.entity, admin.id);
    let taskId = "";
    // The task is withdrawn once the resolve has written nothing.
    let withdrawn = false;
    const second = new Proxy(env.DB, {
      get(target, prop) {
        const v = (target as any)[prop];
        if (prop !== "batch") return typeof v === "function" ? v.bind(target) : v;
        return async (stmts: D1PreparedStatement[]) => {
          const out = await target.batch(stmts);
          if (taskId !== "" && !withdrawn) {
            await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 11 WHERE id = ?").bind(taskId).run();
            withdrawn = true;
          }
          return out;
        };
      },
    });
    const first = racingAfter((q) => ASKED.test(q), async () => void (taskId = await file(id)), second);
    expect(await status(setThreadResolved(drizzle(first.db), a, id, true, 10))).toBe(409);
    expect([first.fired(), withdrawn]).toEqual([true, true]);
    expect(await row(id)).toMatchObject({ resolved_at: null });
  });

  it("changes nothing, and is no refusal, when the thread was resolved meanwhile", async () => {
    const a = await access(admin, "entity");
    const id = await seedThread("entity", ids.entity, admin.id);
    expect(await late(ASKED, async () => setThreadResolved(db, await access(colleague, "entity"), id, true, 9), (on) => setThreadResolved(on, a, id, true, 10))).toBe(200);
    expect(await row(id)).toMatchObject({ resolved_at: 9, resolved_by: colleague.id });
  });
});

describe("a record a federation shares", () => {
  beforeEach(shareFederation);

  it("gives a workspace's threads to its own staff and to stewards, and nothing of them to others", async () => {
    const { name: theirName } = (await env.DB.prepare("SELECT name FROM tenants WHERE id = ?").bind(OTHER).first<{ name: string }>())!;
    for (const type of ["entity", "place"] as const) {
      const theirAccess = await access(theirs, type, ids[type], there);
      const id = await startThread(db, theirAccess, "Secret question", 1);
      expect(await row(id)).toMatchObject({ tenant_id: OTHER });
      // Another workspace's staff: not its number either, and every act on it is a 404.
      const outsider = await access(colleague, type);
      expect(await listThreads(db, outsider)).toEqual([]);
      expect(await countOpenThreads(db, outsider)).toBe(0);
      for (const act of [replyInThread(db, outsider, id, "Hello", 2), setThreadResolved(db, outsider, id, true, 2), editThreadComment(db, outsider, id, "Hello", 2), deleteThreadComment(db, outsider, id, 2)]) {
        expect(await status(act)).toBe(404);
      }
      // A steward: the admin of the federation's lead workspace.
      const steward = await access(admin, type);
      expect(await countOpenThreads(db, steward)).toBe(1);
      expect(await listThreads(db, steward)).toMatchObject([{ id, workspace: theirName }]);
      const reply = await replyInThread(db, steward, id, "From a steward", 3);
      expect(await row(reply)).toMatchObject({ tenant_id: OTHER, author_id: admin.id });
      // The thread is not of the steward's workspace, so they delete in it only what they wrote.
      expect(await status(deleteThreadComment(db, steward, id, 4))).toBe(403);
      expect((await listThreads(db, theirAccess))[0]).toMatchObject({ workspace: null, comments: [{ author: "Their admin" }, { author: "Admin" }] });
      await setThreadResolved(db, steward, id, true, 5);
      await deleteThreadComment(db, theirAccess, reply, 6);
      expect((await listThreads(db, theirAccess))[0]).toMatchObject({ resolved: { at: 5, by: "Admin" }, comments: [{ author: "Their admin" }] });
    }
  });

  it("does not make a steward a reader of another workspace's description", async () => {
    const id = await startThread(db, await access(theirs, "description", ids.description, there), "Secret question", 1);
    const steward = await access(admin, "description");
    expect(await listThreads(db, steward)).toEqual([]);
    expect(await countOpenThreads(db, steward)).toBe(0);
    expect(await status(replyInThread(db, steward, id, "Hello", 2))).toBe(404);
  });
});

describe("the reads", () => {
  it("go through the record's own index, and count through no other", async () => {
    for (const type of TYPES) {
      await seedThread(type, ids[type], admin.id);
      for (const user of [admin, staff]) {
        const { db: recorded, statements } = recordingD1();
        const a = await access(user, type, ids[type], here, recorded);
        await countOpenThreads(drizzle(recorded), a);
        await listThreads(drizzle(recorded), a);
        const reads = statements.filter((s) => /from "comments"/.test(s.sql));
        expect(reads).toHaveLength(2);
        for (const read of reads) {
          const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill(null)).all<{ detail: string }>();
          expect(plan.results.map((p) => p.detail)[0]).toMatch(new RegExp(`^SEARCH comments USING INDEX comment_${type}_idx \\(${type}_id=\\?\\)`));
        }
      }
    }
  });
});

// @version v0.12.0
