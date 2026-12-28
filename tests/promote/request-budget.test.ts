/**
 * Tests — the D1 calls kept for the middleware before a promote action
 *
 * The Create descriptions page counts the D1 calls made through its own
 * database and keeps `MIDDLEWARE_D1_CALL_RESERVE` for those the
 * middleware makes before the action, which it does not count. This
 * suite runs the middleware an action under `/admin/cataloguing/promote`
 * passes through (the language's workspace, the session, the workspace,
 * a grant, the standing, the last-activity read and write, a grant's
 * audit row, the member and volunteer checks) over a counted D1 binding,
 * on its longest path: a POST by a steward grant-holder whose last
 * activity is old enough to be written again; a home member with no
 * role flag or standing in a workspace with both capabilities on, who
 * passes the three member-access reads on a project membership; an
 * impersonation session, which reaches the action; a volunteer, with the
 * two reads that classify one, refused with a 404 after them; and a
 * home administrator. The volunteer's refusal is checked to come from the
 * volunteer middleware, after the two classification reads ran there. The calls each makes, every one counted
 * as often as `retryD1Read` may run a read (three times; writes and the
 * volunteer reads, which are not retried, are counted the same, so the
 * check is stricter than the code), stay within the reserve.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, seedFederations, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedMember, seedProject } from "../helpers/project-volumes";
import { PLATFORM_TENANT_ID } from "../../app/lib/tenant";
import { federationMemberships } from "../../app/db/schema";
import { createSessionStorage } from "../../app/sessions.server";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { authMiddleware } from "../../app/middleware/auth.server";
import { confineMemberAccess } from "../../app/lib/reader.server";
import { confineVolunteer } from "../../app/lib/volunteer.server";
import { D1_READ_RETRY_WAITS_MS } from "../../app/lib/d1-overload";
import { countD1Calls } from "../../app/lib/promote/promote.server";
import { MIDDLEWARE_D1_CALL_RESERVE } from "../../app/lib/promote/page.server";

const URL_PROMOTE = "https://neogranadina.fisqua.test/admin/cataloguing/promote";

async function cookieFor(userId: string, impersonating?: { role: "isCataloguer"; sessionId: string; lastActivityAt: number }): Promise<string> {
  const { getSession, commitSession } = createSessionStorage(env.SESSION_SECRET);
  const session = await getSession();
  session.set("userId", userId);
  if (impersonating) session.set("impersonating", impersonating);
  return commitSession(session);
}

const CHAIN = [
  ["i18next", i18nextMiddleware],
  ["auth", authMiddleware],
  ["memberAccess", confineMemberAccess],
  ["volunteer", confineVolunteer],
] as const;
type Step = (typeof CHAIN)[number][0];

/** Each statement run (a batch counts as one), with the middleware that ran it. */
function recordStatements(binding: D1Database, current: () => Step) {
  const ran: Array<{ by: Step; sql: string }> = [];
  const wrap = (sql: string, stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(sql, target.bind(...values));
        if (prop === "all" || prop === "run" || prop === "first" || prop === "raw") {
          return (...a: unknown[]) => {
            ran.push({ by: current(), sql });
            return (target as any)[prop](...a);
          };
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const recorded = new Proxy(binding, {
    get(target, prop) {
      if (prop === "prepare") return (q: string) => wrap(q, target.prepare(q));
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          ran.push({ by: current(), sql: "batch" });
          return target.batch(stmts);
        };
      }
      const value = (target as any)[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { binding: recorded, ran };
}

/**
 * The middleware's D1 calls for a POST by this user, the statements each
 * middleware ran, whether the action was reached, and the Response a
 * middleware threw to stop the request, with which one threw it, if one
 * did; anything else thrown fails the test.
 */
async function middlewareCalls(
  userId: string,
  impersonating?: Parameters<typeof cookieFor>[1],
): Promise<{ calls: number; reached: boolean; stopped: Response | null; stoppedBy: Step | null; ran: Array<{ by: Step; sql: string }> }> {
  let step: Step = CHAIN[0][0];
  const recorded = recordStatements(env.DB, () => step);
  const counted = countD1Calls(recorded.binding);
  const ctx = new RouterContextProvider();
  (ctx as any).cloudflare = { env: { ...env, DB: counted.binding }, ctx: { waitUntil: () => {} } };
  const request = new Request(URL_PROMOTE, { method: "POST", headers: { Cookie: await cookieFor(userId, impersonating) }, body: new FormData() });
  let reached = false;
  let stoppedBy: Step | null = null;
  const run = async (i: number): Promise<unknown> => {
    if (i === CHAIN.length) {
      reached = true;
      return new Response("ok");
    }
    // As React Router does, a middleware that returns without calling `next` is followed by the rest.
    let called = false;
    const next = () => {
      called = true;
      return run(i + 1);
    };
    step = CHAIN[i][0];
    let res: unknown;
    try {
      res = await (CHAIN[i][1] as (args: any, next: () => Promise<unknown>) => Promise<unknown>)({ request, context: ctx, params: {} }, next);
    } catch (err) {
      // The first middleware a thrown Response leaves is the one that threw it.
      if (err instanceof Response && !called && stoppedBy === null) stoppedBy = CHAIN[i][0];
      throw err;
    }
    return called ? (res ?? new Response("ok")) : next();
  };
  // A middleware that stops the request (a 404 for a volunteer, say) has made its calls by then; the caller
  // checks which Response it was.
  let stopped: Response | null = null;
  try {
    await run(0);
  } catch (err) {
    if (!(err instanceof Response)) throw err;
    stopped = err;
  }
  // The calls made, printed so the reserve can be checked against them.
  console.log(`middleware D1 calls: ${counted.calls()}`);
  return { calls: counted.calls(), reached, stopped, stoppedBy, ran: recorded.ran };
}

const attempts = D1_READ_RETRY_WAITS_MS.length + 1;

describe("the D1 calls kept for the middleware", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDatabase);

  it("covers a steward grant-holder's POST, every read retried as often as allowed", async () => {
    await seedFederations();
    const holder = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID, isAdmin: true });
    await drizzle(env.DB).insert(federationMemberships).values({ id: crypto.randomUUID(), userId: holder.id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "steward", createdAt: Date.now() });
    const out = await middlewareCalls(holder.id);
    expect(out.stopped).toBeNull();
    expect(out.reached).toBe(true);
    // The grant's audit row was written: this is the longest path.
    expect((await env.DB.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'edit_on_behalf'").first<{ n: number }>())!.n).toBe(1);
    expect(out.calls).toBeGreaterThan(0);
    expect(out.calls * attempts).toBeLessThanOrEqual(MIDDLEWARE_D1_CALL_RESERVE);
  });

  it("covers a home member with no role flag or standing, both capabilities on and a project membership (the three member-access reads)", async () => {
    await env.DB.prepare("UPDATE tenants SET digitization_enabled = 1, crowdsourcing_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    const lead = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID });
    const member = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID });
    const projectId = await seedProject(lead.id);
    await seedMember(projectId, member.id, "member");
    const out = await middlewareCalls(member.id);
    expect(out.stopped).toBeNull();
    expect(out.reached).toBe(true);
    expect(out.calls * attempts).toBeLessThanOrEqual(MIDDLEWARE_D1_CALL_RESERVE);
  });

  it("covers an impersonation session", async () => {
    const operator = await createTestUser({ tenantId: PLATFORM_TENANT_ID, isAdmin: true });
    const out = await middlewareCalls(operator.id, { role: "isCataloguer", sessionId: "sess-budget", lastActivityAt: Date.now() });
    expect(out.stopped).toBeNull();
    expect(out.reached).toBe(true);
    expect(out.calls * attempts).toBeLessThanOrEqual(MIDDLEWARE_D1_CALL_RESERVE);
  });

  it("covers a volunteer, with the two reads that classify one", async () => {
    await env.DB.prepare("UPDATE tenants SET digitization_enabled = 1, crowdsourcing_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    const lead = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID });
    const volunteer = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID });
    const projectId = await seedProject(lead.id);
    await seedMember(projectId, volunteer.id, "member", "volunteer");
    const out = await middlewareCalls(volunteer.id);
    // Classified as a volunteer, then refused: this page is not one a volunteer works in.
    expect(out.reached).toBe(false);
    expect(out.stopped?.status).toBe(404);
    expect(out.stoppedBy).toBe("volunteer");
    // The two reads that classify a volunteer ran in that middleware, before it refused; a capture QC review is not one of them.
    const classifying = out.ran.filter((r) => r.by === "volunteer").map((r) => r.sql);
    expect(classifying.some((q) => /FROM tasks qk\s+JOIN capture_deliveries qd/.test(q))).toBe(false);
    expect(classifying.some((q) => /from "federation_memberships"/.test(q))).toBe(true);
    expect(classifying.some((q) => /select "is_platform_admin" from "users"/.test(q))).toBe(true);
    expect(out.calls * attempts).toBeLessThanOrEqual(MIDDLEWARE_D1_CALL_RESERVE);
  });

  it("covers a home administrator's POST", async () => {
    const member = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true });
    const out = await middlewareCalls(member.id);
    expect(out.stopped).toBeNull();
    expect(out.reached).toBe(true);
    expect(out.calls * attempts).toBeLessThanOrEqual(MIDDLEWARE_D1_CALL_RESERVE);
  });
});

// @version v0.12.0
