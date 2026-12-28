/**
 * Tests — the standing a platform admin is shown with
 *
 * A platform admin acts as a Reviewer in every workspace (the auth
 * middleware sets it, and the envelope reads it). This suite pins that
 * the lists and pickers that show people's standings read the same:
 * `loadEffectiveStandings` gives a platform admin Reviewer whatever row
 * the workspace stores for them, and so do a project's member list and
 * the backlog's pickers, which read it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext } from "../helpers/context";
import { seedMember, seedProject } from "../helpers/project-volumes";
import { loadEffectiveStandings } from "../../app/lib/standings";
import { projectPeople } from "../../app/lib/tasks/backlog.server";

describe("a platform admin's standing in lists", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDatabase);

  it("is Reviewer, whatever row the workspace stores", async () => {
    const pa = (await createTestUser()).id;
    const cat = (await createTestUser()).id;
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(pa).run();
    const projectId = await seedProject(cat);
    await seedMember(projectId, pa, "lead", "cataloguer");
    await seedMember(projectId, cat, "cataloguer");
    const tenant = makeTenantContext({ id: T, federationId: DEFAULT_TEST_FEDERATION_ID });
    const standings = await loadEffectiveStandings(drizzle(env.DB), tenant, [pa, cat]);
    expect(standings.get(pa)).toBe("reviewer");
    expect(standings.get(cat)).toBe("cataloguer");
    const people = await projectPeople(drizzle(env.DB), tenant, projectId);
    expect(people.reviewers.find((p) => p.id === pa)?.standing).toBe("reviewer");
  });
});

// @version v0.12.0
