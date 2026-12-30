/**
 * Tests — the person acting on a task, read from the database
 *
 * This suite pins `loadTaskActor` (`app/lib/tasks/actor.server.ts`)
 * against workerd's D1: the request's standing, with a person who has
 * none taken as a Volunteer; the projects led in the workspace and in
 * no other; the area admins from the person's flags; and a federation
 * steward, who leads every project of the federation's workspaces.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createGrantUser, createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember, seedProject } from "../helpers/project-volumes";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { db } from "../helpers/task-envelope";

describe("loadTaskActor", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDatabase);

  const tenant = () => makeTenantContext({ id: DEFAULT_TEST_TENANT_ID });

  it("carries the request's standing, and takes a person with none as a Volunteer", async () => {
    const rev = await createTestUser();
    const none = await createTestUser();
    expect((await loadTaskActor(db(), tenant(), makeUserContext({ id: rev.id, standing: "reviewer" }))).standing).toBe("reviewer");
    expect((await loadTaskActor(db(), tenant(), makeUserContext({ id: none.id, standing: null }))).standing).toBe("volunteer");
  });

  it("lists the projects the person leads in the workspace and no other", async () => {
    const lead = await createTestUser();
    const a = await seedProject(lead.id);
    const b = await seedProject(lead.id);
    const other = await seedProject(lead.id, SECOND_TEST_TENANT_ID);
    await seedMember(a, lead.id, "lead");
    await seedMember(b, lead.id, "member", "cataloguer");
    await seedMember(other, lead.id, "lead");

    const actor = await loadTaskActor(db(), tenant(), makeUserContext({ id: lead.id }));
    expect([...actor.leadOf]).toEqual([a]);
    expect(actor.isSteward).toBe(false);
    expect(actor.isWorkspaceAdmin).toBe(false);
    expect(actor.tenantId).toBe(DEFAULT_TEST_TENANT_ID);
  });

  it("reads the area admins from the person's flags", async () => {
    const u = await createTestUser();
    const actor = await loadTaskActor(db(), tenant(), makeUserContext({ id: u.id, isCollabAdmin: true, isDigitizationAdmin: true }));
    expect([...actor.areaAdmin].sort()).toEqual(["capture", "cataloguing"]);
    const admin = await loadTaskActor(db(), tenant(), makeUserContext({ id: u.id, isAdmin: true }));
    expect(admin.isWorkspaceAdmin).toBe(true);
    expect(admin.areaAdmin.size).toBe(0);
  });

  it("a federation steward leads every project of the federation's workspaces", async () => {
    const owner = await createTestUser();
    const a = await seedProject(owner.id);
    const b = await seedProject(owner.id);
    const steward = await createGrantUser("steward");

    const actor = await loadTaskActor(db(), tenant(), steward);
    expect(actor.isSteward).toBe(true);
    expect(actor.leadOf.has(a)).toBe(true);
    expect(actor.leadOf.has(b)).toBe(true);
  });
});

// @version v0.12.0
