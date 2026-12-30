/**
 * Tests — entry links through merges, splits and deletions
 *
 * This suite pins, against workerd's D1, what happens to the links
 * between entries and people or places (`entry_entities`,
 * `entry_places`) when the record they name changes:
 *
 *   - a merge decides from the one read its batch guards on, so a value
 *     changed and restored around the read refuses; a survivor a linking
 *     workspace stops seeing after the read refuses in the batch; a
 *     colliding entry is named only to a person who may open it, and
 *     otherwise counted;
 *   - a merge moves the loser's entry links to the survivor in the merge
 *     batch; where the survivor already has a link on the same entry in
 *     the same role, the empty fields of the kept link take the loser's
 *     values, the certainty becomes the less certain, the loser's link
 *     is deleted, and the ledger row records the collision, for people
 *     and for places;
 *   - a collision whose links have different details refuses the
 *     merge, naming the entry; so does a survivor that a workspace whose
 *     entries link the loser cannot see, with the number of entries;
 *   - a record merged into itself is refused at the composers and at the
 *     place workbench, and every link stays;
 *   - a link the merge writes loses its proposal task (seeded, and read
 *     back first), which changes a pending creation's fingerprint, and links changed
 *     between the read and the batch refuse it;
 *   - a split moves the entry links it names to the new record; an id
 *     that is not the record's in the acting workspace is refused, and a
 *     named link removed or repointed before the batch refuses the split
 *     as changed, so the ledger lists only links that moved; a moved link
 *     loses its proposal task, as a merged one does;
 *   - a record linked only from an entry is refused deletion
 *     (`has_entries`), for a person and for a place;
 *   - the entry link count and the split page's list read them.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { entries as entriesTable } from "../../app/db/schema";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { db, seedTaskRow, seedTaskWorld, type TaskWorld } from "../helpers/task-envelope";
import { entryFingerprint, readEntryLinkStamps } from "../../app/lib/promote/promote.server";
import { evidenceFor } from "../helpers/merge-evidence";
import { seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { composePairMerge, userGate } from "../../app/lib/pair-merge.server";
import {
  composeEntryLinkMergePlan,
  composeEntryLinkMergeUnplanned,
  ENTRY_LINKS_CHANGED,
  EntryLinkMergeRefusal,
  planEntryLinkMerge,
} from "../../app/lib/entry-link-merge.server";
import { isBatchGuardError } from "../../app/lib/batch-guard.server";
import { entryLinkRefusalMessage } from "../../app/lib/entry-link-merge-refusal";
import { DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { action as placeMerge } from "../../app/routes/_auth.admin.places.$id.merge";
import { composeSplit } from "../../app/lib/authority-split.server";
import { countRecordEntryLinks, readRecordEntryLinks } from "../../app/lib/entry-links.server";
import { tenantContext, userContext, type User } from "../../app/context";
import { action as entityPage } from "../../app/routes/_auth.admin.entities.$id";
import { action as placePage } from "../../app/routes/_auth.admin.places.$id";

const tenant = () => makeTenantContext({ id: T });
const count = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;
const own = (table: "entities" | "places", id: string) => env.DB.prepare(`UPDATE ${table} SET tenant_id = ? WHERE id = ?`).bind(T, id).run();

function personLink(entryId: string, entityId: string, role = "creator", id = crypto.randomUUID()) {
  return env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, sequence, attributes, created_at) VALUES (?, ?, ?, ?, ?, 0, '{}', 1)").bind(
    id,
    T,
    entryId,
    entityId,
    role,
  );
}
function placeLink(entryId: string, placeId: string, role = "created", id = crypto.randomUUID()) {
  return env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, created_at) VALUES (?, ?, ?, ?, ?, 1)").bind(id, T, entryId, placeId, role);
}

/** The entry's fingerprint as a pending description creation stores it. */
async function fingerprintOf(entryId: string): Promise<string> {
  const row = await drizzle(env.DB).select().from(entriesTable).where(eq(entriesTable.id, entryId)).get();
  return entryFingerprint(row!, row!.startPage, (await readEntryLinkStamps(drizzle(env.DB), T, [entryId])).get(entryId));
}

/** A second workspace of the test federation. */
async function otherWorkspace(): Promise<string> {
  const other = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, ?, 'Otro archivo', 'tenant', 'isadg', 'active', 1, 1, 0, 0, 1, ?, 1, 1)",
  )
    .bind(other, `otro-${other.slice(0, 8)}`, DEFAULT_TEST_FEDERATION_ID)
    .run();
  return other;
}

