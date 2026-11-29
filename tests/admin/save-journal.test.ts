/**
 * Tests — record saves and the publish toggle journalled in their batches
 *
 * This suite pins, against the test D1, that the hand saves of the
 * description, entity, place and repository pages, and the description
 * page's publish toggle, write their `update` row of the stewardship
 * journal in the same batch as the write it records:
 *
 *   - a save writes one `update` row of the fields it changed, with the
 *     commit note and `run_id` NULL, in one batch;
 *   - a save that changes nothing writes no row;
 *   - a save whose record moved after the action's read writes no row
 *     and returns the conflict, because the row is written under the
 *     save's own condition;
 *   - the toggle writes an `update` row of `isPublished` and stamps
 *     `updatedBy`; a toggle that lost the race writes none;
 *   - a repository save writes its row in the batch that moves its
 *     descriptions' versions, and a duplicate code or a lost race writes
 *     no row and moves no description.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action as descriptionPage } from "../../app/routes/_auth.admin.descriptions.$id";
import { action as entityPage } from "../../app/routes/_auth.admin.entities.$id";
import { action as placePage } from "../../app/routes/_auth.admin.places.$id";
import { action as repositoryPage } from "../../app/routes/_auth.admin.repositories.$id";

const A = DEFAULT_TEST_TENANT_ID;
const LOADED = 1000;
const db = () => drizzle(env.DB, { schema });

let admin: User;
let batches = 0;

/** The real binding, counting batches; `before` runs once, before the first batch. */
function binding(before?: string): D1Database {
  let raced = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          batches += 1;
          if (before && !raced) {
            raced = true;
            await target.prepare(before).run();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function post(
  action: (args: any) => Promise<unknown>,
  id: string,
  fields: Record<string, string>,
  DB: D1Database = binding(),
): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: A, multiRepositoryEnabled: true }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  try {
    return await action({
      request: new Request(`http://neogranadina.fisqua.test/admin/x/${id}`, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params: { id },
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

const journalFor = (id: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).orderBy(sql`rowid`).all();
const description = (id: string) => db().select().from(schema.descriptions).where(eq(schema.descriptions.id, id)).get();

async function at(table: string, id: string) {
  await env.DB.prepare(`UPDATE ${table} SET notes = 'Nota guardada', updated_at = ? WHERE id = ?`).bind(LOADED, id).run();
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: u.id, isAdmin: true });
  batches = 0;
});

describe("a description save and the publish toggle", () => {
  let id: string;
  beforeEach(async () => {
    const repoId = (await createTestRepository({ code: "SJ" })).id;
    id = (await createTestDescription({ repositoryId: repoId, referenceCode: "SJ-1", title: "Carta" })).id as string;
    await env.DB.prepare(
      "UPDATE descriptions SET extent = '2 legajos', scope_content = 'Actas', date_expression = '1600', creator_display = 'Cabildo', is_published = 0 WHERE id = ?",
    ).bind(id).run();
    await at("descriptions", id);
  });

  it("a description save writes one update row in the batch of the save", async () => {
    const res = await post(descriptionPage, id, { _action: "update", _updatedAt: String(LOADED), notes: "Nota nueva", commitNote: "fecha" });
    expect(res).toMatchObject({ ok: true, message: "updated" });
    const rows = await journalFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "description", kind: "update", userId: admin.id, runId: null, note: "fecha", createdAt: res.updatedAt });
    expect(JSON.parse(rows[0].diff)).toEqual({ notes: { old: "Nota guardada", new: "Nota nueva" } });
    expect(batches).toBe(1);
  });

  it("a save that changes nothing writes no row", async () => {
    expect(await post(descriptionPage, id, { _action: "update", _updatedAt: String(LOADED), notes: "Nota guardada" })).toMatchObject({ ok: true });
    expect(await journalFor(id)).toEqual([]);
  });

  it("a save whose version moved after the read writes no row and returns the conflict", async () => {
    const res = await post(
      descriptionPage,
      id,
      { _action: "update", _updatedAt: String(LOADED), notes: "Nota nueva" },
      binding(`UPDATE descriptions SET updated_at = 99 WHERE id = '${id}'`),
    );
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect(await journalFor(id)).toEqual([]);
    expect((await description(id))!.notes).toBe("Nota guardada");
  });

  it("toggle_publish writes an update row of isPublished and stamps updatedBy", async () => {
    expect(await post(descriptionPage, id, { _action: "toggle_publish" })).toMatchObject({ ok: true });
    const rows = await journalFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "update", userId: admin.id, runId: null, note: null });
    expect(JSON.parse(rows[0].diff)).toEqual({ isPublished: { old: false, new: true } });
    expect((await description(id))!.updatedBy).toBe(admin.id);
    expect(batches).toBe(1);
  });

  it("a toggle that lost the race writes no row", async () => {
    const res = await post(descriptionPage, id, { _action: "toggle_publish" }, binding(`UPDATE descriptions SET updated_at = 99 WHERE id = '${id}'`));
    expect(res).toMatchObject({ ok: false });
    expect(await journalFor(id)).toEqual([]);
    expect((await description(id))!.isPublished).toBe(false);
  });
});

