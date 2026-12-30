/**
 * Tests — the names an entity's sources give away
 *
 * This suite covers a person the federation shares whose sources name,
 * in the line of a merge, a record that belongs to one workspace. It
 * pins that the person's page gives that name only to a reader who can
 * open the record, and to the others neither the text nor a field to
 * edit; that a record the workspace owns keeps its text; and that the
 * exports and the rows a list reads carry "another record" in its
 * place, with the stored text unchanged.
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
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { shareFederation } from "../helpers/record-threads";
import { tenantContext, userContext, type User } from "../../app/context";
import { withReadableSources } from "../../app/lib/entity-sources.server";
import { readScopedEntities } from "../../app/lib/export/rows.server";

const TEXT = "Box 3\nMerged into Private Person (ne-pppppp) on 2026-12-01\nSplit into Person B (ne-bbbbbb) on 2026-12-02";
const db = drizzle(env.DB);
let admin: User;

const owner = (id: string, tenantId: string | null) => env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(tenantId, id).run();
const sources = (id: string, text: string) => env.DB.prepare("UPDATE entities SET sources = ? WHERE id = ?").bind(text, id).run();

async function page(tenantId: string, id = "shared") {
  const { loader } = await import("../../app/routes/_auth.admin.entities.$id");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: tenantId }));
  (ctx as any).cloudflare = { env };
  const data: any = await loader({ request: new Request(`https://x.fisqua.test/admin/entities/${id}`), context: ctx, params: { id } } as any);
  return { data, text: JSON.stringify(data) };
}

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const row = await createTestUser({ name: "Admin", isAdmin: true });
  admin = makeUserContext({ id: row.id, email: row.email, name: "Admin", isAdmin: true });
  await createTestEntity({ id: "shared", entityCode: "ne-aaaaaa", displayName: "Person A" });
  await createTestEntity({ id: "b", entityCode: "ne-bbbbbb", displayName: "Person B" });
  await createTestEntity({ id: "private", entityCode: "ne-pppppp", displayName: "Private Person" });
  await owner("private", OTHER);
  await sources("shared", TEXT);
});

describe("the page of a shared person", () => {
  it("leaves out the name and code of a record the reader cannot open, and the text they would edit", async () => {
    await shareFederation();
    const { data, text } = await page(T);
    expect(text).not.toMatch(/Private Person|ne-pppppp/);
    expect(data.entity.sources).toBeNull();
    expect(data.sourcesShown).toMatchObject({ is: "parts", parts: ["Box 3\nMerged into ", { name: null, code: null }, " on 2026-12-01\nSplit into ", { name: "Person B" }, " on 2026-12-02"] });
  });

  it("gives the text to a reader who can open every record it names", async () => {
    await shareFederation();
    const { data } = await page(OTHER);
    expect(data).toMatchObject({ entity: { sources: TEXT }, sourcesShown: null });
  });

  it("withholds a line written over, since the name cannot be told from the rest", async () => {
    await shareFederation();
    await sources("shared", "Merged into Private Person (ne-pppppp), see box 4");
    const { data, text } = await page(T);
    expect(text).not.toMatch(/Private Person|ne-pppppp/);
    expect(data.sourcesShown).toEqual({ is: "changed" });
  });

  it("keeps the text of a record the workspace owns, of a federation with one workspace, and any text that names no record", async () => {
    expect((await page(T)).data.entity.sources).toBe(TEXT);
    await shareFederation();
    await owner("shared", T);
    expect((await page(T)).data.entity.sources).toBe(TEXT);
    await owner("shared", null);
    await sources("shared", "Merged into the collection in 2002");
    expect((await page(T)).data).toMatchObject({ entity: { sources: "Merged into the collection in 2002" }, sourcesShown: null });
  });
});

describe("files and lists", () => {
  const federation = makeTenantContext().federationId;
  const WITHOUT = "Box 3\nMerged into another record on 2026-12-01\nSplit into Person B (ne-bbbbbb) on 2026-12-02";

  it("writes another record for the name and code, and leaves the stored text", async () => {
    await shareFederation();
    const [row] = await readScopedEntities(db, makeTenantContext(), ["shared"]);
    expect(row.sources).toBe(WITHOUT);
    expect((await env.DB.prepare("SELECT sources FROM entities WHERE id = 'shared'").first())!.sources).toBe(TEXT);
  });

  it("keeps the name when the owning workspace is among those the file is for", async () => {
    await shareFederation();
    const rows = [{ tenantId: null, sources: TEXT }, { tenantId: null, sources: null }, { tenantId: T, sources: TEXT }];
    expect((await withReadableSources(db, federation, [T, OTHER], rows)).map((r) => r.sources)).toEqual([TEXT, null, TEXT]);
    expect((await withReadableSources(db, federation, [T], rows)).map((r) => r.sources)).toEqual([WITHOUT, null, TEXT]);
  });

  it("drops what follows the first words of a line written over", async () => {
    await shareFederation();
    const rows = [{ tenantId: null, sources: "Merged into Private Person (ne-pppppp), see box 4\nBox 5" }];
    expect((await withReadableSources(db, federation, [T], rows))[0].sources).toBe("Merged into another record\nBox 5");
  });
});

// @version v0.12.0