/** A database whose reads run `after(n)` once the n-th read (`get` or `all`) has returned. */
function withReadHook(after: (n: number) => Promise<void>) {
  const base = drizzle(env.DB);
  let n = 0;
  return new Proxy(base, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== "get" && key !== "all") return value;
      return async (...args: unknown[]) => {
        const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        await after(++n);
        return out;
      };
    },
  }) as typeof base;
}

describe("entry links through merges, splits and deletions", () => {
  let w: TaskWorld;
  let admin: User;
  let e1: string, e2: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, isAdmin: true, isAuthoritiesAdmin: true });
    const volumeId = await seedVolume({ projectId: w.projectId, referenceCode: "co-test-vol1" });
    e1 = await seedEntry(volumeId, 0);
    e2 = await seedEntry(volumeId, 1);
  });

  it("a merge moves the loser's entry links to the survivor, dropping the ones the survivor already has", async () => {
    const a = (await createTestEntity({ entityCode: "ne-aaaa01", displayName: "Diego Holguín" })).id;
    const b = (await createTestEntity({ entityCode: "ne-bbbb01", displayName: "Diego Olguín" })).id;
    await own("entities", a);
    await own("entities", b);
    await env.DB.batch([personLink(e1, a, "creator"), personLink(e1, b, "creator"), personLink(e1, b, "subject"), personLink(e2, b, "creator")]);
    const merge = await composePairMerge(db(), {
      tenant: tenant(),
      gate: userGate(admin),
      recordType: "entity",
      survivorId: a,
      loserId: b,
      reason: "Same notary",
      evidence: await evidenceFor(b, a),
      now: Date.now(),
    });
    await db().batch(merge.items as any);
    expect(await count("SELECT count(*) AS n FROM entry_entities WHERE entity_id = ?", b)).toBe(0);
    const rows = (await env.DB.prepare("SELECT entry_id, role FROM entry_entities WHERE entity_id = ? ORDER BY entry_id = ? DESC, role").bind(a, e1).all<{ entry_id: string; role: string }>()).results;
    expect(rows).toEqual([
      { entry_id: e1, role: "creator" },
      { entry_id: e1, role: "subject" },
      { entry_id: e2, role: "creator" },
    ]);

    const p = (await createTestPlace({ placeCode: "nl-aaaa01", label: "Tunja" })).id;
    const q = (await createTestPlace({ placeCode: "nl-bbbb01", label: "Tunxa" })).id;
    await own("places", p);
    await own("places", q);
    await env.DB.batch([placeLink(e1, p), placeLink(e1, q), placeLink(e2, q)]);
    const placeMerge = await composePairMerge(db(), { tenant: tenant(), gate: userGate(admin), recordType: "place", survivorId: p, loserId: q, reason: null, now: Date.now() });
    await db().batch(placeMerge.items as any);
    expect(await count("SELECT count(*) AS n FROM entry_places WHERE place_id = ?", q)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM entry_places WHERE place_id = ?", p)).toBe(2);
  });

  it("a collision keeps the loser's details on the kept link, takes the less certain value, and the ledger records it", async () => {
    const a = (await createTestEntity({ entityCode: "ne-aaaa02", displayName: "Diego Holguín" })).id;
    const b = (await createTestEntity({ entityCode: "ne-bbbb02", displayName: "Diego Olguín" })).id;
    await own("entities", a);
    await own("entities", b);
    const kept = crypto.randomUUID();
    const dropped = crypto.randomUUID();
    await env.DB.batch([
      personLink(e1, a, "creator", kept),
      personLink(e1, b, "creator", dropped),
      env.DB.prepare("UPDATE entry_entities SET name_as_recorded = 'Diego Olguin', honorific = 'don', attribution_certainty = 'possible', role_note = 'firma' WHERE id = ?").bind(dropped),
      env.DB.prepare("UPDATE entry_entities SET role_note = 'firma', attribution_certainty = 'probable' WHERE id = ?").bind(kept),
    ]);
    const merge = await composePairMerge(db(), {
      tenant: tenant(),
      gate: userGate(admin),
      recordType: "entity",
      survivorId: a,
      loserId: b,
      reason: "Same notary",
      evidence: await evidenceFor(b, a),
      now: Date.now(),
    });
    await db().batch(merge.items as any);
    const row = await env.DB.prepare("SELECT name_as_recorded AS n, honorific AS h, role_note AS r, attribution_certainty AS c FROM entry_entities WHERE id = ?").bind(kept).first();
    expect(row).toEqual({ n: "Diego Olguin", h: "don", r: "firma", c: "possible" });
    expect(await count("SELECT count(*) AS n FROM entry_entities WHERE id = ?", dropped)).toBe(0);
    const op = await env.DB.prepare("SELECT detail FROM authority_operations WHERE operation = 'merge'").first<{ detail: string }>();
    const detail = JSON.parse(op!.detail);
    expect(detail.movedEntryLinks).toBe(0);
    expect(detail.entryLinkCollisions).toEqual([
      expect.objectContaining({ entryId: e1, role: "creator", keptId: kept, droppedId: dropped, filled: ["name_as_recorded", "honorific"], certainty: { from: "probable", to: "possible" } }),
    ]);
    expect(detail.entryLinkCollisions[0].dropped).toMatchObject({ id: dropped, name_as_recorded: "Diego Olguin" });
  });

  it("a collision whose links have different details refuses the merge, naming the entry", async () => {
    const p = (await createTestPlace({ placeCode: "nl-aaaa03", label: "Tunja" })).id;
    const q = (await createTestPlace({ placeCode: "nl-bbbb03", label: "Tunxa" })).id;
    await own("places", p);
    await own("places", q);
    const kept = crypto.randomUUID();
    const dropped = crypto.randomUUID();
    await env.DB.batch([
      placeLink(e1, p, "created", kept),
      placeLink(e1, q, "created", dropped),
      env.DB.prepare("UPDATE entry_places SET role_note = 'en la villa' WHERE id = ?").bind(kept),
      env.DB.prepare("UPDATE entry_places SET role_note = 'en el valle' WHERE id = ?").bind(dropped),
      env.DB.prepare("UPDATE entries SET title = 'Carta de venta' WHERE id = ?").bind(e1),
    ]);
    const refused = await composePairMerge(db(), { tenant: tenant(), gate: userGate(admin), recordType: "place", survivorId: p, loserId: q, reason: null, now: Date.now() }).catch((e) => e);
    expect(refused).toBeInstanceOf(EntryLinkMergeRefusal);
    expect(refused).toMatchObject({ code: "collision", detail: { entryTitle: "Carta de venta", role: "created" } });
    expect(await count("SELECT count(*) AS n FROM entry_places WHERE id IN (?, ?)", kept, dropped)).toBe(2);
  });

  it("refuses a survivor that a workspace whose entries link the loser cannot see, counting the entries", async () => {
    const other = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'otro', 'Otro archivo', 'tenant', 'isadg', 'active', 1, 1, 0, 0, 1, ?, 1, 1)",
    )
      .bind(other, DEFAULT_TEST_FEDERATION_ID)
      .run();
    const shared = (await createTestEntity({ entityCode: "ne-cccc04", displayName: "Juan de Vargas" })).id;
    const ours = (await createTestEntity({ entityCode: "ne-dddd04", displayName: "Juan Vargas" })).id;
    await own("entities", ours);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 'creator', 0, '{}', 1)").bind(crypto.randomUUID(), other, e1, shared),
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 'subject', 0, '{}', 1)").bind(crypto.randomUUID(), other, e1, shared),
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 'creator', 0, '{}', 1)").bind(crypto.randomUUID(), other, e2, shared),
    ]);
    const refused = await planEntryLinkMerge(drizzle(env.DB), "entity", shared, ours).catch((e) => e);
    expect(refused).toMatchObject({ code: "not_visible", detail: { count: 2 } });
    // Merged the other way, into the shared record, every workspace can see it.
    const plan = await planEntryLinkMerge(drizzle(env.DB), "entity", ours, shared);
    expect(plan.moved).toBe(0);
    // The command line's guard refuses the same merge in the batch.
    const unplanned = await drizzle(env.DB).batch(composeEntryLinkMergeUnplanned(drizzle(env.DB), "entity", shared, ours) as any).catch((e) => e);
    expect(isBatchGuardError(unplanned, "entry_link_merge_refused")).toBe(true);
    expect(await count("SELECT count(*) AS n FROM entry_entities WHERE entity_id = ?", shared)).toBe(3);
  });

  it("decides a collision from the rows it guards on: a value cleared and restored around the read still refuses", async () => {
    const a = (await createTestEntity({ entityCode: "ne-aaaa07", displayName: "Diego Holguín" })).id;
    const b = (await createTestEntity({ entityCode: "ne-bbbb07", displayName: "Diego Olguín" })).id;
    await own("entities", a);
    await own("entities", b);
    const kept = crypto.randomUUID();
    const dropped = crypto.randomUUID();
    await env.DB.batch([
      personLink(e1, a, "creator", kept),
      personLink(e1, b, "creator", dropped),
      env.DB.prepare("UPDATE entry_entities SET honorific = 'doctor' WHERE id = ?").bind(kept),
      env.DB.prepare("UPDATE entry_entities SET honorific = 'don' WHERE id = ?").bind(dropped),
    ]);
    const set = (v: string | null) => env.DB.prepare("UPDATE entry_entities SET honorific = ? WHERE id = ?").bind(v, dropped).run();
    // 'don' is cleared after the first read and restored after the second.
    const raced = withReadHook(async (n) => {
      if (n === 1) await set(null);
      if (n === 2) await set("don");
    });
    const outcome = await planEntryLinkMerge(raced, "entity", b, a)
      .then((plan) => drizzle(env.DB).batch(composeEntryLinkMergePlan(drizzle(env.DB), plan) as any))
      .catch((e) => e);
    await set("don");
    expect(outcome instanceof EntryLinkMergeRefusal || isBatchGuardError(outcome, ENTRY_LINKS_CHANGED)).toBe(true);
    expect(await env.DB.prepare("SELECT entity_id AS e, honorific AS h FROM entry_entities WHERE id = ?").bind(dropped).first()).toEqual({ e: b, h: "don" });
    expect(await count("SELECT count(*) AS n FROM authority_operations")).toBe(0);
  });

  it("refuses in the batch a survivor that a linking workspace stopped seeing after the read", async () => {
    const other = await otherWorkspace();
    const shared = (await createTestPlace({ placeCode: "nl-aaaa08", label: "Tunja" })).id;
    const loser = (await createTestPlace({ placeCode: "nl-bbbb08", label: "Tunxa" })).id;
    await env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, created_at) VALUES (?, ?, ?, ?, 'created', 1)").bind(crypto.randomUUID(), other, e1, loser).run();
    const plan = await planEntryLinkMerge(drizzle(env.DB), "place", loser, shared);
    // The survivor becomes this workspace's own: it is no longer available in the other workspace.
    await own("places", shared);
    const err = await drizzle(env.DB).batch(composeEntryLinkMergePlan(drizzle(env.DB), plan) as any).catch((e) => e);
    expect(isBatchGuardError(err, ENTRY_LINKS_CHANGED)).toBe(true);
    expect(await count("SELECT count(*) AS n FROM entry_places WHERE place_id = ?", loser)).toBe(1);
  });

  it("names a colliding entry only to a person who may open it, and counts the others", async () => {
    const other = await otherWorkspace();
    const p = (await createTestPlace({ placeCode: "nl-aaaa09", label: "Tunja" })).id;
    const q = (await createTestPlace({ placeCode: "nl-bbbb09", label: "Tunxa" })).id;
    await env.DB.batch([
      env.DB.prepare("UPDATE entries SET title = 'Carta privada' WHERE id = ?").bind(e1),
      env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, role_note, created_at) VALUES (?, ?, ?, ?, 'created', 'en la villa', 1)").bind(crypto.randomUUID(), other, e1, p),
      env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, role_note, created_at) VALUES (?, ?, ?, ?, 'created', 'en el valle', 1)").bind(crypto.randomUUID(), other, e1, q),
    ]);
    const reader = { tenant: makeTenantContext({ id: T }), user: admin, confined: false };
    const refused = await planEntryLinkMerge(drizzle(env.DB), "place", q, p, reader).catch((e) => e);
    expect(refused).toMatchObject({ code: "collision", detail: { count: 1 } });
    expect(refused.detail.entryTitle).toBeUndefined();
    expect(JSON.stringify(refused.detail)).not.toContain("Carta privada");
    // The same collision on an entry of the acting workspace is named to its admin.
    await env.DB.prepare("UPDATE entry_places SET tenant_id = ? WHERE entry_id = ?").bind(T, e1).run();
    expect(await planEntryLinkMerge(drizzle(env.DB), "place", q, p, reader).catch((e) => e)).toMatchObject({ code: "collision", detail: { entryTitle: "Carta privada", role: "created" } });
    // The page's message counts an entry it may not name.
    const t = (key: string, o?: Record<string, unknown>) => `${key} ${JSON.stringify(o ?? {})}`;
    expect(entryLinkRefusalMessage(t, { code: "collision", count: 2 })).toBe('authorities:entryLinkMergeCollisionHidden {"count":2}');
    expect(entryLinkRefusalMessage(t, { code: "collision", entryTitle: "Carta", role: "created" })).toBe('authorities:entryLinkMergeCollision {"title":"Carta","role":"created"}');
  });

  it("decides which colliding entries a person may open in as many reads for 60 entries as for 2", async () => {
    const p = (await createTestPlace({ placeCode: "nl-aaaa19", label: "Tunja" })).id;
    const q = (await createTestPlace({ placeCode: "nl-bbbb19", label: "Tunxa" })).id;
    // Entries of this workspace in a project the reader is not a member of: each a collision, none named.
    const volumeId = await seedVolume({ projectId: await seedProject(w.lead.userId), referenceCode: "co-test-vol19" });
    const reads = async (n: number, offset: number) => {
      const statements: D1PreparedStatement[] = [];
      for (let i = 0; i < n; i += 1) {
        const entry = await seedEntry(volumeId, offset + i);
        statements.push(
          env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, role_note, created_at) VALUES (?, ?, ?, ?, 'created', 'en la villa', 1)").bind(crypto.randomUUID(), T, entry, p),
          env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, role_note, created_at) VALUES (?, ?, ?, ?, 'created', 'en el valle', 1)").bind(crypto.randomUUID(), T, entry, q),
        );
      }
      await env.DB.batch(statements);
      let count = 0;
      const counted = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") return (sql: string) => ((count += 1), target.prepare(sql));
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const reader = { tenant: makeTenantContext({ id: T }), user: { id: w.cat.userId, isAdmin: false }, confined: false };
      const refused = await planEntryLinkMerge(drizzle(counted), "place", q, p, reader).catch((e) => e);
      expect(refused).toMatchObject({ code: "collision", detail: { count: n } });
      await env.DB.prepare("DELETE FROM entry_places WHERE place_id IN (?, ?)").bind(p, q).run();
      return count;
    };
    expect(await reads(60, 0)).toBe(await reads(2, 100));
  });

  it("refuses a record merged into itself, at the composers and at the place workbench, and keeps every link", async () => {
    const p = (await createTestPlace({ placeCode: "nl-eeee05", label: "Mariquita" })).id;
    await own("places", p);
    await env.DB.batch([placeLink(e1, p), placeLink(e2, p)]);
    await expect(planEntryLinkMerge(drizzle(env.DB), "place", p, p)).rejects.toMatchObject({ code: "self_merge" });
    expect(() => composeEntryLinkMergeUnplanned(drizzle(env.DB), "place", p, p)).toThrow(EntryLinkMergeRefusal);
    expect(() => composeEntryLinkMergePlan(drizzle(env.DB), { recordType: "place", loserId: p, survivorId: p, asRead: "[]", moved: 0, collisions: [] })).toThrow(EntryLinkMergeRefusal);
    const ctx = new RouterContextProvider();
    ctx.set(userContext, admin);
    ctx.set(tenantContext, makeTenantContext({ id: T }));
    (ctx as any).cloudflare = { env };
    const answer = await placeMerge({
      request: new Request(`http://neogranadina.fisqua.test/admin/places/${p}/merge`, {
        method: "POST",
        body: new URLSearchParams({ reason: "Same place", loserId: p, survivorId: p, linkIds: "[]", addVariants: "false" }),
      }),
      context: ctx,
      params: { id: p },
    } as any);
    expect(answer).toMatchObject({ ok: false, error: "entry_link_refusal", refusal: { code: "self_merge" } });
    expect(await count("SELECT count(*) AS n FROM entry_places WHERE place_id = ?", p)).toBe(2);
  });

  it("a moved link loses its proposal task, and links changed after the read refuse the batch", async () => {
    const p = (await createTestPlace({ placeCode: "nl-aaaa06", label: "Tunja" })).id;
    const q = (await createTestPlace({ placeCode: "nl-bbbb06", label: "Tunxa" })).id;
    await own("places", p);
    await own("places", q);
    const moving = crypto.randomUUID();
    await env.DB.batch([placeLink(e1, q, "created", moving)]);
    const task = await seedTaskRow({ projectId: w.projectId, originUserId: admin.id, kind: "authorities.proposal", subjectType: "entry", subjectId: e1 });
    await env.DB.prepare("UPDATE entry_places SET proposal_task_id = ? WHERE id = ?").bind(task, moving).run();
    expect(await env.DB.prepare("SELECT proposal_task_id AS t FROM entry_places WHERE id = ?").bind(moving).first()).toEqual({ t: task });
    const before = await fingerprintOf(e1);
    const plan = await planEntryLinkMerge(drizzle(env.DB), "place", q, p);
    await env.DB.prepare("UPDATE entry_places SET role_note = 'después' WHERE id = ?").bind(moving).run();
    const stale = await drizzle(env.DB).batch(composeEntryLinkMergePlan(drizzle(env.DB), plan) as any).catch((e) => e);
    expect(isBatchGuardError(stale, ENTRY_LINKS_CHANGED)).toBe(true);
    const fresh = await planEntryLinkMerge(drizzle(env.DB), "place", q, p);
    await drizzle(env.DB).batch(composeEntryLinkMergePlan(drizzle(env.DB), fresh) as any);
    expect(await env.DB.prepare("SELECT place_id AS p, proposal_task_id AS t FROM entry_places WHERE id = ?").bind(moving).first()).toEqual({ p, t: null });
    // The link is a person's change now: a pending creation's fingerprint no longer matches.
    expect(await fingerprintOf(e1)).not.toBe(before);
  });

  it("of two done descriptions closed at the same time, the split and the editor keep the same one for a volunteer", async () => {
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = 'ne' WHERE id = ?").bind(T).run();
    const a = (await createTestEntity({ entityCode: "ne-tie001", displayName: "Diego Holguín" })).id;
    await own("entities", a);
    const onFirst = crypto.randomUUID();
    const onSecond = crypto.randomUUID();
    await env.DB.batch([personLink(e1, a, "creator", onFirst), personLink(e2, a, "creator", onSecond)]);
    const volunteerUser = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    await seedMember(w.projectId, volunteerUser.id, "cataloguer");
    const tenantCtx = makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true });
    const vctx = new RouterContextProvider();
    vctx.set(userContext, volunteerUser);
    vctx.set(tenantContext, tenantCtx);
    const { isConfinedVolunteer } = await import("../../app/lib/volunteer.server");
    const volunteer = { tenant: tenantCtx, user: { id: volunteerUser.id, isAdmin: false }, confined: await isConfinedVolunteer(drizzle(env.DB), vctx) };
    expect(volunteer.confined).toBe(true);
    // The segmentation task covers both entries; each has two description tasks done, closed at the same time.
    const { giveTask, seedTaskRow } = await import("../helpers/task-envelope");
    const volumeId = (await env.DB.prepare("SELECT volume_id AS v FROM entries WHERE id = ?").bind(e1).first<{ v: string }>())!.v;
    await giveTask("cataloguing.segmentation", w.projectId, { type: "volume", id: volumeId }, { userId: volunteerUser.id, standing: "volunteer" });
    const doneTask = (id: string, entryId: string, assigneeId: string) =>
      seedTaskRow({ id, tenantId: T, kind: "cataloguing.description", subjectType: "entry", subjectId: entryId, projectId: w.projectId, originUserId: w.cat.userId, assigneeId, state: "done", reviewRequired: false, closedAt: 5 });
    // On the first entry they did the task with the smaller id, which neither reader keeps; on the second, the one with the greater id.
    await doneTask("00000000-0000-4000-8000-000000000001", e1, volunteerUser.id);
    await doneTask("00000000-0000-4000-8000-000000000002", e1, w.cat.userId);
    await doneTask("00000000-0000-4000-8000-000000000003", e2, w.cat.userId);
    await doneTask("00000000-0000-4000-8000-000000000004", e2, volunteerUser.id);
    const { requireEntryEditorAccess } = await import("../../app/lib/entry-editor-access.server");
    const editor = (entryId: string) =>
      requireEntryEditorAccess(drizzle(env.DB), vctx, { projectId: w.projectId, entryId }).then(() => 200, (e) => (e instanceof Response ? e.status : Promise.reject(e)));
    expect(await editor(e1)).toBe(403);
    expect(await editor(e2)).toBe(200);
    const named = (await readRecordEntryLinks(drizzle(env.DB), volunteer, "entity", a)).links.filter((l) => !l.hidden).map((l) => l.id);
    expect(named).toEqual([onSecond]);
  });

  it("a split moves the entry links it names, refuses ids not the record's, and refuses as changed when a named link left", async () => {
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = 'ne' WHERE id = ?").bind(T).run();
    const a = (await createTestEntity({ entityCode: "ne-aaaa01", displayName: "Diego Holguín" })).id;
    const other = (await createTestEntity({ entityCode: "ne-cccc01", displayName: "Otro" })).id;
    await own("entities", a);
    await own("entities", other);
    const moving = crypto.randomUUID();
    const staying = crypto.randomUUID();
    const notTheRecord = crypto.randomUUID();
    await env.DB.batch([personLink(e1, a, "creator", moving), personLink(e2, a, "creator", staying), personLink(e1, other, "creator", notTheRecord)]);
    const reader = { tenant: makeTenantContext({ id: T }), user: admin, confined: false };
    const listed = await readRecordEntryLinks(drizzle(env.DB), reader, "entity", a);
    expect(listed).toMatchObject({ total: 2, offset: 0, pageSize: 100 });
    // A later page starts after the ones listed.
    expect((await readRecordEntryLinks(drizzle(env.DB), reader, "entity", a, 1)).links.map((l) => l.id)).toEqual([listed.links[1].id]);
    // A person who may not open the entries gets the same rows unnamed, on every page.
    const outsider = { tenant: makeTenantContext({ id: T }), user: { id: (await createTestUser()).id, isAdmin: false }, confined: false };
    for (const offset of [0, 1]) {
      const page = await readRecordEntryLinks(drizzle(env.DB), outsider, "entity", a, offset);
      expect(page.links.length).toBeGreaterThan(0);
      for (const l of page.links) expect(l).toEqual({ id: l.id, role: null, entryTitle: null, volumeCode: null, hidden: true });
    }
    // A member of the entries' project gets them named.
    await seedMember(w.projectId, w.cat.userId, "cataloguer");
    const member = { tenant: makeTenantContext({ id: T }), user: { id: w.cat.userId, isAdmin: false }, confined: false };
    expect((await readRecordEntryLinks(drizzle(env.DB), member, "entity", a)).links.map((l) => l.volumeCode)).toEqual(["co-test-vol1", "co-test-vol1"]);
    // A volunteer who is a plain member of the project, with no task on the entries, gets them unnamed on every page, as the editor refuses them.
    const volunteerUser = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    await seedMember(w.projectId, volunteerUser.id, "cataloguer");
    const vctx = new RouterContextProvider();
    vctx.set(userContext, volunteerUser);
    vctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true }));
    const { isConfinedVolunteer } = await import("../../app/lib/volunteer.server");
    const volunteer = { tenant: makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true }), user: { id: volunteerUser.id, isAdmin: false }, confined: await isConfinedVolunteer(drizzle(env.DB), vctx) };
    expect(volunteer.confined).toBe(true);
    for (const offset of [0, 1]) {
      const page = await readRecordEntryLinks(drizzle(env.DB), volunteer, "entity", a, offset);
      expect(page.links.length).toBeGreaterThan(0);
      for (const l of page.links) expect(l).toEqual({ id: l.id, role: null, entryTitle: null, volumeCode: null, hidden: true });
    }
    // The segmentation task on the volume covers its entries' outline, not their descriptions: the editor refuses them, so the split names neither.
    const { giveTask } = await import("../helpers/task-envelope");
    const volumeId = (await env.DB.prepare("SELECT volume_id AS v FROM entries WHERE id = ?").bind(e1).first<{ v: string }>())!.v;
    await giveTask("cataloguing.segmentation", w.projectId, { type: "volume", id: volumeId }, { userId: volunteerUser.id, standing: "volunteer" });
    const { requireEntryEditorAccess } = await import("../../app/lib/entry-editor-access.server");
    const refused = await requireEntryEditorAccess(drizzle(env.DB), vctx, { projectId: w.projectId, entryId: e1 }).then(() => null, (e) => e);
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(403);
    for (const l of (await readRecordEntryLinks(drizzle(env.DB), volunteer, "entity", a)).links) expect(l.hidden).toBe(true);
    // With a description task on the second entry, that entry alone is named.
    await giveTask("cataloguing.description", w.projectId, { type: "entry", id: e2 }, { userId: volunteerUser.id, standing: "volunteer" });
    const named = (await readRecordEntryLinks(drizzle(env.DB), volunteer, "entity", a)).links.filter((l) => !l.hidden).map((l) => l.id);
    expect(named).toEqual([staying]);
    expect(listed.links.map((l) => [l.id, l.volumeCode])).toEqual(
      expect.arrayContaining([
        [moving, "co-test-vol1"],
        [staying, "co-test-vol1"],
      ]),
    );
    const source = (await env.DB.prepare("SELECT updated_at AS v FROM entities WHERE id = ?").bind(a).first<{ v: number }>())!.v;
    const split = await composeSplit(db(), {
      tenant: tenant(),
      gate: userGate(admin),
      recordType: "entity",
      sourceId: a,
      input: {
        reason: "Two men of one name",
        nameA: "Diego Holguín (1580)",
        nameB: "Diego Holguín (1620)",
        choices: { datesOfExistence: "original", history: "both", wikidataId: "original", viafId: "original", dbeId: "original" },
        linkIds: [],
        entryLinkIds: [moving, notTheRecord],
        updatedAt: source,
      },
      now: Date.now(),
    });
    // A link of another record is refused before anything is composed.
    expect(split).toMatchObject({ ok: false, error: "generic" });
    const compose = () =>
      composeSplit(db(), {
        tenant: tenant(),
        gate: userGate(admin),
        recordType: "entity",
        sourceId: a,
        input: {
          reason: "Two men of one name",
          nameA: "Diego Holguín (1580)",
          nameB: "Diego Holguín (1620)",
          choices: { datesOfExistence: "original", history: "both", wikidataId: "original", viafId: "original", dbeId: "original" },
          linkIds: [],
          entryLinkIds: [moving, staying],
          updatedAt: source,
        },
        now: Date.now(),
      });
    // A named link repointed between the composition and the batch: refused as changed.
    const stale = await compose();
    if (!stale.ok) throw new Error(JSON.stringify(stale));
    await env.DB.prepare("UPDATE entry_entities SET entity_id = ? WHERE id = ?").bind(other, staying).run();
    const err = await db().batch(stale.items as any).catch((e) => e);
    expect(await stale.diagnose(err)).toMatchObject({ error: "conflict" });
    expect(await count("SELECT count(*) AS n FROM entry_entities WHERE id = ? AND entity_id = ?", moving, a)).toBe(1);
    await env.DB.prepare("UPDATE entry_entities SET entity_id = ? WHERE id = ?").bind(a, staying).run();
    const task = await seedTaskRow({ projectId: w.projectId, originUserId: admin.id, kind: "authorities.proposal", subjectType: "entry", subjectId: e1 });
    await env.DB.prepare("UPDATE entry_entities SET proposal_task_id = ? WHERE id = ?").bind(task, moving).run();
    expect(await env.DB.prepare("SELECT proposal_task_id AS t FROM entry_entities WHERE id = ?").bind(moving).first()).toEqual({ t: task });
    const before = await fingerprintOf(e1);
    const done = await compose();
    if (!done.ok) throw new Error(JSON.stringify(done));
    await db().batch(done.items as any);
    expect(await env.DB.prepare("SELECT entity_id AS e, proposal_task_id AS t FROM entry_entities WHERE id = ?").bind(moving).first()).toEqual({ e: done.newId, t: null });
    expect(await fingerprintOf(e1)).not.toBe(before);
    expect(await count("SELECT count(*) AS n FROM entry_entities WHERE id = ? AND entity_id = ?", staying, done.newId)).toBe(1);
    expect(await count("SELECT count(*) AS n FROM entry_entities WHERE id = ? AND entity_id = ?", notTheRecord, other)).toBe(1);
    const op = await env.DB.prepare("SELECT detail FROM authority_operations WHERE operation = 'split'").first<{ detail: string }>();
    expect(JSON.parse(op!.detail)).toMatchObject({ movedEntryLinks: [moving, staying] });
  });

  it("a record linked only from an entry is refused deletion, and counts its entry links", async () => {
    const post = async (action: (args: any) => Promise<unknown>, id: string) => {
      const ctx = new RouterContextProvider();
      ctx.set(userContext, admin);
      ctx.set(tenantContext, makeTenantContext({ id: T, multiRepositoryEnabled: true }));
      (ctx as any).cloudflare = { env };
      return action({
        request: new Request(`http://neogranadina.fisqua.test/admin/x/${id}`, { method: "POST", body: new URLSearchParams({ _action: "delete" }) }),
        context: ctx,
        params: { id },
      });
    };
    const person = (await createTestEntity({ entityCode: "ne-dddd01" })).id;
    const place = (await createTestPlace({ placeCode: "nl-dddd01", label: "Honda" })).id;
    await env.DB.batch([personLink(e1, person), personLink(e2, person, "subject"), placeLink(e1, place)]);
    expect(await countRecordEntryLinks(drizzle(env.DB), "entity", person)).toBe(2);
    expect(await countRecordEntryLinks(drizzle(env.DB), "place", place)).toBe(1);
    expect(await post(entityPage, person)).toMatchObject({ ok: false, error: "has_entries" });
    expect(await post(placePage, place)).toMatchObject({ ok: false, error: "has_entries" });
    expect(await count("SELECT count(*) AS n FROM entities WHERE id = ?", person)).toBe(1);
    expect(await count("SELECT count(*) AS n FROM places WHERE id = ?", place)).toBe(1);
  });
});

// @version v0.12.0
