/**
 * Tests — a description creation approval answers once its batch commits
 *
 * This suite drives the Create descriptions page's action against
 * workerd's D1, through a binding that fails after the approval's batch
 * has run. It pins that:
 *
 *   - a records admin who stops being one before the batch is refused,
 *     and no description is created;
 *   - an error thrown back from the batch after D1 committed it (an
 *     answer lost on the way back) answers success, with the task done,
 *     the descriptions created and the manifests written and waiting
 *     counted; when the approval that committed was another reviewer's,
 *     made through the page's action, the answer says so
 *     (`approved_elsewhere`), with the count it left waiting;
 *   - a submission applied at once whose answer was lost answers success
 *     when the stored result carries this request's operation id, and
 *     `submitted_elsewhere`, with the count waiting, when another
 *     submission closed the task;
 *   - the creation builds its manifests for the destination the request
 *     looked up, so a destination changed between the two lookups does
 *     not follow the commit with a refusal;
 *   - a request with no call budget left for the manifests answers
 *     success with none written and every one counted as waiting;
 *   - a submission applied at once, whose task cannot be read after its
 *     batch committed, answers success;
 *   - with every D1 call after the batch failing, so the manifests can
 *     be neither written nor counted, the approval still answers success,
 *     and the manifests are left stored and waiting for a retry; when D1
 *     fails after the first manifest, the answer still counts it written;
 *   - the workspace's view lists approved entries without a type, per
 *     volume, with the reason, and leaves out typed or unapproved ones; a
 *     volume's are listed a page at a time, with how many there are, and
 *     the request names the page of one volume.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedMember, seedProject } from "../helpers/project-volumes";
import { seedPromotionVolume, TEST_TARGET, type PromotionVolume } from "../helpers/promotion";
import { racingDb } from "../helpers/racing-d1";
import { tenantContext, userContext, type User } from "../../app/context";
import { fileTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { loadPromotePage, promotePageAction, type PromotePageDeps } from "../../app/lib/promote/page.server";
import type { ManifestWriter } from "../../app/lib/pipeline/canonical.server";

const n = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;
const writeIdOf = async (taskId: string) => (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(taskId).first<{ w: string }>())!.w;

const overloaded = () => new Error("D1_ERROR: Too many requests queued (7429)");

/**
 * The real binding, until the first batch of more than `size` statements
 * (the approval's) has run: then `mode` decides what fails. `lost`: that
 * batch throws once after committing, and every later call works. `down`:
 * that batch answers, and every later call fails. `other`: another
 * request (`other`, run through the page's own action) closes the task
 * in its place, and that batch throws without running.
 */
function failingAfterCommit(mode: "lost" | "down" | "other", size = 10, other?: () => Promise<unknown>): D1Database {
  let committed = false;
  const fail = () => committed && mode === "down";
  const statement = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => statement(target.bind(...args));
        if (["first", "all", "run", "raw"].includes(String(prop)) && fail()) return async () => Promise.reject(overloaded());
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") return (q: string) => statement(target.prepare(q));
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (fail()) throw overloaded();
          // Another request closes the task first; this request's batch never runs.
          if (mode === "other" && !committed && statements.length > size) {
            committed = true;
            await other!();
            throw overloaded();
          }
          const out = await target.batch(statements);
          if (!committed && statements.length > size) {
            committed = true;
            if (mode === "lost") throw overloaded();
          }
          return out;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function ctxFor(user: User, DB: D1Database = env.DB): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env: { ...env, DB }, ctx: { waitUntil: () => {} } };
  return ctx;
}

const writer = (): ManifestWriter => ({ async put() { return null; } });
const deps: PromotePageDeps = { destination: async () => ({ writer: writer(), ...TEST_TARGET }) };

async function post(user: User, fields: Record<string, string>, DB?: D1Database, using: PromotePageDeps = deps) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const res = await promotePageAction(new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote", { method: "POST", body }), ctxFor(user, DB), using);
  return { status: res.status, body: (await res.json()) as any };
}

