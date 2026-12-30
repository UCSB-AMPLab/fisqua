/**
 * Tests — an entry's people and places carried to its description
 *
 * This suite drives the description creation kind through the envelope
 * against workerd's D1, on approved entries that hold links to people
 * and places. It pins that:
 *
 *   - approving the creation copies every link of each entry to its
 *     description, with role, sequence, styling, attributes and
 *     certainty, and one `link` journal row each naming the task, the
 *     doer and the approver; the entry's links stay as written;
 *   - 200 entries with links each are created in one approval;
 *   - a link a person adds, changes or removes after submission refuses
 *     the approval with `record_changed`;
 *   - a link a proposal approval writes after submission does not, and
 *     is copied with the others;
 *   - a link whose role the federation has deprecated is listed on
 *     the task's page, each entry with its roles, and refuses the
 *     approval naming each entry with its own roles;
 *   - a proposal's link to a record the workspace cannot see, written
 *     after the plan read the links, refuses the approval in its batch;
 *   - a link to a record the workspace cannot see, or to one merged
 *     away, refuses the approval naming the entry.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as F, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { createTestUser, storeAccess } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { seedRoleLists } from "../helpers/vocabulary";
import { approvedEntries, codesFor, seedPromotionVolume, type PromotionVolume } from "../helpers/promotion";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, fileTask, readTask, submitTask } from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { PromotionResult } from "../../app/lib/tasks/kinds/promotion.server";
import { entryFingerprint, readEntryLinkStamps } from "../../app/lib/promote/promote.server";
import { readEntryEnds } from "../../app/lib/pages/entry-ends.server";
import { entries as entriesTable } from "../../app/db/schema";
import * as schema from "../../app/db/schema";

const KIND = "cataloguing.promotion";
const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS });
const n = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;
const all = async <R>(q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).all<R>()).results;

/** The result a doer submits: each entry's code, `updated_at` and fingerprint (fields and links) as they are now. */
async function result(ids: readonly string[], prefix = "co-test-d"): Promise<PromotionResult> {
  const db = drizzle(env.DB);
  const links = await readEntryLinkStamps(db, T, ids);
  const out: PromotionResult["entries"] = [];
  for (const c of codesFor(ids, prefix)) {
    const row = (await db.select().from(entriesTable).where(eq(entriesTable.id, c.entryId)).get())!;
    out.push({ id: c.entryId, referenceCode: c.referenceCode, updatedAt: row.updatedAt, fingerprint: await entryFingerprint(row, (await readEntryEnds(db, T, row.volumeId)).get(row.id) as number, links.get(c.entryId)) });
  }
  return { entries: out, pattern: prefix };
}

/** One person link on an entry, written straight to the table. */
function personLink(entryId: string, entityId: string, over: Record<string, unknown> = {}) {
  const v = { id: crypto.randomUUID(), role: "creator", sequence: 0, honorific: null, name: null, attributes: "{}", certainty: null, task: null, ...over } as any;
  return env.DB.prepare(
    "INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, role_note, role_raw, sequence, honorific, name_as_recorded, attributes, attribution_certainty, proposal_task_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1)",
  ).bind(v.id, T, entryId, entityId, v.role, v.sequence, v.honorific, v.name, v.attributes, v.certainty, v.task);
}
function placeLink(entryId: string, placeId: string, over: Record<string, unknown> = {}) {
  const v = { id: crypto.randomUUID(), role: "created", certainty: null, task: null, ...over } as any;
  return env.DB.prepare(
    "INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, role_note, role_raw, attribution_certainty, proposal_task_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 1)",
  ).bind(v.id, T, entryId, placeId, v.role, v.certainty, v.task);
}