describe("the authority and repository saves", () => {
  it("an entity save writes one update row, and none when the save is refused", async () => {
    const id = (await createTestEntity({ entityCode: "ne-sj0001" })).id;
    await at("entities", id);
    const res = await post(entityPage, id, { _action: "update", _updatedAt: String(LOADED), notes: "Nota nueva", commitNote: "fuente" });
    expect(res).toMatchObject({ ok: true, message: "updated" });
    const rows = await journalFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "entity", kind: "update", userId: admin.id, runId: null, note: "fuente" });
    expect(JSON.parse(rows[0].diff)).toEqual({ notes: { old: "Nota guardada", new: "Nota nueva" } });
    expect(batches).toBe(1);

    const other = (await createTestEntity({ entityCode: "ne-sj0002" })).id;
    await at("entities", other);
    const refused = await post(
      entityPage,
      other,
      { _action: "update", _updatedAt: String(LOADED), notes: "Nota nueva" },
      binding(`UPDATE entities SET updated_at = 99 WHERE id = '${other}'`),
    );
    expect(refused).toMatchObject({ ok: false, error: "conflict" });
    expect(await journalFor(other)).toEqual([]);
  });

  it("an entity save that changes its functions journals them as the functions field", async () => {
    const id = (await createTestEntity({ entityCode: "ne-sj0003" })).id;
    await at("entities", id);
    await post(entityPage, id, { _action: "update", _updatedAt: String(LOADED), functions: "Escribano" });
    const diff = JSON.parse((await journalFor(id))[0].diff);
    expect(diff.functions).toEqual({ old: null, new: "Escribano" });
  });

  it("a place save writes one update row; a save that lost the race writes none", async () => {
    const id = (await createTestPlace({ label: "Tunja", displayName: "Tunja", placeCode: "nl-sj0001" })).id;
    await at("places", id);
    const res = await post(placePage, id, { _action: "update", _updatedAt: String(LOADED), notes: "Nota nueva" });
    expect(res).toMatchObject({ ok: true, message: "updated" });
    const rows = await journalFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "place", kind: "update", userId: admin.id, runId: null, note: null });
    expect(JSON.parse(rows[0].diff)).toEqual({ notes: { old: "Nota guardada", new: "Nota nueva" } });
    expect(batches).toBe(1);

    const other = (await createTestPlace({ label: "Vélez", displayName: "Vélez", placeCode: "nl-sj0002" })).id;
    await at("places", other);
    const refused = await post(
      placePage,
      other,
      { _action: "update", _updatedAt: String(LOADED), notes: "Nota nueva" },
      binding(`UPDATE places SET updated_at = 99 WHERE id = '${other}'`),
    );
    expect(refused).toMatchObject({ ok: false, error: "conflict" });
    expect(await journalFor(other)).toEqual([]);
  });

  describe("a repository save", () => {
    let repoId: string;
    let descId: string;
    const form = () => ({ _action: "update", _updatedAt: String(LOADED), code: "SJN", name: "Archivo", countryCode: "COL" });
    beforeEach(async () => {
      repoId = (await createTestRepository({ code: "SJR", name: "Archivo" })).id;
      await createTestRepository({ code: "TAKEN" });
      descId = (await createTestDescription({ repositoryId: repoId, referenceCode: "SJR-1" })).id as string;
      await at("repositories", repoId);
      await env.DB.prepare("UPDATE descriptions SET updated_at = 5 WHERE id = ?").bind(descId).run();
    });

    it("writes one update row in the batch that moves its descriptions' versions", async () => {
      const res = await post(repositoryPage, repoId, form());
      expect(res).toMatchObject({ ok: true, message: "updated" });
      const rows = await journalFor(repoId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ recordType: "repository", kind: "update", userId: admin.id, runId: null });
      expect(JSON.parse(rows[0].diff)).toEqual({ code: { old: "SJR", new: "SJN" } });
      expect((await description(descId))!.updatedAt).toBeGreaterThan(5);
      expect(batches).toBe(1);
    });

    it("a save that lost the race writes no row and moves no description", async () => {
      const res = await post(repositoryPage, repoId, form(), binding(`UPDATE repositories SET updated_at = 99 WHERE id = '${repoId}'`));
      expect(res).toMatchObject({ ok: false, error: "conflict" });
      expect(await journalFor(repoId)).toEqual([]);
      expect((await description(descId))!.updatedAt).toBe(5);
    });

    it("stamps updated_by and leaves it out of the diff", async () => {
      await post(repositoryPage, repoId, form());
      expect((await db().select().from(schema.repositories).where(eq(schema.repositories.id, repoId)).get())!.updatedBy).toBe(admin.id);
      expect(Object.keys(JSON.parse((await journalFor(repoId)).at(-1)!.diff))).not.toContain("updatedBy");
    });

    it("a duplicate code writes no row", async () => {
      expect(await post(repositoryPage, repoId, { ...form(), code: "TAKEN" })).toMatchObject({ ok: false, error: "duplicate_code" });
      expect(await journalFor(repoId)).toEqual([]);
      expect((await description(descId))!.updatedAt).toBe(5);
    });
  });
});

// @version v0.10.0
