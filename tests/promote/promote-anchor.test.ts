/**
 * Tests — promotion finds the parent through the volume's anchor
 *
 * This suite runs the engine end to end (`createVia`) against D1 and pins where a promoted
 * entry lands. An anchored volume's entries go under the description the
 * volume is anchored to, even when the volume's own reference code
 * differs from the description's (the manage page lets a lead edit it). An
 * unanchored volume's entries go under the description that has the
 * volume's reference code, as before.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedRepository, seedDescription, seedProject, seedVolume, holdVolume, seedPage } from "../helpers/project-volumes";
import { createVia } from "../helpers/promotion";

const db = drizzle(env.DB);
const writer = { put: async () => null };

async function approvedEntry(volumeId: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, type, title, resource_type, date_expression, description_status, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 'item', 'Test document', 'texto', '1650', 'approved', 1, 1)",
  ).bind(id, T, volumeId).run();
  return id;
}

const parentOf = async (descriptionId: string) =>
  (await env.DB.prepare("SELECT parent_id FROM descriptions WHERE id = ?").bind(descriptionId).first<{ parent_id: string }>())?.parent_id;

describe("promotion and the anchor", () => {
  let u: string, project: string, repo: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    u = (await createTestUser()).id;
    project = await seedProject(u);
    repo = await seedRepository();
  });

  const promote = async (volumeId: string, entryId: string, referenceCode: string) => {
    const out = await createVia({ writer, entries: [{ entryId, referenceCode }], volumeId, userId: u, tenantId: T, standard: "isadg" });
    return { errors: out.plan.errors, promoted: out.plan.rows.map((r) => ({ descriptionId: r.descriptionId })) };
  };

  it("entries are promoted under the anchored description when the volume's reference code is stale", async () => {
    const anchoredDesc = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-ANCHOR" });
    // The volume's code names no description; its anchor does.
    const v = await seedVolume({ projectId: project, referenceCode: "CO-VA-STALE", descriptionId: anchoredDesc });
    await holdVolume(project, v, 1);
    await seedPage(v, 1);
    const entry = await approvedEntry(v);
    const result = await promote(v, entry, "CO-VA-ANCHOR-d001");
    expect(result.errors).toEqual([]);
    expect(result.promoted).toHaveLength(1);
    expect(await parentOf(result.promoted[0].descriptionId)).toBe(anchoredDesc);
  });

  it("an unanchored volume's entries are promoted under the description with its code, as before", async () => {
    const byCode = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-CODE" });
    const v = await seedVolume({ projectId: project, referenceCode: "CO-VA-CODE", descriptionId: null });
    await holdVolume(project, v, 1);
    await seedPage(v, 1);
    const entry = await approvedEntry(v);
    const result = await promote(v, entry, "CO-VA-CODE-d001");
    expect(result.errors).toEqual([]);
    expect(await parentOf(result.promoted[0].descriptionId)).toBe(byCode);
  });
});

// @version v0.12.0
