/**
 * Tests — deleting a record that has comment threads
 *
 * This suite drives every way the app deletes a record by hand, or by
 * reverting the import that made it, on a database built from the real
 * migration files. For the pages of a description, a repository, an
 * entity and a place, and for the tree of descriptions, it pins that an
 * open thread refuses the deletion, whichever workspace started it, with
 * an answer that names nothing of the thread; that a thread started
 * between the page's reads and its write refuses it too; and that the
 * resolved and the deleted threads go with the record. For the reversal
 * of an import it pins that a description with an open thread is kept,
 * with what is above it, and counted among those kept. It pins the same
 * for a description with an open query and for one with a linked
 * preservation object, whose link the deletion would clear.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { drizzle } from "drizzle-orm/d1";
import { DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestEntity } from "../helpers/entities";
import { insertRow } from "../helpers/media-pipeline";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { createTestPlace } from "../helpers/places";
import { seedDescription, seedProject, seedRepository } from "../helpers/project-volumes";
import { racingDb } from "../helpers/racing-d1";
import { seedThread } from "../helpers/record-threads";
import { tenantContext, userContext } from "../../app/context";
import type { StagingStore } from "../../app/lib/import/staging.server";
import { finalizeRevertRun, loadRevertConfig, mintRevertRun, processDeleteBatch } from "../../app/lib/import/revert.server";
import type { HistoryRecordType } from "../../app/lib/record-history";

const rows = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>()).results;
const USER = "00000000-0000-4000-8000-000000000001";
const THEIRS = "00000000-0000-4000-8000-000000000002";
const admin = makeUserContext({ id: USER, isAdmin: true });

let repositoryId: string;
let codes = 0;
const code = () => String(++codes).padStart(5, "0");

/** Posts to the page of a record, or to the tree. Gives the action's answer, or the status of the response it answered with. */
async function post(module: { action: (args: any) => Promise<any> }, params: Record<string, string>, fields: Record<string, string>, db: D1Database): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: T }));
  (ctx as any).cloudflare = { env: { ...env, DB: db } };
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const answer = await module.action({ request: new Request("https://neogranadina.fisqua.test/admin", { method: "POST", body }), context: ctx, params });
  if (!(answer instanceof Response)) return answer;
  return answer.status === 302 ? { ok: true } : answer.json();
}

interface Path {
  name: string;
  type: HistoryRecordType;
  table: string;
  make: () => Promise<string>;
  remove: (id: string, db: D1Database) => Promise<any>;
  refusal: string;
}
/** An open query task that covers the record. Gives its id. */
async function seedQuery(type: "description" | "entity-link", recordId: string, descriptionId: string | null = null): Promise<string> {
  const id = crypto.randomUUID();
  const project = await seedProject(USER);
  const area = type === "description" ? "records" : "authorities";
  await insertRow("tasks", { id, tenant_id: T, project_id: project, kind: `${area}.reading`, subject_type: type, subject_id: recordId, origin_kind: "person", origin_user_id: USER, state: "backlog", write_id: "w", created_at: 1, updated_at: 1 });
  await insertRow("task_records", { task_id: id, record_type: type, record_id: recordId, access: "work", description_id: descriptionId });
  await insertRow("query_tasks", { task_id: id, tenant_id: T, query_kind: "reading", area, payload: "{}", created_at: 1 });
  return id;
}

/** A preservation object linked to the description. Gives its id. */
async function seedObject(descriptionId: string): Promise<string> {
  const id = crypto.randomUUID();
  await insertRow("preservation_objects", {
    id, federation_id: DEFAULT_TEST_FEDERATION_ID, tenant_id: T, ocfl_id: `test/${id}`, reference_code: `test-${id}`, description_id: descriptionId,
    unit_kind: "volume", head_version: 1, inventory_sha256: "0".repeat(64), created_at: 1, updated_at: 1,
  });
  return id;
}
const objectOf = async (id: string) => (await rows("SELECT description_id FROM preservation_objects WHERE id = ?", id))[0].description_id;

