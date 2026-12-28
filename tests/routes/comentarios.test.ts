/**
 * Tests — the list of open threads
 *
 * This suite drives the loader of `/comentarios`. It pins that every
 * open thread of the workspace is a row, by its last comment, newest
 * first, with its record, the words it opens with, who started it and
 * how many replies it has; that resolved and deleted threads are not on
 * it; the pages of fifty and the filter by type of record; that a reader
 * is given the types whose pages they can open; that a steward is also
 * given the other workspaces' threads on the records the federation
 * shares, and nobody else anything of them; who is refused; and that the
 * reads go through the index of open threads.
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
import { recordingD1 } from "../helpers/recording-d1";
import { seedThread, shareFederation } from "../helpers/record-threads";
import { tenantContext, userContext, type Tenant, type User } from "../../app/context";

async function list(user: User, search = "", opts: { tenant?: Partial<Tenant>; db?: D1Database } = {}): Promise<{ status: number; data: any }> {
  const { loader } = await import("../../app/routes/_auth.comentarios");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, ...opts.tenant }));
  (ctx as any).cloudflare = { env: { ...env, DB: opts.db ?? env.DB } };
  try {
    return { status: 200, data: await loader({ request: new Request(`https://neogranadina.fisqua.test/comentarios${search}`), context: ctx, params: {} } as any) };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}
const idsOf = (answer: { data: any }) => answer.data.rows.map((r: any) => r.id);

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
  await seedRepository(T, "r-a");
  await createTestDescription({ id: "d-a", tenantId: T, repositoryId: "r-a", descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" });
  await createTestEntity({ id: "ent-a", entityCode: "ne-a00001", displayName: "Person A" });
  await createTestPlace({ id: "pl-a", placeCode: "nl-a00001", displayName: "Place A" });
});

describe("the open threads", () => {
  it("lists each once, by its last comment, with its record, its opening words, who started it and its replies", async () => {
    const letter = await seedThread("description", "d-a", records.id, { created_at: 100, text: `${"word ".repeat(60)}end` });
    const person = await seedThread("entity", "ent-a", authorities.id, { created_at: 200, text: "One\ntwo" });
    await seedThread("description", "d-a", admin.id, { parent_id: letter, created_at: 300 });
    await seedThread("description", "d-a", admin.id, { parent_id: letter, created_at: 400, deleted_at: 401 });
    await seedThread("place", "pl-a", admin.id, { resolved_at: 5, resolved_by: admin.id });
    await seedThread("repository", "r-a", admin.id, { deleted_at: 5 });
    const { data } = await list(admin);
    expect(data).toMatchObject({ total: 2, page: 1, type: "" });
    expect(data.rows).toEqual([
      { id: letter, type: "description", name: "A letter", code: "co-test-1", href: `/admin/descriptions/d-a/comments#${letter}`, opening: expect.stringMatching(/^word word .*word…$/), author: "Records", workspace: null, replies: 1, lastAt: 300 },
      { id: person, type: "entity", name: "Person A", code: "ne-a00001", href: `/admin/entities/ent-a/comments#${person}`, opening: "One two", author: "Authorities", workspace: null, replies: 0, lastAt: 200 },
    ]);
    expect(data.rows[0].opening.length).toBeLessThanOrEqual(161);
  });

  it("gives fifty a page, and the last page for a number past it", async () => {
    for (let i = 0; i < 53; i += 1) await seedThread("place", "pl-a", admin.id, { id: `th-${String(i).padStart(2, "0")}`, created_at: 7 });
    const first = await list(admin);
    const last = await list(admin, "?page=9");
    expect(first.data.rows).toHaveLength(50);
    expect(last.data).toMatchObject({ total: 53, page: 2 });
    expect(new Set([...idsOf(first), ...idsOf(last)]).size).toBe(53);
  });

  it("gives a reader the types whose pages they can open, and filters by one of them", async () => {
    const made = {
      description: await seedThread("description", "d-a", admin.id),
      repository: await seedThread("repository", "r-a", admin.id),
      entity: await seedThread("entity", "ent-a", admin.id),
      place: await seedThread("place", "pl-a", admin.id),
    };
    const sees = async (user: User, search = "", opts = {}) => idsOf(await list(user, search, opts)).sort();
    expect(await sees(admin)).toEqual(Object.values(made).sort());
    expect(await sees(records)).toEqual([made.description, made.repository].sort());
    expect(await sees(authorities)).toEqual([made.entity, made.place].sort());
    expect((await list(records)).data.types).toEqual(["description", "repository"]);
    expect(await sees(admin, "", { tenant: { authoritiesEnabled: false } })).toEqual([made.description, made.repository].sort());
    for (const [type, id] of Object.entries(made)) expect(await sees(admin, `?type=${type}`)).toEqual([id]);
    // A type the reader does not have is no filter at all.
    expect(await sees(records, "?type=entity")).toEqual([made.description, made.repository].sort());
  });

  it("gives a steward the other workspaces' threads on what the federation shares, and no one else anything of them", async () => {
    await shareFederation();
    await createTestEntity({ id: "ent-b", entityCode: "ot-b00001", displayName: "Their person" });
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = 'ent-b'").bind(OTHER).run();
    const own = await seedThread("entity", "ent-a", authorities.id, { created_at: 10 });
    const shared = await seedThread("entity", "ent-a", theirs.id, { tenant_id: OTHER, created_at: 20, text: "Secret words" });
    const hidden = await seedThread("entity", "ent-b", theirs.id, { tenant_id: OTHER, created_at: 30 });
    const steward = await list(admin);
    expect(idsOf(steward)).toEqual([shared, own]);
    expect(steward.data.rows[0]).toMatchObject({ workspace: expect.any(String), author: "Their admin" });
    expect(JSON.stringify(steward.data)).not.toContain(hidden);
    const json = JSON.stringify((await list(authorities)).data);
    for (const text of [shared, hidden, "Secret words", "Their admin", "Their person", OTHER]) expect(json).not.toContain(text);
    expect((await list(authorities)).data.total).toBe(1);
  });

  it("is refused to volunteers and to whoever opens no type of record, and is not there without the work system", async () => {
    expect((await list(makeUserContext({ id: admin.id, standing: "volunteer" }))).status).toBe(403);
    expect((await list(makeUserContext({ id: admin.id, standing: "cataloguer" }))).status).toBe(403);
    expect((await list(admin, "", { tenant: { workSystemEnabled: false } })).status).toBe(404);
  });

  it("reads through the index of open threads, for a workspace and for a steward, and each record by its id", async () => {
    await shareFederation();
    await seedThread("entity", "ent-a", authorities.id);
    for (const [user, search] of [[authorities, ""], [admin, ""], [admin, "?type=description"]] as const) {
      const { db, statements } = recordingD1();
      await list(user, search, { db });
      const reads = statements.filter((s) => /(from|join) "comments"/.test(s.sql));
      expect(reads).toHaveLength(2);
      for (const read of reads) {
        const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill(null)).all<{ detail: string }>()).results.map((p) => p.detail).join("\n");
        expect(plan).toMatch(/SEARCH comments USING INDEX comment_open_threads_idx \(tenant_id=\?/);
        expect(plan).not.toMatch(/SCAN (comments|descriptions|entities|places|repositories|users|tenants)/);
        for (const table of ["descriptions", "repositories", "entities", "places"]) expect(plan).toMatch(new RegExp(`SEARCH ${table} USING INDEX sqlite_autoindex_${table}_1 \\(id=\\?\\)`));
      }
    }
  });
});

// @version v0.12.0