describe("an entry's people and places carried to its description", () => {
  let w: TaskWorld;
  let v: PromotionVolume;
  let recordsAdmin: TaskActor;
  let ana: string, bea: string, honda: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    await env.DB.prepare(
      "UPDATE federations SET manifest_base_url = 'https://manifests.example.test', manifest_bucket = 'test-manifests', manifest_endpoint = 'https://acct.r2.cloudflarestorage.com' WHERE id = ?",
    )
      .bind(F)
      .run();
    await seedRoleLists(F, [
      { list: "entity_role", code: "creator", position: 1 },
      { list: "entity_role", code: "subject", position: 2 },
      { list: "entity_role", code: "witness", position: 3 },
      { list: "place_role", code: "created", position: 1 },
    ]);
    v = await seedPromotionVolume({ projectId: w.projectId, count: 3 });
    recordsAdmin = await storeAccess<TaskActor>({
      tenantId: T,
      isWorkspaceAdmin: false,
      leadOf: new Set<string>(),
      isSteward: false,
      userId: (await createTestUser({ name: "records admin" })).id,
      standing: "cataloguer",
      areaAdmin: new Set(["records"]),
    });
    ana = (await createTestEntity({ displayName: "Ana", entityCode: "ne-a" })).id;
    bea = (await createTestEntity({ displayName: "Bea", entityCode: "ne-b" })).id;
    honda = (await createTestPlace({ label: "Honda", placeCode: "nl-a" })).id;
  });

  async function given(entryIds: readonly string[]): Promise<string> {
    const out = await fileTask(ctx(w.lead), {
      kind: KIND,
      projectId: w.projectId,
      subject: { type: "volume", id: v.volumeId },
      origin: { kind: "person" },
      assignTo: w.cat,
      payload: { entryIds },
    });
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const submit = async (taskId: string, r: PromotionResult) => submitTask(ctx(w.cat), { taskId, result: r, expectedWriteId: await writeIdOf(taskId) });
  const approve = async (taskId: string) => approveTask(ctx(recordsAdmin), { taskId, expectedWriteId: await writeIdOf(taskId) });
  const descriptionOf = async (entryId: string) => (await env.DB.prepare("SELECT promoted_description_id AS d FROM entries WHERE id = ?").bind(entryId).first<{ d: string }>())!.d;

  it("copies every link with its fields, and a link journal row each, leaving the entry's links as written", async () => {
    const [e1, e2] = v.entryIds;
    await env.DB.batch([
      personLink(e1, ana, { sequence: 0, honorific: "doña", name: "Ana R.", attributes: JSON.stringify({ office: "escribana" }), certainty: "probable" }),
      personLink(e1, bea, { role: "subject", sequence: 1 }),
      placeLink(e1, honda, { certainty: "possible" }),
      personLink(e2, bea, { role: "witness" }),
    ]);
    const taskId = await given([e1, e2]);
    expect(await submit(taskId, await result([e1, e2]))).toEqual({ ok: true });
    expect(await approve(taskId)).toEqual({ ok: true });

    const d1 = await descriptionOf(e1);
    const people = await all<any>(
      "SELECT entity_id, role, sequence, honorific, name_as_recorded, attributes, attribution_certainty, related_to, relation_certainty FROM description_entities WHERE description_id = ? ORDER BY sequence",
      d1,
    );
    expect(people).toEqual([
      { entity_id: ana, role: "creator", sequence: 0, honorific: "doña", name_as_recorded: "Ana R.", attributes: JSON.stringify({ office: "escribana" }), attribution_certainty: "probable", related_to: null, relation_certainty: null },
      { entity_id: bea, role: "subject", sequence: 1, honorific: null, name_as_recorded: null, attributes: "{}", attribution_certainty: null, related_to: null, relation_certainty: null },
    ]);
    expect(await all<any>("SELECT place_id, role, attribution_certainty FROM description_places WHERE description_id = ?", d1)).toEqual([
      { place_id: honda, role: "created", attribution_certainty: "possible" },
    ]);
    expect(await n("SELECT count(*) AS n FROM description_entities WHERE description_id = ? AND entity_id = ? AND role = 'witness'", await descriptionOf(e2), bea)).toBe(1);
    // One link row each, with the task, the doer and the approver, read from the stored link.
    expect(
      await n(
        "SELECT count(*) AS n FROM changelog WHERE kind = 'link' AND record_type = 'description' AND task_id = ? AND user_id = ? AND reviewed_by = ?",
        taskId,
        w.cat.userId,
        recordsAdmin.userId,
      ),
    ).toBe(4);
    const diff = JSON.parse((await env.DB.prepare("SELECT diff FROM changelog WHERE kind = 'link' AND record_id = ? AND diff LIKE '%placeId%'").bind(d1).first<{ diff: string }>())!.diff);
    expect(diff).toMatchObject({ placeId: honda, role: "created", attributionCertainty: "possible" });
    // The entry keeps its links.
    expect(await n("SELECT count(*) AS n FROM entry_entities WHERE entry_id = ?", e1)).toBe(2);
    expect(await n("SELECT count(*) AS n FROM entry_places WHERE entry_id = ?", e1)).toBe(1);
  });

  it("creates 200 entries with links in one approval", async () => {
    v = await seedPromotionVolume({ projectId: w.projectId, count: 200 });
    const ids = v.entryIds;
    // Each entry: two people and a place.
    const rows = ids.flatMap((id) => [personLink(id, ana, { attributes: JSON.stringify({ office: "escribano de número de la villa" }) }), personLink(id, bea, { role: "subject", sequence: 1 }), placeLink(id, honda)]);
    for (let i = 0; i < rows.length; i += 90) await env.DB.batch(rows.slice(i, i + 90));
    const taskId = await given(ids);
    expect(await submit(taskId, await result(ids))).toEqual({ ok: true });
    expect(await approve(taskId)).toEqual({ ok: true });
    expect(await n("SELECT count(*) AS n FROM description_entities WHERE description_id IN (SELECT id FROM descriptions WHERE parent_id = ?)", v.parentId)).toBe(400);
    expect(await n("SELECT count(*) AS n FROM description_places WHERE description_id IN (SELECT id FROM descriptions WHERE parent_id = ?)", v.parentId)).toBe(200);
    expect(await n("SELECT count(*) AS n FROM changelog WHERE kind = 'link' AND task_id = ?", taskId)).toBe(600);
  });

  it("refuses the approval when a person adds, changes or removes a link after submission", async () => {
    const entryIds = [...v.entryIds, ...(await approvedEntries(v.volumeId, 1, 3))];
    const changes: Array<(entryId: string, link: string) => Promise<unknown>> = [
      (e) => personLink(e, bea, { role: "subject", sequence: 1 }).run(),
      (_e, link) => env.DB.prepare("UPDATE entry_entities SET honorific = 'don' WHERE id = ?").bind(link).run(),
      (_e, link) => env.DB.prepare("DELETE FROM entry_entities WHERE id = ?").bind(link).run(),
      (e) => placeLink(e, honda).run(),
    ];
    for (const [i, change] of changes.entries()) {
      const entryId = entryIds[i];
      const link = crypto.randomUUID();
      await personLink(entryId, ana, { id: link }).run();
      const taskId = await given([entryId]);
      expect(await submit(taskId, await result([entryId]))).toEqual({ ok: true });
      await change(entryId, link);
      expect(await approve(taskId)).toEqual({ ok: false, reason: "record_changed", detail: `changed:${entryId}` });
      expect((await readTask(ctx(null).db, T, taskId))!.state).toBe("in_review");
    }
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("a link a proposal approval writes after submission does not refuse, and is copied", async () => {
    const [e1] = v.entryIds;
    await personLink(e1, ana).run();
    const taskId = await given([e1]);
    expect(await submit(taskId, await result([e1]))).toEqual({ ok: true });
    // A proposal's link, carrying its task.
    await personLink(e1, bea, { role: "subject", sequence: 1, task: taskId }).run();
    await placeLink(e1, honda, { task: taskId }).run();
    expect(await approve(taskId)).toEqual({ ok: true });
    const d1 = await descriptionOf(e1);
    expect(await n("SELECT count(*) AS n FROM description_entities WHERE description_id = ?", d1)).toBe(2);
    expect(await n("SELECT count(*) AS n FROM description_places WHERE description_id = ?", d1)).toBe(1);
  });

  it("refuses the approval when a person removes a link a proposal approval wrote, after submission", async () => {
    const [e1] = v.entryIds;
    await personLink(e1, ana).run();
    const proposalLink = crypto.randomUUID();
    const taskId = await given([e1]);
    // A proposal's link, carrying a task, which the fingerprint leaves out.
    await personLink(e1, bea, { id: proposalLink, role: "subject", sequence: 1, task: taskId }).run();
    expect(await submit(taskId, await result([e1]))).toEqual({ ok: true });
    const { composeEntryLinkRemove } = await import("../../app/lib/entry-links.server");
    const db = ctx(null).db;
    const asRead = { entityId: bea, role: "subject", roleNote: null, sequence: 1, honorific: null, nameAsRecorded: null, attributes: "{}", attributionCertainty: null };
    await db.batch(composeEntryLinkRemove(db, { kind: "entity", linkId: proposalLink, entryId: e1, asRead }) as any);
    expect(await n("SELECT count(*) AS n FROM entry_entities WHERE id = ?", proposalLink)).toBe(0);
    expect(await approve(taskId)).toEqual({ ok: false, reason: "record_changed", detail: `changed:${e1}` });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("lists a role no longer approved on the task's page, and refuses the approval naming the entry and the role", async () => {
    const [e1, e2] = v.entryIds;
    await env.DB.batch([personLink(e1, ana), personLink(e2, bea, { role: "witness" })]);
    const taskId = await given([e1, e2]);
    expect(await submit(taskId, await result([e1, e2]))).toEqual({ ok: true });
    await env.DB.prepare("UPDATE vocabulary_values SET status = 'deprecated' WHERE federation_id = ? AND list = 'entity_role' AND code = 'witness'").bind(F).run();
    expect(await approve(taskId)).toEqual({ ok: false, reason: "invalid_result", detail: `role_refused:${e2}:witness` });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
    const { refusedLinkRoles } = await import("../../app/lib/promote/promote.server");
    const refused = await refusedLinkRoles(drizzle(env.DB), T, F, [e1, e2]);
    expect([...refused.entries()]).toEqual([[e2, ["witness"]]]);
  });

  it("names each entry with its own refused roles", async () => {
    const [e1, e2] = v.entryIds;
    await env.DB.batch([personLink(e1, ana, { role: "witness" }), personLink(e2, bea, { role: "subject" }), personLink(e2, ana, { role: "witness" })]);
    const taskId = await given([e1, e2]);
    expect(await submit(taskId, await result([e1, e2]))).toEqual({ ok: true });
    await env.DB.prepare("UPDATE vocabulary_values SET status = 'deprecated' WHERE federation_id = ? AND list = 'entity_role' AND code IN ('witness', 'subject')").bind(F).run();
    const out = (await approve(taskId)) as { ok: false; reason: string; detail: string };
    expect(out).toMatchObject({ ok: false, reason: "invalid_result" });
    const parts = out.detail.replace(/^role_refused:/, "").split("|").sort();
    const roles = (p: string) => p.split(":")[1].split(", ").sort().join(", ");
    expect(parts.map((p) => p.split(":")[0]).sort()).toEqual([e1, e2].sort());
    expect(roles(parts.find((p) => p.startsWith(e1))!)).toBe("witness");
    expect(roles(parts.find((p) => p.startsWith(e2))!)).toBe("subject, witness");
  });

  it("refuses the approval when an entry links a record the workspace cannot see, or one merged away, naming the entry", async () => {
    const [e1, e2] = v.entryIds;
    const other = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'otro', 'Otro', 'tenant', 'isadg', 'active', 0, 0, 0, 0, 1, ?, ?, ?)",
    )
      .bind(other, F, now, now)
      .run();
    await env.DB.batch([personLink(e1, ana), personLink(e2, bea), placeLink(e2, honda)]);
    const taskId = await given([e1, e2]);
    expect(await submit(taskId, await result([e1, e2]))).toEqual({ ok: true });
    // Bea now belongs to another workspace.
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(other, bea).run();
    expect(await approve(taskId)).toEqual({ ok: false, reason: "invalid_result", detail: `link_not_visible:${e2}` });
    await env.DB.prepare("UPDATE entities SET tenant_id = NULL WHERE id = ?").bind(bea).run();
    // Honda merged away.
    await env.DB.prepare("UPDATE places SET merged_into = ? WHERE id = ?").bind((await createTestPlace({ label: "Honda (2)", placeCode: "nl-b" })).id, honda).run();
    expect(await approve(taskId)).toEqual({ ok: false, reason: "invalid_result", detail: `link_not_visible:${e2}` });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("refuses in the batch a proposal's link to a record the workspace cannot see, written after the plan read the links", async () => {
    const [e1] = v.entryIds;
    const other = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'otro', 'Otro', 'tenant', 'isadg', 'active', 0, 0, 0, 0, 1, ?, ?, ?)",
    )
      .bind(other, F, now, now)
      .run();
    await personLink(e1, ana).run();
    const taskId = await given([e1]);
    expect(await submit(taskId, await result([e1]))).toEqual({ ok: true });
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(other, bea).run();
    // The proposal's link is written as the approval's batch is sent, after the plan's read.
    let armed = true;
    const late = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (armed) {
              armed = false;
              await personLink(e1, bea, { role: "subject", sequence: 1, task: taskId }).run();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const lateCtx = { ...ctx(recordsAdmin), db: drizzle(late, { schema }) };
    expect(await approveTask(lateCtx, { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "record_changed", detail: "links_not_visible" });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
    expect(await n("SELECT count(*) AS n FROM description_entities WHERE entity_id = ?", bea)).toBe(0);
  });
});

// @version v0.12.0
