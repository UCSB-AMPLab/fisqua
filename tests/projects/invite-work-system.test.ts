/**
 * Tests — an invitation is not accepted with the work system off
 *
 * This suite pins that `acceptInvite` refuses a project invitation once
 * the work system is off. An invitation can be issued while the work
 * system is on and accepted after it has been turned off. `acceptInvite`
 * checks the work system of the workspace that owns the project: with
 * it off the invitation is refused, left unconsumed, and no membership
 * is written, and the accept route answers as it does for any invitation
 * it cannot use. With it on, the invitation is accepted as before.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { acceptInvite } from "../../app/lib/invites.server";
import { loader } from "../../app/routes/invite.accept";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const one = <T,>(sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).first<T>();

describe("accepting an invitation", () => {
  let token: string;
  let projectId: string;
  let inviteeId: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    const lead = await createTestUser({ email: "lead-invite@example.test" });
    inviteeId = (await createTestUser({ email: "invitee@example.test" })).id;
    projectId = crypto.randomUUID();
    token = crypto.randomUUID();
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Proyecto', ?, 1, 1)", projectId, DEFAULT_TEST_TENANT_ID, lead.id);
    await run(
      "INSERT INTO project_invites (id, project_id, email, roles, invited_by, token, expires_at, created_at) VALUES (?, ?, 'invitee@example.test', '[\"cataloguer\"]', ?, ?, ?, 1)",
      crypto.randomUUID(),
      projectId,
      lead.id,
      token,
      Date.now() + 86_400_000,
    );
  });

  const setWorkSystem = (on: boolean) => run("UPDATE tenants SET crowdsourcing_enabled = ? WHERE id = ?", on ? 1 : 0, DEFAULT_TEST_TENANT_ID);
  const memberships = async () => (await one<{ n: number }>("SELECT COUNT(*) AS n FROM project_members WHERE user_id = ?", inviteeId))!.n;
  const acceptedAt = async () => (await one<{ accepted_at: number | null }>("SELECT accepted_at FROM project_invites WHERE token = ?", token))!.accepted_at;

  it("is refused with the work system off, unconsumed and with no membership", async () => {
    await setWorkSystem(false);
    expect(await acceptInvite(drizzle(env.DB), token)).toMatchObject({ success: false });
    expect(await acceptedAt()).toBeNull();
    expect(await memberships()).toBe(0);
  });

  it("the accept link answers as for an unusable invitation with the work system off", async () => {
    await setWorkSystem(false);
    const context = new RouterContextProvider();
    (context as any).cloudflare = { env: { ...env, SESSION_SECRET: "test-session-secret" } };
    let thrown: unknown;
    try {
      await loader({ request: new Request(`https://neogranadina.fisqua.test/invite/accept?token=${token}`), context, params: {} } as any);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe("/login?error=invalid-invite");
    expect(await acceptedAt()).toBeNull();
    expect(await memberships()).toBe(0);
  });

  it("is accepted with the work system on", async () => {
    await setWorkSystem(true);
    expect(await acceptInvite(drizzle(env.DB), token)).toMatchObject({ success: true, projectId });
    expect(await acceptedAt()).not.toBeNull();
    expect(await memberships()).toBe(1);
  });
});

// @version v0.10.0
