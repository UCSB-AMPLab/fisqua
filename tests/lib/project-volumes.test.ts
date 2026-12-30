/**
 * Tests — the projects that hold a volume
 *
 * This suite pins `app/lib/project-volumes.server.ts`, the helpers over
 * `project_volumes`: the in-project condition other statements use, the
 * list of a volume's holding projects, the role check through any
 * holding project (a role in any project that holds a volume applies on
 * it), and the two composed writes, adding a
 * volume to a project and repointing `volumes.project_id` when its
 * project lets the volume go. A project of another workspace never
 * counts.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER_T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedProject, seedVolume, holdVolume, seedMember, homeOf } from "../helpers/project-volumes";
import { volumes } from "../../app/db/schema";
import {
  volumeInProjectSql,
  holdingProjects,
  requireVolumeRole,
  composeAddToProject,
  composeRepointHome,
} from "../../app/lib/project-volumes.server";

const db = drizzle(env.DB);

describe("project-volumes helpers", () => {
  let u: string, admin: string, pA: string, pB: string, pC: string, otherWorkspaceProject: string, v1: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    u = (await createTestUser()).id;
    admin = (await createTestUser({ isAdmin: true })).id;
    const otherUser = (await createTestUser({ tenantId: OTHER_T })).id;
    pA = await seedProject(u, T, "p-a");
    pB = await seedProject(u, T, "p-b");
    pC = await seedProject(u, T, "p-c");
    otherWorkspaceProject = await seedProject(otherUser, OTHER_T, "p-other");
    v1 = await seedVolume({ projectId: pA });
    await holdVolume(pA, v1, 10);
    await holdVolume(pB, v1, 20);
    await seedMember(pB, u, "reviewer");
  });

  const volumeIdsWhere = async (cond: ReturnType<typeof volumeInProjectSql>) =>
    (await db.select({ id: volumes.id }).from(volumes).where(cond).all()).map((r) => r.id);
  const joinRows = (projectId: string, volumeId: string) =>
    env.DB.prepare("SELECT * FROM project_volumes WHERE project_id = ? AND volume_id = ?").bind(projectId, volumeId).all().then((r) => r.results);

  it("volumeInProjectSql holds for a project that holds the volume and not for another", async () => {
    expect(await volumeIdsWhere(volumeInProjectSql(pA))).toEqual([v1]);
    expect(await volumeIdsWhere(volumeInProjectSql(pC))).toEqual([]);
  });

  it("holdingProjects lists the volume's projects in the order they took it", async () => {
    expect((await holdingProjects(db, T, v1)).map((p) => p.projectId)).toEqual([pA, pB]);
  });

  it("holdingProjects leaves out a project of another workspace", async () => {
    expect(await holdingProjects(db, OTHER_T, v1)).toEqual([]);
  });

  it("requireVolumeRole picks the first holding project where the user has a required role", async () => {
    expect((await requireVolumeRole(db, { id: T, workSystemEnabled: true }, u, v1, ["member"])).projectId).toBe(pB);
  });

  it("requireVolumeRole returns the user's memberships across every holding project", async () => {
    await seedMember(pA, u, "cataloguer");
    const { memberships } = await requireVolumeRole(db, { id: T, workSystemEnabled: true }, u, v1, ["member"]);
    expect(memberships.map((m) => m.projectId).sort()).toEqual([pA, pB].sort());
    expect(memberships.map((m) => m.role)).toEqual(["member", "member"]);
  });

  it("requireVolumeRole counts no membership while the work system is off", async () => {
    await expect(requireVolumeRole(db, { id: T, workSystemEnabled: false }, u, v1, ["member"])).rejects.toMatchObject({ status: 403 });
  });

  it("requireVolumeRole refuses a user with no required role in any holding project", async () => {
    await expect(requireVolumeRole(db, { id: T, workSystemEnabled: true }, u, v1, ["lead"])).rejects.toMatchObject({ status: 403 });
  });

  it("requireVolumeRole is 404 for a volume of another workspace", async () => {
    await expect(requireVolumeRole(db, { id: OTHER_T, workSystemEnabled: true }, u, v1, ["lead"], true)).rejects.toMatchObject({ status: 404 });
  });

  it("requireVolumeRole is 404 for a volume no project holds", async () => {
    const loose = await seedVolume({ projectId: pC });
    // 0139's trigger holds it in pC; let pC go so that no project holds it.
    await env.DB.prepare("DELETE FROM project_volumes WHERE volume_id = ?").bind(loose).run();
    await expect(requireVolumeRole(db, { id: T, workSystemEnabled: true }, admin, loose, ["lead"], true)).rejects.toMatchObject({ status: 404 });
  });

  it("requireVolumeRole gives an admin the first holding project", async () => {
    expect((await requireVolumeRole(db, { id: T, workSystemEnabled: true }, admin, v1, ["lead"], true)).projectId).toBe(pA);
  });

  it("composeAddToProject adds one row and is a no-op the second time", async () => {
    const row = { tenantId: T, projectId: pC, volumeId: v1, addedBy: u, now: 30 };
    await db.batch([composeAddToProject(db, row), composeAddToProject(db, row)]);
    expect(await joinRows(pC, v1)).toEqual([expect.objectContaining({ tenant_id: T, added_by: u, added_at: 30 })]);
  });

  it("composeAddToProject writes nothing for a project of another workspace", async () => {
    await db.batch([composeAddToProject(db, { tenantId: T, projectId: otherWorkspaceProject, volumeId: v1, addedBy: u, now: 30 })]);
    expect(await joinRows(otherWorkspaceProject, v1)).toEqual([]);
    await db.batch([composeAddToProject(db, { tenantId: OTHER_T, projectId: otherWorkspaceProject, volumeId: v1, addedBy: null, now: 30 })]);
    expect(await joinRows(otherWorkspaceProject, v1)).toEqual([]);
  });

  it("composeRepointHome moves project_id to the earliest other holder only when it named the leaving project", async () => {
    await db.batch([composeRepointHome(db, T, v1, pA)]);
    expect(await homeOf(v1)).toBe(pB);
    await db.batch([composeRepointHome(db, T, v1, pC)]);
    expect(await homeOf(v1)).toBe(pB);
  });

  it("composeRepointHome leaves project_id when no other project holds the volume", async () => {
    const solo = await seedVolume({ projectId: pC });
    await holdVolume(pC, solo, 5);
    await db.batch([composeRepointHome(db, T, solo, pC)]);
    expect(await homeOf(solo)).toBe(pC);
  });
});

// @version v0.12.0