describe("a description creation approval once its batch commits", () => {
  let cat: User, recordsAdmin: User, lead: User;
  let v: PromotionVolume;
  let taskId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    await env.DB.prepare(
      "UPDATE federations SET manifest_base_url = 'https://manifests.example.test', manifest_bucket = 'test-manifests', manifest_endpoint = 'https://acct.r2.cloudflarestorage.com' WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)",
    )
      .bind(T)
      .run();
    const u = async (over: Partial<User> = {}) => storeAccess(makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer", ...over }));
    lead = await u();
    cat = await u();
    recordsAdmin = await u({ isRecordsAdmin: true });
    const projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, cat.id, "cataloguer");
    v = await seedPromotionVolume({ projectId, count: 3 });
    await holdVolume(projectId, v.volumeId, 1);
    const db = drizzle(env.DB);
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const out = await fileTask(
      { db, tenant: tenant as any, actor: await loadTaskActor(db, tenant, lead), now: Date.now(), kinds: TASK_KINDS },
      { kind: "cataloguing.promotion", projectId, subject: { type: "volume", id: v.volumeId }, origin: { kind: "person" }, assignTo: { userId: cat.id, standing: "cataloguer" }, payload: { entryIds: v.entryIds } },
    );
    if (!out.ok) throw new Error(out.reason);
    taskId = out.taskId;
    const codes = JSON.stringify(v.entryIds.map((id, i) => ({ id, referenceCode: `co-test-d00${i + 1}` })));
    expect((await post(cat, { _action: "task_submit", taskId, writeId: await writeIdOf(taskId), pattern: "co-test-d", entries: codes })).body).toEqual({ ok: true, moved: "task_submit" });
  });

  it("creates nothing for a records admin who stops being one before the batch", async () => {
    const late = racingDb(async () => void (await env.DB.prepare("UPDATE users SET is_records_admin = 0 WHERE id = ?").bind(recordsAdmin.id).run()));
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, late);
    expect(out).toMatchObject({ status: 403, body: { ok: false, reason: "access_changed" } });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("answers success when the batch committed but its answer was lost", async () => {
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, failingAfterCommit("lost"));
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_approve", manifestsWritten: 3, manifestsPending: 0 } });
    expect(await n("SELECT count(*) AS n FROM tasks WHERE id = ? AND state = 'done'", taskId)).toBe(1);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(3);
  });

  it("says another approval committed when the stored one is another reviewer's, with the count it left waiting", async () => {
    const other = await storeAccess(makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer", isRecordsAdmin: true }));
    // The other reviewer's approval runs through the page's action and creates the descriptions, leaving the manifests waiting.
    const competing = async () =>
      expect((await post(other, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, undefined, { ...deps, callBudget: 1 })).body).toMatchObject({ ok: true });
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, failingAfterCommit("other", 10, competing));
    expect(out).toEqual({ status: 409, body: { ok: false, reason: "approved_elsewhere", errorDetail: { count: 3 } } });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(3);
    expect(await n("SELECT count(*) AS n FROM tasks WHERE id = ? AND reviewer_id = ?", taskId, other.id)).toBe(1);
  });

  it("builds the manifests for the destination the request looked up", async () => {
    // The federation's settings change after the request read its destination.
    await env.DB.prepare("UPDATE federations SET manifest_bucket = 'moved-bucket' WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)").bind(T).run();
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) });
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_approve", manifestsWritten: 3, manifestsPending: 0 } });
  });

  it("counts every manifest as waiting when no call budget is left to write them", async () => {
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, undefined, { ...deps, callBudget: 1 });
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_approve", manifestsWritten: 0, manifestsPending: 3 } });
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE task_id = ?", taskId)).toBe(3);
  });

  it("answers success, with the manifests left waiting, when D1 fails after the batch", async () => {
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, failingAfterCommit("down"));
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_approve", manifestsWritten: 0 } });
    expect(await n("SELECT count(*) AS n FROM tasks WHERE id = ? AND state = 'done'", taskId)).toBe(1);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ? AND manifest_pending = 1", v.parentId)).toBe(3);
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE task_id = ?", taskId)).toBe(3);
  });

  it("keeps the count of manifests written before D1 fails partway through them", async () => {
    // The approval's batch and the first manifest's run; from the second manifest on, every call fails.
    let batches = 0;
    let down = false;
    const statement = (st: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(st, {
        get(target, prop) {
          if (prop === "bind") return (...args: unknown[]) => statement(target.bind(...args));
          if (["first", "all", "run", "raw"].includes(String(prop)) && down) return async () => Promise.reject(overloaded());
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const DB = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => statement(target.prepare(q));
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (down) throw overloaded();
            const approval = statements.length > 10;
            if (!approval) batches += 1;
            // The first manifest takes two batches (its lease, then its write); the second's lease fails.
            if (batches === 3) {
              down = true;
              throw overloaded();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, DB);
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_approve", manifestsWritten: 1 } });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ? AND manifest_pending = 0", v.parentId)).toBe(1);
  });

  it("answers success for a submission applied at once whose task cannot be read after its batch committed", async () => {
    const reviewerAdmin = await storeAccess(makeUserContext({ id: (await createTestUser()).id, standing: "reviewer", isRecordsAdmin: true }));
    const projectId = (await env.DB.prepare("SELECT project_id AS p FROM tasks WHERE id = ?").bind(taskId).first<{ p: string }>())!.p;
    await seedMember(projectId, reviewerAdmin.id, "reviewer");
    const v2 = await seedPromotionVolume({ projectId, count: 3 });
    await holdVolume(projectId, v2.volumeId, 2);
    const db = drizzle(env.DB);
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const filed = await fileTask(
      { db, tenant: tenant as any, actor: await loadTaskActor(db, tenant, lead), now: Date.now(), kinds: TASK_KINDS },
      { kind: "cataloguing.promotion", projectId, subject: { type: "volume", id: v2.volumeId }, origin: { kind: "person" }, assignTo: { userId: reviewerAdmin.id, standing: "reviewer" }, payload: { entryIds: v2.entryIds } },
    );
    if (!filed.ok) throw new Error(filed.reason);
    const codes = JSON.stringify(v2.entryIds.map((id, i) => ({ id, referenceCode: `co-test-e00${i + 1}` })));
    const out = await post(reviewerAdmin, { _action: "task_submit", taskId: filed.taskId, writeId: await writeIdOf(filed.taskId), pattern: "co-test-e", entries: codes }, failingAfterCommit("down"));
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_submit" } });
    expect(await n("SELECT count(*) AS n FROM tasks WHERE id = ? AND state = 'done'", filed.taskId)).toBe(1);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v2.parentId)).toBe(3);
  });

  /** A second task, held by a reviewer who is a records admin, whose submission applies at once. */
  async function waivedTask(prefix: string) {
    const reviewerAdmin = await storeAccess(makeUserContext({ id: (await createTestUser()).id, standing: "reviewer", isRecordsAdmin: true }));
    const projectId = (await env.DB.prepare("SELECT project_id AS p FROM tasks WHERE id = ?").bind(taskId).first<{ p: string }>())!.p;
    await seedMember(projectId, reviewerAdmin.id, "reviewer");
    const v2 = await seedPromotionVolume({ projectId, count: 3 });
    await holdVolume(projectId, v2.volumeId, 2);
    const db = drizzle(env.DB);
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const filed = await fileTask(
      { db, tenant: tenant as any, actor: await loadTaskActor(db, tenant, lead), now: Date.now(), kinds: TASK_KINDS },
      { kind: "cataloguing.promotion", projectId, subject: { type: "volume", id: v2.volumeId }, origin: { kind: "person" }, assignTo: { userId: reviewerAdmin.id, standing: "reviewer" }, payload: { entryIds: v2.entryIds } },
    );
    if (!filed.ok) throw new Error(filed.reason);
    const codes = (p: string) => JSON.stringify(v2.entryIds.map((id, i) => ({ id, referenceCode: `${p}00${i + 1}` })));
    return { reviewerAdmin, v2, taskId: filed.taskId, codes, prefix };
  }

  it("answers success for a submission applied at once whose answer was lost after its batch committed", async () => {
    const w2 = await waivedTask("co-test-f");
    const out = await post(w2.reviewerAdmin, { _action: "task_submit", taskId: w2.taskId, writeId: await writeIdOf(w2.taskId), pattern: "co-test-f", entries: w2.codes("co-test-f") }, failingAfterCommit("lost"));
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_submit", manifestsWritten: 3, manifestsPending: 0 } });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", w2.v2.parentId)).toBe(3);
  });

  it("says another submission committed when the stored result is another request's, with the count it left waiting", async () => {
    const w2 = await waivedTask("co-test-g");
    // The same person's submission from another tab, with other codes, runs through the page's action first.
    const competing = async () =>
      expect(
        (await post(w2.reviewerAdmin, { _action: "task_submit", taskId: w2.taskId, writeId: await writeIdOf(w2.taskId), pattern: "co-test-h", entries: w2.codes("co-test-h") }, undefined, { ...deps, callBudget: 1 })).body,
      ).toMatchObject({ ok: true });
    const out = await post(w2.reviewerAdmin, { _action: "task_submit", taskId: w2.taskId, writeId: await writeIdOf(w2.taskId), pattern: "co-test-g", entries: w2.codes("co-test-g") }, failingAfterCommit("other", 10, competing));
    expect(out).toEqual({ status: 409, body: { ok: false, reason: "submitted_elsewhere", errorDetail: { count: 3 } } });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ? AND reference_code LIKE 'co-test-h%'", w2.v2.parentId)).toBe(3);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE reference_code LIKE 'co-test-g%'")).toBe(0);
  });

  it("lists approved entries without a type, per volume, with the reason", async () => {
    const [a, b, c] = v.entryIds;
    await env.DB.prepare("UPDATE entries SET type = NULL WHERE id IN (?, ?)").bind(a, b).run();
    await env.DB.prepare("UPDATE entries SET type = NULL, description_status = 'in_progress' WHERE id = ?").bind(c).run();
    const page = await loadPromotePage(new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote"), ctxFor(recordsAdmin));
    expect(page.untyped).toEqual([
      { volumeId: v.volumeId, name: expect.any(String), referenceCode: expect.any(String), total: 2, page: 1, pageSize: 100, entries: [expect.objectContaining({ id: a }), expect.objectContaining({ id: b })] },
    ]);
  });

  it("lists a volume's entries without a type a page at a time, the page the request names for that volume", async () => {
    const big = await seedPromotionVolume({ projectId: (await env.DB.prepare("SELECT project_id AS p FROM tasks WHERE id = ?").bind(taskId).first<{ p: string }>())!.p, count: 130 });
    await env.DB.prepare("UPDATE entries SET type = NULL WHERE volume_id = ?").bind(big.volumeId).run();
    const [a] = v.entryIds;
    await env.DB.prepare("UPDATE entries SET type = NULL WHERE id = ?").bind(a).run();
    const load = async (query = "") => (await loadPromotePage(new Request(`http://neogranadina.fisqua.test/admin/cataloguing/promote${query}`), ctxFor(recordsAdmin))).untyped;
    const first = await load();
    const bigFirst = first.find((x) => x.volumeId === big.volumeId)!;
    expect(bigFirst).toMatchObject({ total: 130, page: 1, pageSize: 100 });
    expect(bigFirst.entries).toHaveLength(100);
    expect(first.find((x) => x.volumeId === v.volumeId)!.entries.map((e) => e.id)).toEqual([a]);
    const second = await load(`?untypedVolume=${big.volumeId}&untypedPage=2`);
    const bigSecond = second.find((x) => x.volumeId === big.volumeId)!;
    expect(bigSecond).toMatchObject({ total: 130, page: 2 });
    expect(bigSecond.entries).toHaveLength(30);
    expect(new Set([...bigFirst.entries, ...bigSecond.entries].map((e) => e.id)).size).toBe(130);
    // The other volume keeps its first page.
    expect(second.find((x) => x.volumeId === v.volumeId)!.entries.map((e) => e.id)).toEqual([a]);
  });
});

// @version v0.12.0