const makeDescription = () => seedDescription({ repositoryId, referenceCode: `co-test-${code()}` });
const PATHS: Path[] = [
  {
    name: "a description's page", type: "description", table: "descriptions", refusal: "delete_has_open_thread", make: makeDescription,
    remove: async (id, db) => post(await import("../../app/routes/_auth.admin.descriptions.$id"), { id }, { _action: "delete" }, db),
  },
  {
    name: "the tree of descriptions", type: "description", table: "descriptions", refusal: "delete_has_open_thread", make: makeDescription,
    remove: async (id, db) => post(await import("../../app/routes/_auth.admin.descriptions"), {}, { _action: "delete", descriptionId: id }, db),
  },
  {
    name: "a repository's page", type: "repository", table: "repositories", refusal: "has_open_thread", make: () => seedRepository(),
    remove: async (id, db) => post(await import("../../app/routes/_auth.admin.repositories.$id"), { id }, { _action: "delete" }, db),
  },
  {
    name: "an entity's page", type: "entity", table: "entities", refusal: "has_open_thread",
    make: async () => (await createTestEntity({ entityCode: `ne-a${code()}` })).id,
    remove: async (id, db) => post(await import("../../app/routes/_auth.admin.entities.$id"), { id }, { _action: "delete" }, db),
  },
  {
    name: "a place's page", type: "place", table: "places", refusal: "has_open_thread",
    make: async () => (await createTestPlace({ placeCode: `nl-a${code()}` })).id,
    remove: async (id, db) => post(await import("../../app/routes/_auth.admin.places.$id"), { id }, { _action: "delete" }, db),
  },
];

beforeAll(async () => {
  for (const f of migrationNames()) await env.DB.batch(migrationBatch(f));
  const has = async (table: string, id: string) => (await rows(`SELECT id FROM ${table} WHERE id = ?`, id)).length > 0;
  for (const [id, slug] of [[T, "neogranadina"], [OTHER, "other"]] as const) {
    if (!(await has("tenants", id))) await insertRow("tenants", { id, slug, name: slug, descriptive_standard: "isadg", created_at: 1, updated_at: 1 });
  }
  if (!(await has("federations", DEFAULT_TEST_FEDERATION_ID))) {
    await insertRow("federations", { id: DEFAULT_TEST_FEDERATION_ID, slug: "fed", name: "Fed", lead_tenant_id: T, created_at: 1 });
  }
  for (const id of [T, OTHER]) await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID, id).run();
  await insertRow("users", { id: USER, tenant_id: T, email: "u-1@example.test", is_admin: 1, created_at: 1, updated_at: 1 });
  await insertRow("users", { id: THEIRS, tenant_id: OTHER, email: "u-2@example.test", created_at: 1, updated_at: 1 });
});
beforeEach(async () => {
  repositoryId = await seedRepository();
});

for (const path of PATHS) {
  describe(`deleting from ${path.name}`, () => {
    const there = async (id: string) => (await rows(`SELECT id FROM ${path.table} WHERE id = ?`, id)).length === 1;

    it("is refused while a thread of any workspace is open, saying only that there is one", async () => {
      for (const over of [{}, { tenant_id: OTHER, author_id: THEIRS }]) {
        const id = await path.make();
        const thread = await seedThread(path.type, id, USER, { text: "Secret words", ...over });
        const answer = await path.remove(id, env.DB);
        expect(answer).toEqual({ ok: false, error: path.refusal });
        expect(await there(id)).toBe(true);
        expect(await rows("SELECT id FROM comments WHERE id = ?", thread)).toHaveLength(1);
        expect(await rows("SELECT id FROM changelog WHERE record_id = ?", id)).toEqual([]);
      }
    });

    it("is refused by a thread started between the reads and the write", async () => {
      const id = await path.make();
      const answer = await path.remove(id, racingDb(async () => void (await seedThread(path.type, id, USER))));
      expect(answer).toEqual({ ok: false, error: path.refusal });
      expect(await there(id)).toBe(true);
      expect(await rows("SELECT id FROM changelog WHERE record_id = ?", id)).toEqual([]);
    });

    it("takes the resolved and the deleted threads with the record", async () => {
      const id = await path.make();
      const resolved = await seedThread(path.type, id, USER, { resolved_at: 5, resolved_by: USER });
      await seedThread(path.type, id, USER, { parent_id: resolved });
      await seedThread(path.type, id, USER, { deleted_at: 5, deleted_by: USER });
      expect(await path.remove(id, env.DB)).toEqual({ ok: true });
      expect(await there(id)).toBe(false);
      expect(await rows(`SELECT id FROM comments WHERE ${path.type}_id = ?`, id)).toEqual([]);
      expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
    });
  });
}

