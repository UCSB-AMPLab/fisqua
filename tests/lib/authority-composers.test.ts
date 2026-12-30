/**
 * Tests — the merge, keep-both and split composers
 *
 * This suite pins the composers a person's ruling and a task's
 * `onApply` share (`composePairMerge`, `composeKeepBoth`,
 * `composeSplit`):
 *
 *   - each composes items that run in one batch and write what the
 *     ruling or split writes; with a task's journal tags, every journal
 *     row names the task and its approver, the doer is their author, the
 *     ledger row's detail names the task, and no decision row is written;
 *   - a record already merged is refused before anything is written
 *     (409), and so is an entity merge without evidence (400);
 *   - after a failed batch, `diagnose` names the guard that stopped it: a
 *     record changed since it was read, a citation removed, a pair ruled
 *     in between;
 *   - a task's gate refuses a shared record to anyone but a steward;
 *   - a split refuses an unassigned field and a record saved since it
 *     was read.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { db, seedTaskWorld, type TaskWorld } from "../helpers/task-envelope";
import { evidenceFor } from "../helpers/merge-evidence";
import { composePairMerge, taskGate, userGate } from "../../app/lib/pair-merge.server";
import { composeKeepBoth } from "../../app/lib/pair-rulings.server";
import { keepPairApart } from "../helpers/pair-merge";
import { composeSplit } from "../../app/lib/authority-split.server";

const tenant = () => makeTenantContext({ id: DEFAULT_TEST_TENANT_ID });
const own = (id: string) => env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID, id).run();
const ownPlace = (id: string) => env.DB.prepare("UPDATE places SET tenant_id = ? WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID, id).run();
const count = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;

async function thrown(p: Promise<unknown>): Promise<Response> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("authority composers", () => {
  let w: TaskWorld;
  let a: string;
  let b: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    a = (await createTestEntity({ entityCode: "ne-aaaa01", displayName: "Diego Holguín" })).id;
    b = (await createTestEntity({ entityCode: "ne-bbbb01", displayName: "Diego Olguín" })).id;
    await own(a);
    await own(b);
  });
  const admin = () => makeUserContext({ id: w.lead.userId, isAuthoritiesAdmin: true });
  const journal = (taskId = "task-1") => ({ taskId, userId: w.cat.userId, reviewedBy: w.lead.userId });

  it("composes a merge that runs in one batch, tagged with the task", async () => {
    const evidence = await evidenceFor(b, a);
    const merge = await composePairMerge(db(), {
      tenant: tenant(),
      gate: taskGate({ ...w.lead, areaAdmin: new Set(["authorities"]) }),
      recordType: "entity",
      survivorId: a,
      loserId: b,
      reason: "Same notary",
      evidence,
      now: Date.now(),
      journal: journal(),
    });
    await db().batch(merge.items as any);
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE id = ? AND merged_into = ?", b, a)).toBe(1);
    const rows = (await env.DB.prepare("SELECT user_id, task_id, reviewed_by FROM changelog WHERE record_id IN (?, ?)").bind(a, b).all()).results;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r).toEqual({ user_id: w.cat.userId, task_id: "task-1", reviewed_by: w.lead.userId });
    const op = await env.DB.prepare("SELECT detail FROM authority_operations WHERE operation = 'merge'").first<{ detail: string }>();
    expect(JSON.parse(op!.detail)).toMatchObject({ taskId: "task-1", reason: "Same notary" });
  });

  it("refuses a merged record and a merge without evidence before writing", async () => {
    const gate = userGate(admin());
    const base = { tenant: tenant(), gate, recordType: "entity" as const, survivorId: a, loserId: b, reason: null, now: Date.now() };
    expect((await thrown(composePairMerge(db(), base))).status).toBe(400);
    await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(a, b).run();
    const r = await thrown(composePairMerge(db(), { ...base, evidence: await evidenceFor(b, a) }));
    expect([r.status, await r.text()]).toEqual([409, "Already merged"]);
  });

  it("diagnoses a record changed, a citation removed and a pair ruled since the merge was read", async () => {
    const compose = async () =>
      composePairMerge(db(), { tenant: tenant(), gate: userGate(admin()), recordType: "entity", survivorId: a, loserId: b, reason: null, evidence: await evidenceFor(b, a), now: Date.now(), filedAt: Date.now(), journal: journal() });
    const send = async (m: Awaited<ReturnType<typeof compose>>) => {
      try {
        await db().batch(m.items as any);
        return null;
      } catch (e) {
        return m.diagnose(e);
      }
    };
    let m = await compose();
    await env.DB.prepare("UPDATE entities SET updated_at = updated_at + 5 WHERE id = ?").bind(a).run();
    expect(await send(m)).toBe("changed");

    m = await compose();
    await env.DB.prepare("DELETE FROM description_entities WHERE entity_id = ?").bind(b).run();
    expect(await send(m)).toBe("evidence_stale");

    m = await compose();
    await keepPairApart(db(), admin(), tenant(), "entity", a, b, "Different notaries", Date.now() + 1000);
    expect(await send(m)).toBe("ruled");
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE merged_into IS NOT NULL")).toBe(0);
  });

  it("refuses a shared record to a task's actor who is no steward", async () => {
    const shared = (await createTestEntity({ entityCode: "ne-cccc01" })).id;
    const base = { tenant: tenant(), recordType: "entity" as const, survivorId: a, loserId: shared, reason: null, now: Date.now(), evidence: await evidenceFor(shared, a) };
    expect((await thrown(composePairMerge(db(), { ...base, gate: taskGate({ ...w.lead, isWorkspaceAdmin: true }) }))).status).toBe(403);
    await expect(composePairMerge(db(), { ...base, gate: taskGate({ ...w.steward, tenantId: DEFAULT_TEST_TENANT_ID }) })).resolves.toBeTruthy();
  });

  it("merges a place pair with no evidence", async () => {
    const p = (await createTestPlace({ placeCode: "nl-aaaa01", label: "Tunja" })).id;
    const q = (await createTestPlace({ placeCode: "nl-bbbb01", label: "Tunxa" })).id;
    await ownPlace(p);
    await ownPlace(q);
    const merge = await composePairMerge(db(), { tenant: tenant(), gate: userGate(admin()), recordType: "place", survivorId: p, loserId: q, reason: null, now: Date.now(), journal: journal() });
    await db().batch(merge.items as any);
    expect(await count("SELECT COUNT(*) AS n FROM places WHERE id = ? AND merged_into = ?", q, p)).toBe(1);
  });

  it("composes keep both as a separate op naming the task, guarded against a merge since", async () => {
    let keep = composeKeepBoth(db(), { tenant: tenant(), recordType: "entity", idA: a, idB: b, reason: "Different notaries", userId: w.cat.userId, taskId: "task-2", now: Date.now() });
    await db().batch(keep.items as any);
    const op = await env.DB.prepare("SELECT operation, detail FROM authority_operations").first<{ operation: string; detail: string }>();
    expect(op!.operation).toBe("separate");
    expect(JSON.parse(op!.detail)).toEqual({ reason: "Different notaries", taskId: "task-2" });

    keep = composeKeepBoth(db(), { tenant: tenant(), recordType: "entity", idA: a, idB: b, reason: null, userId: w.cat.userId, taskId: "task-3", now: Date.now() });
    await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(a, b).run();
    let diagnosed: unknown = "not run";
    try {
      await db().batch(keep.items as any);
    } catch (e) {
      diagnosed = await keep.diagnose(e);
    }
    expect(diagnosed).toBe("changed");
  });

  it("composes a split that runs in one batch, and refuses an unassigned field and a record saved since", async () => {
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = 'ne' WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    const source = (await env.DB.prepare("SELECT updated_at AS v FROM entities WHERE id = ?").bind(a).first<{ v: number }>())!.v;
    const input = {
      reason: "Two men of one name",
      nameA: "Diego Holguín (1580)",
      nameB: "Diego Holguín (1620)",
      choices: { datesOfExistence: "original", history: "both", wikidataId: "original", viafId: "new", dbeId: "original" } as const,
      linkIds: [],
      updatedAt: source,
    };
    const gate = userGate(admin());
    expect(await composeSplit(db(), { tenant: tenant(), gate, recordType: "entity", sourceId: a, input: { ...input, choices: { ...input.choices, history: undefined as never } }, now: Date.now() })).toEqual({ ok: false, error: "unassigned" });
    expect(await composeSplit(db(), { tenant: tenant(), gate, recordType: "entity", sourceId: a, input: { ...input, updatedAt: source - 1 }, now: Date.now() })).toEqual({ ok: false, error: "conflict", modifiedAt: source });
    const split = await composeSplit(db(), { tenant: tenant(), gate, recordType: "entity", sourceId: a, input, now: Date.now(), journal: journal("task-4") });
    if (!split.ok) throw new Error(JSON.stringify(split));
    await db().batch(split.items as any);
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE id = ? AND display_name = 'Diego Holguín (1620)' AND tenant_id = ?", split.newId, DEFAULT_TEST_TENANT_ID)).toBe(1);
    const tags = (await env.DB.prepare("SELECT DISTINCT task_id, user_id FROM changelog WHERE record_id IN (?, ?)").bind(a, split.newId).all()).results;
    expect(tags).toEqual([{ task_id: "task-4", user_id: w.cat.userId }]);
  });
});

// @version v0.12.0
