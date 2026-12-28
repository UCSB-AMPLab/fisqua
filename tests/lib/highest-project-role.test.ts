/**
 * Tests — workflow-role precedence helper
 *
 * This suite pins `highestProjectRole` (app/lib/workflow.ts), the
 * single source of role precedence (lead > reviewer > cataloguer),
 * over the workflow roles a person holds (`heldWorkflowRoles`: a lead
 * row, and the person's standing for any membership). A person holds
 * one membership row per project (a unique index), so a Reviewer member
 * holds `reviewer` and `cataloguer` from their standing. The status
 * machine receives every held role: a Reviewer member has no direct
 * move (the volume's task moves it), and a held lead row keeps the
 * lead's override whatever else is held.
 *
 * @version v0.12.0
 */

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { DEFAULT_TEST_TENANT_ID, applyMigrations, cleanDatabase } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { highestProjectRole } from "../../app/lib/workflow";
import { heldWorkflowRoles } from "../../app/lib/people";

describe("highestProjectRole (pure)", () => {
  it("applies lead > reviewer > cataloguer regardless of input order", () => {
    expect(highestProjectRole(["cataloguer", "lead"])).toBe("lead");
    expect(highestProjectRole(["cataloguer", "reviewer"])).toBe("reviewer");
    expect(highestProjectRole(["reviewer", "cataloguer", "lead"])).toBe("lead");
  });

  it("returns the sole role, and null with none", () => {
    expect(highestProjectRole(["cataloguer"])).toBe("cataloguer");
    expect(highestProjectRole([])).toBeNull();
  });
});

describe("one membership row per project, and the held roles", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  it("refuses a second row for the same person and project", async () => {
    const db = drizzle(env.DB, { schema });
    const user = await createTestUser();
    const now = Date.now();
    const projectId = crypto.randomUUID();
    await db.insert(schema.projects).values({
      id: projectId, tenantId: DEFAULT_TEST_TENANT_ID, name: "One-Row Project", createdBy: user.id, createdAt: now, updatedAt: now,
    });
    await db.insert(schema.projectMembers).values({ id: crypto.randomUUID(), projectId, userId: user.id, role: "member", createdAt: now });
    await expect(
      db.insert(schema.projectMembers).values({ id: crypto.randomUUID(), projectId, userId: user.id, role: "lead", createdAt: now }),
    ).rejects.toThrow();
    expect(highestProjectRole(heldWorkflowRoles([{ role: "member" }], "reviewer"))).toBe("reviewer");
  });

  it("union semantics: a lead who also holds the Reviewer standing keeps the lead's override", async () => {
    const { transitionVolumeStatus } = await import(
      "../../app/lib/workflow.server"
    );
    const db = drizzle(env.DB, { schema });
    const user = await createTestUser();
    const now = Date.now();

    const projectId = crypto.randomUUID();
    await db.insert(schema.projects).values({
      id: projectId,
      tenantId: DEFAULT_TEST_TENANT_ID,
      name: "Union Semantics Project",
      description: null,
      conventions: null,
      settings: null,
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    });

    const volumeId = crypto.randomUUID();
    await db.insert(schema.volumes).values({
      id: volumeId,
      tenantId: DEFAULT_TEST_TENANT_ID,
      projectId,
      name: "Union Volume",
      referenceCode: `TEST-${volumeId.slice(0, 8)}`,
      manifestUrl: "https://example.test/manifest.json",
      pageCount: 10,
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });

    // A Reviewer member has no direct move: the volume's task moves it.
    // A lead row among the held roles keeps the lead's override, whatever
    // other roles come first.
    await expect(
      transitionVolumeStatus(db, volumeId, "segmented", user.id, heldWorkflowRoles([{ role: "member" }], "reviewer"), projectId),
    ).rejects.toThrow();

    await transitionVolumeStatus(db, volumeId, "segmented", user.id, ["reviewer", "cataloguer", "lead"], projectId);

    const [vol] = await db
      .select({ status: schema.volumes.status })
      .from(schema.volumes)
      .where(eq(schema.volumes.id, volumeId))
      .all();
    expect(vol.status).toBe("segmented");
  });
});

// @version v0.12.0
