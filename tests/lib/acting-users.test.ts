/**
 * Tests — many people as acting users, read together
 *
 * This suite pins that `actingUsersOn`, `loadTaskActors` and
 * `volunteersAmong`, which read many people in a fixed number of
 * queries, say of each person what the reads of one person say
 * (`actingUserOn`, `loadTaskActor`, `classifyVolunteer`): people of the
 * workspace with each standing and flag, people of another workspace with
 * each grant or none, a platform admin, an operator, and a person who
 * does not exist; on the federation's lead workspace, on a member
 * workspace, and once the workspace or its federation is closed.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as F, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createGrantUser, createTestUser } from "../helpers/auth";
import { tenantRow } from "../helpers/capture-world";
import { countingD1 } from "../helpers/counting-d1";
import { seedMember, seedProject } from "../helpers/project-volumes";
import { actingUserOn, actingUsersOn } from "../../app/lib/acting-user.server";
import { loadTaskActor, loadTaskActors } from "../../app/lib/tasks/actor.server";
import { PLATFORM_TENANT_ID } from "../../app/lib/tenant";
import { classifyVolunteer, volunteersAmong } from "../../app/lib/volunteer.server";

const run = (query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).run();
let ids: string[];
let projectIds: string[];

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const plain = async (over: Parameters<typeof createTestUser>[0] = {}) => (await createTestUser(over)).id;
  const [reviewer, volunteer, invited, collab, platform] = [await plain(), await plain(), await plain(), await plain(), await plain({ tenantId: OTHER })];
  await run("UPDATE users SET is_collab_admin = 1, is_digitization_admin = 1 WHERE id = ?", collab);
  await run("UPDATE users SET is_platform_admin = 1 WHERE id = ?", platform);
  const standing = (userId: string, value: string | null) => run("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)", T, userId, value);
  const [steward, staff] = [(await createGrantUser("steward")).id, (await createGrantUser("staff")).id];
  await standing(reviewer, "reviewer");
  await standing(volunteer, "volunteer");
  await standing(invited, "volunteer");
  await standing(collab, null);
  await standing(steward, "reviewer");
  // A volunteer of the workspace who is also in its federation is more than a volunteer.
  await run("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES ('m-1', ?, ?, 'staff', 1)", invited, F);
  ids = [reviewer, volunteer, invited, collab, platform, steward, staff, await plain({ isAdmin: true }), await plain({ tenantId: OTHER }), await plain({ tenantId: OTHER, isAdmin: true }), await plain({ tenantId: PLATFORM_TENANT_ID }), "nobody"];
  projectIds = [await seedProject(reviewer), await seedProject(reviewer), await seedProject(reviewer, OTHER)];
  await seedMember(projectIds[0], reviewer, "lead");
  await seedMember(projectIds[1], volunteer, "lead");
  await seedMember(projectIds[1], staff, "member");
});

async function compare(tenantId: string) {
  const counted = countingD1(env.DB);
  const db = drizzle(counted.db);
  const tenant = await tenantRow(tenantId);
  const together = await actingUsersOn(db, ids, tenant);
  const users = [...together.values()];
  const actors = await loadTaskActors(db, tenant, users.map((a) => a.user), projectIds);
  const volunteers = await volunteersAmong(db, tenant, users);
  const reads = counted.statements();
  for (const id of ids) {
    const alone = await actingUserOn(drizzle(env.DB), id, tenantId);
    expect(together.get(id) ?? null).toEqual(alone);
    if (!alone) continue;
    expect(actors.get(id)).toEqual(await loadTaskActor(drizzle(env.DB), tenant, alone.user, { projectIds }));
    expect(volunteers.has(id)).toBe(await classifyVolunteer(drizzle(env.DB), tenant, alone.user, { hasGrant: alone.grant !== null }));
  }
  return { admitted: together.size, stewards: [...actors.values()].filter((a) => a.isSteward).length, volunteers: volunteers.size, reads };
}

it("says of each person what is said of them alone, in as many reads for twelve as for one", async () => {
  const all = await compare(T);
  expect(all).toMatchObject({ admitted: 8, stewards: 3, volunteers: 1 });
  const everyone = ids;
  ids = everyone.slice(1, 2);
  expect((await compare(T)).reads).toBe(all.reads);
});

it("says so on a workspace of another federation, and once the workspace or the federation is closed", async () => {
  expect((await compare(OTHER)).admitted).toBeGreaterThan(0);
  await run("UPDATE tenants SET status = 'suspended' WHERE id = ?", T);
  await compare(T);
  await run("UPDATE tenants SET status = 'active' WHERE id = ?", T);
  await run("UPDATE federations SET status = 'suspended' WHERE id = ?", F);
  expect(await compare(T)).toMatchObject({ stewards: 0 });
  await run("UPDATE tenants SET disabled_at = 1 WHERE id = ?", T);
  expect(await compare(T)).toMatchObject({ admitted: 0 });
});

// @version v0.12.0
