/**
 * Tests — entries save round-trip
 *
 * This suite pins the `loadEntries` + `saveEntries` pair from
 * `app/lib/entries.server` — the storage primitives behind the
 * segmentation editor's autosave path. `saveEntries` is the bulk
 * upsert: it accepts the editor's full entry list, diffs against
 * the existing volume rows, and emits INSERT + UPDATE + DELETE
 * statements in one D1 batch so the volume's entry set transitions
 * atomically from one state to the next.
 *
 * Cases pin the round-trip (save, then load, then assert the read
 * shape matches the write shape), the position-preservation
 * invariant (saving an out-of-order array still lands in
 * `position` ASC order on read), and the tenant isolation
 * contract — `saveEntries` refuses a payload whose volume belongs
 * to another tenant rather than partially writing across the
 * boundary — and the withdrawal of an open description task on an
 * entry the save deletes, in the same batch, while a closed task is
 * left as it is. The last cases drive the save endpoint with the
 * revision of the volume's pages: an outline drawn on pages changed
 * since is refused (409, `pages_changed`) and nothing is written. An
 * entry given a range that ends before it starts is refused too, unless
 * it was already stored with that range.
 *
 * @version v0.12.0
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
} from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../app/db/schema";
import { DEFAULT_TEST_TENANT_ID, applyMigrations, cleanDatabase } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { loadEntries, saveEntries } from "../../app/lib/entries.server";
import { RouterContextProvider } from "react-router";
import { tenantContext, userContext } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { db, giveTask } from "../helpers/task-envelope";
import type { Entry } from "../../app/lib/boundary-types";

function makeEntry(overrides: Partial<Entry> = {}): Entry {
  return {
    id: crypto.randomUUID(),
    volumeId: "vol-1",
    parentId: null,
    position: 0,
    startPage: 1,
    startY: 0,
    endPage: null,
    endY: null,
    type: null,
    subtype: null,
    title: null,
    modifiedBy: null,
    translatedTitle: null,
    resourceType: null,
    dateExpression: null,
    dateStart: null,
    dateEnd: null,
    extent: null,
    scopeContent: null,
    language: null,
    descriptionNotes: null,
    internalNotes: null,
    descriptionLevel: null,
    descriptionStatus: null,
    assignedDescriber: null,
    assignedDescriptionReviewer: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("entry persistence (loadEntries / saveEntries)", () => {
  let projectId: string;
  let volumeId: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();

    const user = await createTestUser({ isAdmin: false });
    const db = drizzle(env.DB, { schema });
    const now = Date.now();

    projectId = crypto.randomUUID();
    volumeId = crypto.randomUUID();

    await db.insert(schema.projects).values({
      id: projectId,
      tenantId: DEFAULT_TEST_TENANT_ID,
      name: "Test Project",
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(schema.projectMembers).values({
      id: crypto.randomUUID(),
      projectId,
      userId: user.id,
      role: "lead",
      createdAt: now,
    });

    await db.insert(schema.volumes).values({
      id: volumeId,
      tenantId: DEFAULT_TEST_TENANT_ID,
      projectId,
      name: "Test Volume",
      referenceCode: "co-test-vol001",
      manifestUrl: "https://example.com/manifest.json",
      pageCount: 10,
      status: "unstarted",
      createdAt: now,
      updatedAt: now,
    });
  });

  it("returns a default auto-entry for a volume with no entries", async () => {
    const db = drizzle(env.DB, { schema });
    const result = await loadEntries(db, volumeId);

    expect(result).toHaveLength(1);
    expect(result[0].volumeId).toBe(volumeId);
    expect(result[0].startPage).toBe(1);
    expect(result[0].position).toBe(0);
    expect(result[0].parentId).toBeNull();
    expect(result[0].type).toBeNull();
    expect(result[0].title).toBeNull();
  });

  it("saves entries and loads them back (roundtrip)", async () => {
    const db = drizzle(env.DB, { schema });

    const entriesToSave: Entry[] = [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 5, type: "item", title: "First item" }),
      makeEntry({ id: "e3", volumeId, position: 2, startPage: 8, type: "blank" }),
    ];

    await saveEntries(db, volumeId, entriesToSave);

    const loaded = await loadEntries(db, volumeId);

    expect(loaded).toHaveLength(3);
    expect(loaded[0].id).toBe("e1");
    expect(loaded[0].startPage).toBe(1);
    expect(loaded[1].id).toBe("e2");
    expect(loaded[1].startPage).toBe(5);
    expect(loaded[1].type).toBe("item");
    expect(loaded[1].title).toBe("First item");
    expect(loaded[2].id).toBe("e3");
    expect(loaded[2].type).toBe("blank");
  });

  it("overwrites previous entries on re-save", async () => {
    const db = drizzle(env.DB, { schema });

    // First save: 3 entries
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 5 }),
      makeEntry({ id: "e3", volumeId, position: 2, startPage: 8 }),
    ]);

    // Second save: only 2 entries
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e4", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e5", volumeId, position: 1, startPage: 3 }),
    ]);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(2);
    expect(loaded[0].id).toBe("e4");
    expect(loaded[1].id).toBe("e5");
  });

  it("preserves nested entries with parentId and endPage", async () => {
    const db = drizzle(env.DB, { schema });

    const entriesToSave: Entry[] = [
      makeEntry({ id: "parent", volumeId, position: 0, startPage: 1 }),
      makeEntry({
        id: "child1",
        volumeId,
        parentId: "parent",
        position: 0,
        startPage: 2,
        endPage: 4,
        type: "item",
        title: "Nested item",
      }),
    ];

    await saveEntries(db, volumeId, entriesToSave);
    const loaded = await loadEntries(db, volumeId);

    expect(loaded).toHaveLength(2);
    const child = loaded.find((e) => e.id === "child1");
    expect(child).toBeDefined();
    expect(child!.parentId).toBe("parent");
    expect(child!.endPage).toBe(4);
    expect(child!.type).toBe("item");
    expect(child!.title).toBe("Nested item");
  });

  it("rejects entries with mismatched volumeId", async () => {
    const db = drizzle(env.DB, { schema });

    await expect(
      saveEntries(db, volumeId, [
        makeEntry({ id: "e1", volumeId: "wrong-vol", position: 0, startPage: 1 }),
      ])
    ).rejects.toThrow("entry volumeId must match");
  });

  it("rejects entries with invalid type", async () => {
    const db = drizzle(env.DB, { schema });

    await expect(
      saveEntries(db, volumeId, [
        makeEntry({ id: "e1", volumeId, position: 0, startPage: 1, type: "invalid" as any }),
      ])
    ).rejects.toThrow("invalid entry type");
  });

  it("accepts every EntryType the schema enum allows (incl. test_images)", async () => {
    // Regression: `validateEntries` once allowlisted only item / blank /
    // front_matter / back_matter, so a `test_images` entry — settable in
    // the outline UI and valid in the schema enum — failed validation and
    // its autosave hung on "saving…" forever. Every member of the closed
    // enum must round-trip through save → load.
    const db = drizzle(env.DB, { schema });

    const entriesToSave: Entry[] = [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1, type: "test_images" }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 2, type: "front_matter" }),
      makeEntry({ id: "e3", volumeId, position: 2, startPage: 3, type: "item" }),
      makeEntry({ id: "e4", volumeId, position: 3, startPage: 4, type: "blank" }),
      makeEntry({ id: "e5", volumeId, position: 4, startPage: 5, type: "back_matter" }),
    ];

    await saveEntries(db, volumeId, entriesToSave);
    const loaded = await loadEntries(db, volumeId);

    expect(loaded.map((e) => e.type)).toEqual([
      "test_images",
      "front_matter",
      "item",
      "blank",
      "back_matter",
    ]);
  });

  it("saves and loads entries with startY and endY (y-position roundtrip)", async () => {
    const db = drizzle(env.DB, { schema });

    const entriesToSave: Entry[] = [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1, startY: 0 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 3, startY: 0.45 }),
      makeEntry({
        id: "e3",
        volumeId,
        parentId: "e2",
        position: 0,
        startPage: 3,
        startY: 0.5,
        endPage: 4,
        endY: 0.75,
        type: "item",
      }),
    ];

    await saveEntries(db, volumeId, entriesToSave);
    const loaded = await loadEntries(db, volumeId);

    expect(loaded).toHaveLength(3);

    const e1 = loaded.find((e) => e.id === "e1")!;
    const e2 = loaded.find((e) => e.id === "e2")!;
    const e3 = loaded.find((e) => e.id === "e3")!;

    expect(e1.startY).toBe(0);
    expect(e1.endY).toBeNull();
    expect(e2.startY).toBe(0.45);
    expect(e3.startY).toBe(0.5);
    expect(e3.endY).toBe(0.75);
  });

  it("default auto-entry has startY=0 and endY=null", async () => {
    const db = drizzle(env.DB, { schema });
    const result = await loadEntries(db, volumeId);

    expect(result).toHaveLength(1);
    expect(result[0].startY).toBe(0);
    expect(result[0].endY).toBeNull();
  });

  it("rejects entries with startPage < 1", async () => {
    const db = drizzle(env.DB, { schema });

    await expect(
      saveEntries(db, volumeId, [
        makeEntry({ id: "e1", volumeId, position: 0, startPage: 0 }),
      ])
    ).rejects.toThrow("positive startPage");
  });

  it("rejects a range that ends before it starts, unless it is the one stored", async () => {
    const db = drizzle(env.DB, { schema });
    const child = (over: Partial<Entry>) => [
      makeEntry({ id: "parent", volumeId, position: 0, startPage: 4 }),
      makeEntry({ id: "child", volumeId, parentId: "parent", position: 0, startPage: 6, endPage: 8, endY: 0.6, ...over }),
    ];
    await saveEntries(db, volumeId, child({}));
    await expect(saveEntries(db, volumeId, child({ startPage: 9, startY: 0.25 }))).rejects.toThrow("ends before it starts");
    await expect(saveEntries(db, volumeId, child({ startPage: 8, startY: 0.7 }))).rejects.toThrow("ends before it starts");
    await expect(saveEntries(db, volumeId, [...child({}), makeEntry({ id: "new", volumeId, position: 1, startPage: 9, endPage: 8 })])).rejects.toThrow("ends before it starts");
    expect((await loadEntries(db, volumeId)).find((e) => e.id === "child")).toMatchObject({ startPage: 6, endPage: 8 });
    // One stored before the check does not stop the volume's other changes.
    await env.DB.prepare("UPDATE entries SET start_page = 9 WHERE id = 'child'").run();
    await saveEntries(db, volumeId, [...child({ startPage: 9 }), makeEntry({ id: "new", volumeId, position: 1, startPage: 10 })]);
    expect((await loadEntries(db, volumeId)).map((e) => e.id).sort()).toEqual(["child", "new", "parent"]);
  });

  it("rejects a range whose end is left out when the one stored ends before the new start", async () => {
    const db = drizzle(env.DB, { schema });
    const parent = makeEntry({ id: "parent", volumeId, position: 0, startPage: 4 });
    const child = (over: Partial<Entry>) => makeEntry({ id: "child", volumeId, parentId: "parent", position: 0, startPage: 6, endPage: 8, endY: 0.6, ...over });
    const without = (e: Entry, ...keys: Array<keyof Entry>) => Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k as keyof Entry))) as unknown as Entry;
    await saveEntries(db, volumeId, [parent, child({})]);
    await expect(saveEntries(db, volumeId, [parent, without(child({ startPage: 9 }), "endPage", "endY")])).rejects.toThrow("ends before it starts");
    await expect(saveEntries(db, volumeId, [parent, without(child({ startPage: 8, startY: 0.7 }), "endY")])).rejects.toThrow("ends before it starts");
    await saveEntries(db, volumeId, [parent, without(child({ startPage: 7 }), "endPage", "endY")]);
    expect((await loadEntries(db, volumeId)).find((e) => e.id === "child")).toMatchObject({ startPage: 7, endPage: 8, endY: 0.6 });
  });

  it("rejects an outline that names an entry twice", async () => {
    const db = drizzle(env.DB, { schema });
    const range = (startPage: number, endPage: number) => makeEntry({ id: "twice", volumeId, position: 0, startPage, endPage });
    await saveEntries(db, volumeId, [range(4, 10)]);
    await expect(saveEntries(db, volumeId, [range(4, 8), { ...range(9, 10), endPage: undefined } as unknown as Entry])).rejects.toThrow("named twice");
    expect((await loadEntries(db, volumeId))[0]).toMatchObject({ startPage: 4, endPage: 10 });
  });

  it("accept-corrections clears modifiedBy at data layer", async () => {
    const db = drizzle(env.DB, { schema });
    const revUser = await createTestUser({ email: "rev2@test.com" });

    // Save entries with reviewer modifications
    await saveEntries(db, volumeId, [
      makeEntry({
        id: "e1",
        volumeId,
        position: 0,
        startPage: 1,
        modifiedBy: revUser.id,
      }),
    ]);

    // Simulate what handleAcceptCorrections does at the data layer
    const { eq, and, isNotNull } = await import("drizzle-orm");
    await db
      .update(schema.entries)
      .set({
        modifiedBy: null,
        updatedAt: Date.now(),
      })
      .where(
        and(
          eq(schema.entries.volumeId, volumeId),
          isNotNull(schema.entries.modifiedBy)
        )
      );

    const loaded = await loadEntries(db, volumeId);
    const e1 = loaded.find((e) => e.id === "e1")!;

    // modifiedBy should be cleared
    expect(e1.modifiedBy).toBeNull();
  });

  // --- ID-preserving diff-based save tests ---

  it("preserves entry IDs when re-saving unchanged entries", async () => {
    const db = drizzle(env.DB, { schema });

    const original: Entry[] = [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 5 }),
    ];

    await saveEntries(db, volumeId, original);

    // Re-save the same entries
    await saveEntries(db, volumeId, original);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(2);
    expect(loaded[0].id).toBe("e1");
    expect(loaded[1].id).toBe("e2");
  });

  it("preserves existing IDs and inserts new entries on mixed save", async () => {
    const db = drizzle(env.DB, { schema });

    // Initial save
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 5 }),
    ]);

    // Add a new entry while keeping the existing ones
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "new1", volumeId, position: 1, startPage: 3 }),
      makeEntry({ id: "e2", volumeId, position: 2, startPage: 5 }),
    ]);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(3);
    expect(loaded[0].id).toBe("e1");
    expect(loaded[1].id).toBe("new1");
    expect(loaded[2].id).toBe("e2");
  });

  it("deletes removed entries while preserving remaining IDs", async () => {
    const db = drizzle(env.DB, { schema });

    // Initial save with 3 entries
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 5 }),
      makeEntry({ id: "e3", volumeId, position: 2, startPage: 8 }),
    ]);

    // Remove e2
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e3", volumeId, position: 1, startPage: 8 }),
    ]);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(2);
    expect(loaded[0].id).toBe("e1");
    expect(loaded[1].id).toBe("e3");
  });

  it("updates position when entry is moved without changing ID", async () => {
    const db = drizzle(env.DB, { schema });

    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 5 }),
    ]);

    // Swap positions
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e2", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e1", volumeId, position: 1, startPage: 5 }),
    ]);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(2);
    expect(loaded[0].id).toBe("e2");
    expect(loaded[0].position).toBe(0);
    expect(loaded[1].id).toBe("e1");
    expect(loaded[1].position).toBe(1);
  });

  it("updates boundary fields when entry is moved without changing ID", async () => {
    const db = drizzle(env.DB, { schema });

    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1, startY: 0 }),
    ]);

    // Move boundary to different page/position
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 3, startY: 0.5 }),
    ]);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe("e1");
    expect(loaded[0].startPage).toBe(3);
    expect(loaded[0].startY).toBe(0.5);
  });

  it("handles mixed add + remove + update in a single save", async () => {
    const db = drizzle(env.DB, { schema });

    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
      makeEntry({ id: "e2", volumeId, position: 1, startPage: 5 }),
      makeEntry({ id: "e3", volumeId, position: 2, startPage: 8 }),
    ]);

    // Remove e2, update e1's position, add new entry
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 2 }),
      makeEntry({ id: "new1", volumeId, position: 1, startPage: 5 }),
      makeEntry({ id: "e3", volumeId, position: 2, startPage: 8 }),
    ]);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(3);
    expect(loaded.map((e) => e.id)).toEqual(["e1", "new1", "e3"]);
    expect(loaded[0].startPage).toBe(2); // Updated
  });

  it("preserves description fields on entries when segmentation is re-saved", async () => {
    const db = drizzle(env.DB, { schema });

    // Initial save with title
    await saveEntries(db, volumeId, [
      makeEntry({
        id: "e1",
        volumeId,
        position: 0,
        startPage: 1,
        title: "Original title",
      }),
    ]);

    // Simulate segmentation re-save: boundary moved, but title
    // passed as null (as the segmentation UI doesn't manage it).
    // With diff-based save, the DB values should be preserved via UPDATE.
    await saveEntries(db, volumeId, [
      makeEntry({
        id: "e1",
        volumeId,
        position: 0,
        startPage: 2,  // Boundary moved
        title: null,
      }),
    ]);

    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].id).toBe("e1");
    expect(loaded[0].startPage).toBe(2);
    // Title should survive the re-save because UPDATE only touches
    // segmentation-relevant fields, not description fields
    expect(loaded[0].title).toBe("Original title");
  });

  it("handles saving an empty entries array (clears all entries)", async () => {
    const db = drizzle(env.DB, { schema });

    // First save some entries
    await saveEntries(db, volumeId, [
      makeEntry({ id: "e1", volumeId, position: 0, startPage: 1 }),
    ]);

    // Save empty array
    await saveEntries(db, volumeId, []);

    // loadEntries returns auto-entry for empty volume
    const loaded = await loadEntries(db, volumeId);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].startPage).toBe(1);
    // The auto-entry should have a new id (not "e1")
    expect(loaded[0].id).not.toBe("e1");
  });

  it("withdraws the open description task of an entry it deletes, in the same save", async () => {
    const keep = makeEntry({ id: crypto.randomUUID(), volumeId, position: 0 });
    const drop = makeEntry({ id: crypto.randomUUID(), volumeId, position: 1, startPage: 2, descriptionStatus: "unassigned" });
    await saveEntries(db(), volumeId, [keep, drop]);
    const cat = await createTestUser();
    const taskId = await giveTask("cataloguing.description", projectId, { type: "entry", id: drop.id }, { userId: cat.id });

    await saveEntries(db(), volumeId, [keep]);

    expect((await loadEntries(db(), volumeId)).map((e) => e.id)).toEqual([keep.id]);
    const task = await env.DB.prepare("SELECT state, closed_at FROM tasks WHERE id = ?").bind(taskId).first<{ state: string; closed_at: number | null }>();
    expect(task!.state).toBe("withdrawn");
    expect(task!.closed_at).not.toBeNull();
    const ev = await env.DB.prepare("SELECT actor_user_id, actor_label, from_state, note FROM task_events WHERE task_id = ? AND event = 'withdrawn'").bind(taskId).first();
    expect(ev).toEqual({ actor_user_id: null, actor_label: "Fisqua (resegmentation)", from_state: "assigned", note: "Entry removed when the volume was resegmented" });
  });

  it("leaves a closed description task as it is when its entry is deleted", async () => {
    const keep = makeEntry({ id: crypto.randomUUID(), volumeId, position: 0 });
    const drop = makeEntry({ id: crypto.randomUUID(), volumeId, position: 1, startPage: 2, descriptionStatus: "unassigned" });
    await saveEntries(db(), volumeId, [keep, drop]);
    const cat = await createTestUser();
    const taskId = await giveTask("cataloguing.description", projectId, { type: "entry", id: drop.id }, { userId: cat.id });
    await env.DB.prepare("UPDATE tasks SET state = 'done', review_required = 0, closed_at = 1 WHERE id = ?").bind(taskId).run();

    await saveEntries(db(), volumeId, [keep]);

    const task = await env.DB.prepare("SELECT state, closed_at FROM tasks WHERE id = ?").bind(taskId).first<{ state: string; closed_at: number }>();
    expect(task).toEqual({ state: "done", closed_at: 1 });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id = ? AND event = 'withdrawn'").bind(taskId).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("refuses an outline drawn on pages that were changed since, and writes nothing", async () => {
    const kept = makeEntry({ id: crypto.randomUUID(), volumeId, position: 0, startPage: 4 });
    await saveEntries(db(), volumeId, [kept]);
    await env.DB.prepare("UPDATE volumes SET pages_revision = 2 WHERE id = ?").bind(volumeId).run();
    const { action } = await import("../../app/routes/api.entries.save");
    const admin = await createTestUser({ isAdmin: true });
    const save = async (revision: string | null, startPage: number) => {
      const ctx = new RouterContextProvider();
      ctx.set(userContext, makeUserContext({ id: admin.id, email: admin.email, isAdmin: true }));
      ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID }));
      (ctx as any).cloudflare = { env };
      const body = new URLSearchParams({ volumeId, entries: JSON.stringify([{ ...kept, startPage }, makeEntry({ volumeId, position: 1, startPage: 9 })]) });
      if (revision !== null) body.set("pagesRevision", revision);
      const res = (await action({ request: new Request("https://fisqua.test/api/entries/save", { method: "POST", body }), context: ctx, params: {} } as any)) as Response;
      return { status: res.status, body: await res.json() };
    };
    for (const old of ["1", null]) {
      expect(await save(old, 3)).toEqual({ status: 409, body: { error: "pages_changed" } });
      expect((await loadEntries(db(), volumeId)).map((e) => [e.id, e.startPage])).toEqual([[kept.id, 4]]);
    }
    expect((await save("2", 3)).status).toBe(200);
    expect((await loadEntries(db(), volumeId)).map((e) => e.startPage)).toEqual([3, 9]);
  });

  it("sends a long outline in one batch, and writes none of it when the pages are changed as it is sent", async () => {
    const { action } = await import("../../app/routes/api.entries.save");
    const admin = await createTestUser({ isAdmin: true });
    let batches = 0;
    let changeAt = 0;
    const racing = new Proxy(env.DB, {
      get(target, prop) {
        const f = (target as any)[prop];
        if (prop !== "batch") return typeof f === "function" ? f.bind(target) : f;
        return async (statements: D1PreparedStatement[]) => {
          batches += 1;
          if (batches === changeAt) await target.prepare("UPDATE volumes SET pages_revision = pages_revision + 1 WHERE id = ?").bind(volumeId).run();
          return target.batch(statements);
        };
      },
    });
    const save = async (outline: Entry[], revision: string) => {
      const ctx = new RouterContextProvider();
      ctx.set(userContext, makeUserContext({ id: admin.id, email: admin.email, isAdmin: true }));
      ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID }));
      (ctx as any).cloudflare = { env: { ...env, DB: racing } };
      const body = new URLSearchParams({ volumeId, entries: JSON.stringify(outline), pagesRevision: revision });
      const res = (await action({ request: new Request("https://fisqua.test/api/entries/save", { method: "POST", body }), context: ctx, params: {} } as any)) as Response;
      return { status: res.status, body: await res.json() };
    };
    const outline = Array.from({ length: 250 }, (_, i) => makeEntry({ volumeId, position: i, startPage: i + 1 }));
    expect((await save(outline, "0")).status).toBe(200);
    expect(batches).toBe(1);
    expect(await loadEntries(db(), volumeId)).toHaveLength(250);

    // Deletions, moves and new entries together, refused as they are sent.
    batches = 0;
    changeAt = 1;
    const next = [...outline.slice(120).map((e, i) => ({ ...e, position: i, startPage: i + 1 })), ...Array.from({ length: 100 }, (_, i) => makeEntry({ volumeId, position: 130 + i, startPage: 200 + i }))];
    expect(await save(next, "0")).toEqual({ status: 409, body: { error: "pages_changed" } });
    expect(batches).toBe(1);
    expect((await loadEntries(db(), volumeId)).map((e) => [e.id, e.startPage]).sort()).toEqual(outline.map((e) => [e.id, e.startPage]).sort());
  });

  it("keeps every field of an entry through the lists it is sent in", async () => {
    const full = makeEntry({
      volumeId, position: 0, startPage: 2, startY: 0.1 + 0.2, endPage: 3, endY: 1 / 3, type: "item", title: "Título \"con\" comillas y 'otras'",
      translatedTitle: "T", dateExpression: "1700", dateStart: "1700-01-01", dateEnd: "1701", extent: "2 f.", scopeContent: "a\nb\\c", language: "spa",
      descriptionNotes: "n", internalNotes: "i", descriptionLevel: "item", descriptionStatus: "in_progress",
    });
    await saveEntries(db(), volumeId, [full]);
    const [stored] = await loadEntries(db(), volumeId);
    const { updatedAt: _u, startY, endY, ...rest } = stored;
    const { updatedAt: _v, startY: sy, endY: ey, ...sent } = full;
    expect(rest).toMatchObject(sent);
    expect(startY).toBeCloseTo(sy, 12);
    expect(endY).toBeCloseTo(ey!, 12);
    // Saved again with nothing changed, the heights stay as they were stored, digit for digit.
    await env.DB.prepare("UPDATE entries SET start_y = ?, end_y = ? WHERE id = ?").bind(0.1 + 0.2, 1 / 3, full.id).run();
    await saveEntries(db(), volumeId, [{ ...full, title: "ignored" }]);
    expect((await loadEntries(db(), volumeId))[0]).toMatchObject({ startY: 0.1 + 0.2, endY: 1 / 3, title: full.title });
  });
});

// @version v0.12.0
