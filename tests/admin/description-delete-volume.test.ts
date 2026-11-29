/**
 * Tests — a description that anchors a volume is not deleted
 *
 * This suite pins the `has_volume` refusal of `deleteDescription`. A
 * description that a cataloguing volume is anchored to
 * (`volumes.description_id`) is refused before any write, with the
 * volume's id, and no journal row is written; both delete routes answer
 * with the `delete_has_volume` token, which the description page shows
 * as its message. A description no volume is anchored to is deleted as
 * before.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedRepository, seedDescription, seedProject, seedVolume, holdVolume } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { action as descriptionPage } from "../../app/routes/_auth.admin.descriptions.$id";
import { action as descriptionTree } from "../../app/routes/_auth.admin.descriptions";
import { deleteDescription } from "../../app/lib/description-delete.server";

const db = drizzle(env.DB, { schema });
let admin: User;

async function post(action: (args: any) => Promise<unknown>, params: Record<string, string>, fields: Record<string, string>) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: T }));
  (ctx as any).cloudflare = { env };
  try {
    return await action({
      request: new Request("http://neogranadina.fisqua.test/admin/x", {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params,
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

const journalFor = (id: string) => db.select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).all();
const description = (id: string) => db.select().from(schema.descriptions).where(eq(schema.descriptions.id, id)).get();

describe("deleting a description that is a volume", () => {
  let descId: string, bare: string, v: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const u = await createTestUser({ tenantId: T, isAdmin: true });
    admin = makeUserContext({ id: u.id, tenantId: T, isAdmin: true });
    const repo = await seedRepository();
    descId = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-DEL" });
    bare = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-BARE" });
    const project = await seedProject(u.id);
    v = await seedVolume({ projectId: project, referenceCode: "CO-VA-DEL", descriptionId: descId });
    await holdVolume(project, v, 1);
  });

  it("deleteDescription refuses a description a volume is anchored to, and writes no journal row", async () => {
    expect(await deleteDescription(db, { tenantId: T, descriptionId: descId, userId: admin.id, now: 10 })).toEqual({
      ok: false,
      reason: "has_volume",
      volumeId: v,
    });
    expect(await journalFor(descId)).toEqual([]);
    expect(await description(descId)).toBeDefined();
  });

  it("both delete routes answer with the has_volume token", async () => {
    expect(await post(descriptionPage, { id: descId }, { _action: "delete" })).toMatchObject({ ok: false, error: "delete_has_volume" });
    const res = (await post(descriptionTree, {}, { _action: "delete", descriptionId: descId })) as Response;
    expect(await res.json()).toMatchObject({ ok: false, error: "delete_has_volume" });
    expect(await description(descId)).toBeDefined();
  });

  it("a description no volume is anchored to is deleted as before", async () => {
    expect(await deleteDescription(db, { tenantId: T, descriptionId: bare, userId: admin.id, now: 10 })).toEqual({ ok: true });
    expect(await description(bare)).toBeUndefined();
    expect((await journalFor(bare)).map((r) => r.kind)).toEqual(["delete"]);
  });
});

// @version v0.10.0