describe("reverting an import", () => {
  const db = drizzle(env.DB);

  /** A file with two items, all made by one import. */
  async function imported(): Promise<{ runId: string; parent: string; items: string[] }> {
    const runId = crypto.randomUUID();
    await insertRow("stewardship_runs", { id: runId, tenant_id: T, kind: "import", message: "A test import", user_id: USER, status: "complete", created_at: 1 });
    const parent = await makeDescription();
    const items = [await makeDescription(), await makeDescription()];
    await env.DB.prepare("UPDATE descriptions SET child_count = 2 WHERE id = ?").bind(parent).run();
    for (const id of items) await env.DB.prepare("UPDATE descriptions SET parent_id = ?, depth = 1 WHERE id = ?").bind(parent, id).run();
    for (const [id, depth] of [[parent, 0], [items[0], 1], [items[1], 1]] as const) {
      await insertRow("changelog", { id: crypto.randomUUID(), record_id: id, record_type: "description", user_id: USER, diff: JSON.stringify({ depth: { new: depth } }), run_id: runId, kind: "create", created_at: 1 });
    }
    return { runId, parent, items };
  }
  const left = async (ids: string[]) => (await rows("SELECT id FROM descriptions WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(ids))).map((r) => r.id);

  it("keeps a description with an open thread, and what is above it, and counts it", async () => {
    const { runId, parent, items } = await imported();
    await seedThread("description", items[0], USER);
    await seedThread("description", items[1], USER, { resolved_at: 5, resolved_by: USER });
    const minted = await mintRevertRun(db, { tenantId: T, userId: USER, message: "Undo", targetRunId: runId });
    const config = await loadRevertConfig(db, { runId: minted!.runId });
    expect(await processDeleteBatch(db, config, config.deletes)).toEqual({ deleted: 1, skippedEdited: 0, skippedForeignChildren: 1, skippedOpenThread: 1, skippedOpenQuery: 0, skippedPreservationObject: 0 });
    expect((await left([parent, ...items])).sort()).toEqual([parent, items[0]].sort());
    expect(await rows("SELECT id FROM comments WHERE description_id = ?", items[1])).toEqual([]);
    expect(await rows("SELECT id FROM changelog WHERE record_id = ? AND run_id = ?", items[0], minted!.runId)).toEqual([]);
    const reports: string[] = [];
    const store = { put: async (_key: string, body: string) => void reports.push(body) } as unknown as StagingStore;
    await finalizeRevertRun(db, store, config, { deleted: 1, restored: 0, reinserted: 0, skippedEdited: 0, skippedForeignChildren: 1, skippedOpenThread: 1, skippedConflict: 0 });
    expect(JSON.parse(reports[0])).toMatchObject({ reverted: 1, kept: 2, counts: { skippedOpenThread: 1 } });
  });

  it("writes nothing when a thread is started while it runs, and keeps the description when it runs again", async () => {
    const { runId, parent, items } = await imported();
    const minted = await mintRevertRun(db, { tenantId: T, userId: USER, message: "Undo", targetRunId: runId });
    const config = await loadRevertConfig(db, { runId: minted!.runId });
    const racing = drizzle(racingDb(async () => void (await seedThread("description", items[1], USER))));
    await expect(processDeleteBatch(racing, config, config.deletes)).rejects.toThrow();
    expect(await left([parent, ...items])).toHaveLength(3);
    expect(await processDeleteBatch(db, config, config.deletes)).toMatchObject({ deleted: 1, skippedOpenThread: 1 });
  });

  it("keeps a description with an open query, and what is above it, and counts it apart", async () => {
    const { runId, parent, items } = await imported();
    await seedQuery("description", items[0]);
    const minted = await mintRevertRun(db, { tenantId: T, userId: USER, message: "Undo", targetRunId: runId });
    const config = await loadRevertConfig(db, { runId: minted!.runId });
    const racing = drizzle(racingDb(async () => void (await seedQuery("description", items[1]))));
    await expect(processDeleteBatch(racing, config, config.deletes)).rejects.toThrow();
    expect(await left([parent, ...items])).toHaveLength(3);
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 5 WHERE id IN (SELECT task_id FROM task_records WHERE record_id = ?)").bind(items[1]).run();
    expect(await processDeleteBatch(db, config, config.deletes)).toEqual({ deleted: 1, skippedEdited: 0, skippedForeignChildren: 1, skippedOpenThread: 0, skippedOpenQuery: 1, skippedPreservationObject: 0 });
    expect((await left([parent, ...items])).sort()).toEqual([parent, items[0]].sort());
  });

  it("keeps a description with a linked preservation object, and what is above it, and counts it apart", async () => {
    const { runId, parent, items } = await imported();
    const object = await seedObject(items[0]);
    const minted = await mintRevertRun(db, { tenantId: T, userId: USER, message: "Undo", targetRunId: runId });
    const config = await loadRevertConfig(db, { runId: minted!.runId });
    let late = "";
    const racing = drizzle(racingDb(async () => void (late = await seedObject(items[1]))));
    await expect(processDeleteBatch(racing, config, config.deletes)).rejects.toThrow();
    expect(await left([parent, ...items])).toHaveLength(3);
    expect(await objectOf(late)).toBe(items[1]);
    await env.DB.prepare("UPDATE preservation_objects SET description_id = NULL WHERE id = ?").bind(late).run();
    expect(await processDeleteBatch(db, config, config.deletes)).toEqual({ deleted: 1, skippedEdited: 0, skippedForeignChildren: 1, skippedOpenThread: 0, skippedOpenQuery: 0, skippedPreservationObject: 1 });
    expect((await left([parent, ...items])).sort()).toEqual([parent, items[0]].sort());
    expect(await objectOf(object)).toBe(items[0]);
    const reports: string[] = [];
    const store = { put: async (_key: string, body: string) => void reports.push(body) } as unknown as StagingStore;
    await finalizeRevertRun(db, store, config, { deleted: 1, restored: 0, reinserted: 0, skippedEdited: 0, skippedForeignChildren: 1, skippedOpenThread: 0, skippedPreservationObject: 1, skippedConflict: 0 });
    expect(JSON.parse(reports[0])).toMatchObject({ kept: 2 });
  });
});

for (const path of PATHS.filter((p) => p.type === "description")) {
  describe(`deleting from ${path.name} a description with a preservation object`, () => {
    it("is refused, and the object keeps its link", async () => {
      const id = await path.make();
      const object = await seedObject(id);
      expect(await path.remove(id, env.DB)).toEqual({ ok: false, error: "delete_has_preservation_object" });
      expect(await objectOf(object)).toBe(id);
      expect(await rows("SELECT id FROM changelog WHERE record_id = ?", id)).toEqual([]);
      await env.DB.prepare("UPDATE preservation_objects SET description_id = NULL WHERE id = ?").bind(object).run();
      expect(await path.remove(id, env.DB)).toEqual({ ok: true });
    });

    it("is refused by an object linked between the reads and the write", async () => {
      const id = await path.make();
      let object = "";
      const answer = await path.remove(id, racingDb(async () => void (object = await seedObject(id))));
      expect(answer).toEqual({ ok: false, error: "delete_has_preservation_object" });
      expect(await objectOf(object)).toBe(id);
    });
  });

  describe(`deleting from ${path.name} a description with a query`, () => {
    const there = async (id: string) => (await rows("SELECT id FROM descriptions WHERE id = ?", id)).length === 1;

    it("is refused while a query about it, or about its link to a person, is open", async () => {
      const [id, linked] = [await path.make(), await path.make()];
      const task = await seedQuery("description", id);
      const link = crypto.randomUUID();
      const person = (await createTestEntity({ entityCode: `ne-a${code()}` })).id;
      await insertRow("description_entities", { id: link, description_id: linked, entity_id: person, role: "creator", created_at: 1 });
      await seedQuery("entity-link", link);
      for (const d of [id, linked]) {
        expect(await path.remove(d, env.DB)).toEqual({ ok: false, error: "delete_has_open_query" });
        expect(await there(d)).toBe(true);
      }
      await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 5 WHERE id = ?").bind(task).run();
      expect(await path.remove(id, env.DB)).toEqual({ ok: true });
      expect(await there(id)).toBe(false);
    });

    it("is refused while a query about a link that was made again is open", async () => {
      const id = await path.make();
      const other = await path.make();
      const link = crypto.randomUUID();
      const person = (await createTestEntity({ entityCode: `ne-a${code()}` })).id;
      const make = (linkId: string) => insertRow("description_entities", { id: linkId, description_id: id, entity_id: person, role: "creator", created_at: 1 });
      await make(link);
      const task = await seedQuery("entity-link", link, id);
      await env.DB.prepare("DELETE FROM description_entities WHERE id = ?").bind(link).run();
      await make(crypto.randomUUID());
      expect(await path.remove(id, env.DB)).toEqual({ ok: false, error: "delete_has_open_query" });
      expect(await there(id)).toBe(true);
      expect(await path.remove(other, env.DB)).toEqual({ ok: true });
      await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 5 WHERE id = ?").bind(task).run();
      expect(await path.remove(id, env.DB)).toEqual({ ok: true });
    });

    it("is refused by a query raised between the reads and the write", async () => {
      const id = await path.make();
      const answer = await path.remove(id, racingDb(async () => void (await seedQuery("description", id))));
      expect(answer).toEqual({ ok: false, error: "delete_has_open_query" });
      expect(await there(id)).toBe(true);
      expect(await rows("SELECT id FROM changelog WHERE record_id = ?", id)).toEqual([]);
    });
  });
}

// @version v0.12.0
