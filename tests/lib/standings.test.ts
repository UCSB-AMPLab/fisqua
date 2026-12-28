/**
 * Tests — reading and writing standings
 *
 * This suite pins `app/lib/standings.server.ts` against the test D1:
 *
 *   - `loadStanding` gives a row's value; with no row, a person reaching
 *     the workspace through a federation grant is a Cataloguer by the
 *     federation's default, and a person of the workspace has none; a
 *     row holding no standing ends the default;
 *   - `loadStandings` reads many people's stored rows at once, and
 *     `loadEffectiveStandings` their standings in effect, with the
 *     federation's default for a grant-holder who has no row;
 *   - `applySetStanding` writes the standing and one `set_standing`
 *     audit row with what the page showed and the new value, lands
 *     nothing when the stored state differs from what the page showed,
 *     refuses Volunteer with the volunteers switch off and any write
 *     with the work system off.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import {
  applyMigrations,
  cleanDatabase,
  getTestDb,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { tenants } from "../../app/db/schema";
import type { Tenant } from "../../app/context";
import { applySetStanding, loadEffectiveStandings, loadStanding, loadStandings } from "../../app/lib/standings.server";
import { federationMemberships } from "../../app/db/schema";
import { DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";

const T = DEFAULT_TEST_TENANT_ID;
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const setRow = (tenantId: string, userId: string, standing: string | null) =>
  run("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at) VALUES (?, ?, ?, NULL, 1)", tenantId, userId, standing);
const auditCount = async () =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'set_standing'").first<{ n: number }>())!.n;
const lastAudit = async () =>
  (await env.DB.prepare("SELECT * FROM audit_log WHERE action = 'set_standing' ORDER BY created_at DESC LIMIT 1").first<Record<string, string>>())!;

describe("standings", () => {
  let tenant: Tenant;
  let admin: { id: string; email: string };
  let person: { id: string };
  let staff: { id: string };

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    await run("UPDATE tenants SET crowdsourcing_enabled = 1, volunteers_enabled = 1 WHERE id = ?", T);
    tenant = (await getTestDb().select().from(tenants).where(eq(tenants.id, T)))[0];
    admin = await createTestUser({ email: "admin@example.test" });
    person = await createTestUser({ email: "person@example.test" });
    staff = await createTestUser({ email: "staff@example.test", tenantId: SECOND_TEST_TENANT_ID });
  });

  const base = () => ({
    d1: env.DB,
    tenant,
    targetUserId: person.id,
    actor: { user: admin, homeTenantId: T, impersonationSessionId: null },
    now: 1_000,
    newId: () => crypto.randomUUID(),
  });

  it("loadStanding: a row wins; no row via a grant is the federation's Cataloguer; no row at home is none", async () => {
    const db = getTestDb();
    expect(await loadStanding(db, T, person.id, false)).toEqual({ standing: null, source: "workspace" });
    expect(await loadStanding(db, T, staff.id, true)).toEqual({ standing: "cataloguer", source: "federation_default" });
    await setRow(T, person.id, "reviewer");
    await setRow(T, staff.id, "volunteer");
    expect(await loadStanding(db, T, person.id, false)).toEqual({ standing: "reviewer", source: "workspace" });
    expect(await loadStanding(db, T, staff.id, true)).toEqual({ standing: "volunteer", source: "workspace" });
  });

  it("loadStanding: a NULL row via a grant is no standing, not the default", async () => {
    await setRow(T, staff.id, null);
    expect(await loadStanding(getTestDb(), T, staff.id, true)).toEqual({ standing: null, source: "workspace" });
  });

  it("loadStandings reads many people, and only rows of the workspace asked for", async () => {
    await setRow(T, person.id, "reviewer");
    await setRow(T, admin.id, null);
    await setRow(SECOND_TEST_TENANT_ID, staff.id, "cataloguer");
    const map = await loadStandings(getTestDb(), T, [person.id, admin.id, staff.id]);
    expect(map.get(person.id)).toBe("reviewer");
    expect(map.get(admin.id)).toBeNull();
    expect(map.has(staff.id)).toBe(false);
    expect((await loadStandings(getTestDb(), T, [])).size).toBe(0);
  });

  it("applySetStanding writes the row and one set_standing audit row with from and to", async () => {
    await setRow(T, person.id, "cataloguer");
    expect(await applySetStanding({ ...base(), shown: "cataloguer", to: "reviewer" })).toEqual({ ok: true });
    expect(await loadStanding(getTestDb(), T, person.id, false)).toEqual({ standing: "reviewer", source: "workspace" });
    const row = await lastAudit();
    expect(row).toMatchObject({ actor_user_id: admin.id, target_tenant_id: T, target_object_kind: "user", target_object_id: person.id });
    expect(JSON.parse(row.details)).toEqual({ from: "cataloguer", to: "reviewer" });
    const setBy = await env.DB.prepare("SELECT set_by, set_at FROM workspace_standings WHERE tenant_id = ? AND user_id = ?").bind(T, person.id).first();
    expect(setBy).toEqual({ set_by: admin.id, set_at: 1_000 });
  });

  it("applySetStanding gives a standing to a person who had none set", async () => {
    expect(await applySetStanding({ ...base(), shown: "unset", to: "volunteer" })).toEqual({ ok: true });
    expect(await loadStanding(getTestDb(), T, person.id, false)).toEqual({ standing: "volunteer", source: "workspace" });
    expect(JSON.parse((await lastAudit()).details)).toEqual({ from: "unset", to: "volunteer" });
  });

  it("a stale shown value lands nothing", async () => {
    await setRow(T, person.id, "cataloguer");
    const before = await auditCount();
    expect(await applySetStanding({ ...base(), shown: "volunteer", to: "reviewer" })).toEqual({ ok: false, error: "standing_changed" });
    expect(await auditCount()).toBe(before);
    expect(await loadStanding(getTestDb(), T, person.id, false)).toEqual({ standing: "cataloguer", source: "workspace" });
    // "unset" is stale once a row exists, even a row holding none.
    expect(await applySetStanding({ ...base(), shown: "unset", to: "reviewer" })).toEqual({ ok: false, error: "standing_changed" });
    expect(await applySetStanding({ ...base(), shown: "none", to: "reviewer" })).toEqual({ ok: false, error: "standing_changed" });
    expect(await auditCount()).toBe(before);
  });

  it("setting 'none' for a grant-holder stores a NULL row and the default no longer applies", async () => {
    const args = { ...base(), targetUserId: staff.id };
    expect(await applySetStanding({ ...args, shown: "cataloguer", to: null })).toEqual({ ok: false, error: "standing_changed" });
    expect(await applySetStanding({ ...args, shown: "federation_default", to: null })).toEqual({ ok: true });
    expect(await loadStanding(getTestDb(), T, staff.id, true)).toEqual({ standing: null, source: "workspace" });
    expect(JSON.parse((await lastAudit()).details)).toEqual({ from: "federation_default", to: null });
    expect(await applySetStanding({ ...args, shown: "none", to: "reviewer" })).toEqual({ ok: true });
    expect(await loadStanding(getTestDb(), T, staff.id, true)).toEqual({ standing: "reviewer", source: "workspace" });
  });

  it("Volunteer is refused with the volunteers switch off", async () => {
    await setRow(T, person.id, "cataloguer");
    const before = await auditCount();
    expect(
      await applySetStanding({ ...base(), tenant: { ...tenant, volunteersEnabled: false }, shown: "cataloguer", to: "volunteer" }),
    ).toEqual({ ok: false, error: "volunteers_off" });
    expect(await auditCount()).toBe(before);
  });

  it("any write is refused with the work system off", async () => {
    const before = await auditCount();
    expect(
      await applySetStanding({ ...base(), tenant: { ...tenant, workSystemEnabled: false }, shown: "unset", to: "reviewer" }),
    ).toEqual({ ok: false, error: "work_system_off" });
    expect(await auditCount()).toBe(before);
  });
  it("loadEffectiveStandings applies the federation's default to a grant-holder with no row", async () => {
    await getTestDb().insert(federationMemberships).values({
      id: crypto.randomUUID(), userId: staff.id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "staff", createdAt: 1,
    });
    const effective = await loadEffectiveStandings(getTestDb(), tenant, [person.id, staff.id, admin.id]);
    expect(effective.get(staff.id)).toBe("cataloguer");
    expect(effective.get(person.id)).toBeNull();
    await setRow(T, person.id, "reviewer");
    await setRow(T, staff.id, null);
    const after = await loadEffectiveStandings(getTestDb(), tenant, [person.id, staff.id]);
    expect(after.get(person.id)).toBe("reviewer");
    expect(after.get(staff.id)).toBeNull();
    expect((await loadEffectiveStandings(getTestDb(), tenant, [])).size).toBe(0);
  });
});

// @version v0.12.0
