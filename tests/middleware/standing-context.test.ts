/**
 * Tests — the auth middleware puts the standing and pronouns on the user
 *
 * This suite drives `app/middleware/auth.server.ts` with a real session
 * cookie and pins what it hands to every loader as the acting person:
 *
 *   - a home member carries the standing of the request workspace and
 *     their own pronouns;
 *   - a grant-holder with no row in the member workspace is a Cataloguer
 *     by the federation's default, and one with a row reads the row,
 *     whatever their home workspace holds;
 *   - a platform admin is a Reviewer, from no row;
 *   - no grant's effective flags carry a cataloguer flag.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { authMiddleware } from "../../app/middleware/auth.server";
import { userContext } from "../../app/context";
import { createSessionStorage } from "../../app/sessions.server";
import { federationMemberships } from "../../app/db/schema";
import { grantEffectiveRoleFlags, type FederationRole } from "../../app/lib/federation.server";

const TEST_SECRET = "test-session-secret";
const URL_IN_DEFAULT = "https://neogranadina.fisqua.test/dashboard";

async function cookieFor(userId: string): Promise<string> {
  const { getSession, commitSession } = createSessionStorage(TEST_SECRET);
  const session = await getSession();
  session.set("userId", userId);
  return commitSession(session);
}

async function effectiveUser(userId: string) {
  const ctx = new RouterContextProvider();
  (ctx as any).cloudflare = { env };
  const request = new Request(URL_IN_DEFAULT, { headers: { Cookie: await cookieFor(userId) } });
  await authMiddleware({ request, context: ctx } as any, async () => new Response("ok"));
  return ctx.get(userContext);
}

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const setStanding = (tenantId: string, userId: string, standing: string | null) =>
  run("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at) VALUES (?, ?, ?, NULL, 1)", tenantId, userId, standing);

async function grantHolder(role: FederationRole) {
  const holder = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
  await drizzle(env.DB).insert(federationMemberships).values({
    id: crypto.randomUUID(),
    userId: holder.id,
    federationId: DEFAULT_TEST_FEDERATION_ID,
    role,
    createdAt: Date.now(),
  });
  return holder;
}

describe("authMiddleware: standing and pronouns", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  it("a home member carries the standing of the request workspace and their pronouns", async () => {
    const member = await createTestUser();
    await run("UPDATE users SET pronouns = 'she' WHERE id = ?", member.id);
    await setStanding(DEFAULT_TEST_TENANT_ID, member.id, "reviewer");
    await setStanding(SECOND_TEST_TENANT_ID, member.id, "volunteer");
    expect(await effectiveUser(member.id)).toMatchObject({ standing: "reviewer", standingSource: "workspace", pronouns: "she" });
  });

  it("a home member with no row has no standing and no pronouns", async () => {
    const member = await createTestUser();
    expect(await effectiveUser(member.id)).toMatchObject({ standing: null, standingSource: "workspace", pronouns: null });
  });

  it("a staff grant-holder with no row in the member workspace is a Cataloguer by the federation's default", async () => {
    const holder = await grantHolder("staff");
    await setStanding(SECOND_TEST_TENANT_ID, holder.id, "reviewer");
    expect(await effectiveUser(holder.id)).toMatchObject({ standing: "cataloguer", standingSource: "federation_default" });
  });

  it("a steward grant-holder with a row reads the row", async () => {
    const holder = await grantHolder("steward");
    await setStanding(DEFAULT_TEST_TENANT_ID, holder.id, "volunteer");
    expect(await effectiveUser(holder.id)).toMatchObject({ standing: "volunteer", standingSource: "workspace" });
    await run("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?", holder.id);
    expect(await effectiveUser(holder.id)).toMatchObject({ standing: null, standingSource: "workspace" });
  });

  it("a platform admin is a Reviewer with no standings read", async () => {
    const pa = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
    await run("UPDATE users SET is_platform_admin = 1 WHERE id = ?", pa.id);
    await setStanding(DEFAULT_TEST_TENANT_ID, pa.id, "volunteer");
    expect(await effectiveUser(pa.id)).toMatchObject({ standing: "reviewer", standingSource: "platform_admin" });
  });

  it("no grant's effective flags carry isCataloguer", () => {
    expect("isCataloguer" in grantEffectiveRoleFlags("staff")).toBe(false);
    expect("isCataloguer" in grantEffectiveRoleFlags("steward")).toBe(false);
  });
});

// @version v0.12.0
