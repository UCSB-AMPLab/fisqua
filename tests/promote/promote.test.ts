/**
 * Tests — creating descriptions end to end
 *
 * This suite runs the engine end to end outside a task (`createVia`:
 * plan, batch, stored manifests written) against workerd's D1, and the
 * page's reads (`getPromotableEntries`). It pins that:
 *
 *   - an entry of another volume, or not an item, is reported and not
 *     created, while the rest are;
 *   - an entry that already has its description is skipped;
 *   - each workspace's manifests go to the bucket it is given, under the
 *     manifest address it is given, and each description's manifest
 *     address sits under that one;
 *   - the parent's version moves strictly past one ahead of the clock;
 *   - the page reads the entries ready and those created apart.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedProject } from "../helpers/project-volumes";
import { codesFor, createVia, seedPromotionVolume, type PromotionVolume } from "../helpers/promotion";
import { fakeS3 } from "../helpers/fake-s3";
import { s3ManifestWriter } from "../../app/lib/pipeline/canonical.server";
import { getPromotableEntries, type ChosenEntry } from "../../app/lib/promote/promote.server";

const db = () => drizzle(env.DB);
const nothing = { put: async () => null };

describe("creating descriptions end to end", () => {
  let userId: string;
  let projectId: string;
  let v: PromotionVolume;
  const create = async (chosen: readonly ChosenEntry[], over: Partial<Parameters<typeof createVia>[0]> = {}) => {
    const out = await createVia({ writer: nothing, tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: chosen, standard: "isadg", userId, ...over });
    return {
      promoted: out.plan.rows.map((r) => ({ entryId: r.entryId, descriptionId: r.descriptionId, referenceCode: r.referenceCode })),
      skipped: out.plan.skipped,
      errors: out.plan.errors,
      manifestsPending: out.failed,
    };
  };

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    userId = (await createTestUser()).id;
    projectId = await seedProject(userId);
    v = await seedPromotionVolume({ projectId, count: 3 });
  });

  it("reports an entry of another volume or of another type, and creates the rest", async () => {
    const other = await seedPromotionVolume({ projectId, count: 1 });
    await env.DB.prepare("UPDATE entries SET type = 'blank' WHERE id = ?").bind(v.entryIds[1]).run();
    const out = await create([...codesFor(v.entryIds), { entryId: other.entryIds[0], referenceCode: "co-test-x" }]);
    expect(out.errors).toEqual([
      { entryId: v.entryIds[1], problem: "not_item" },
      { entryId: other.entryIds[0], problem: "other_volume" },
    ]);
    expect(out.promoted.map((p) => p.entryId)).toEqual([v.entryIds[0], v.entryIds[2]]);
  });

  it("skips an entry that already has its description", async () => {
    const first = await create(codesFor(v.entryIds.slice(0, 1)));
    const again = await create(codesFor(v.entryIds.slice(0, 1), "co-test-again"));
    expect(again.promoted).toEqual([]);
    expect(again.skipped).toEqual([{ entryId: v.entryIds[0], referenceCode: "co-test-again001", descriptionId: first.promoted[0].descriptionId }]);
  });

  it("writes each workspace's manifest to its own bucket, under its own address", async () => {
    const s3 = fakeS3(["first-manifests"]);
    const out = await create(codesFor(v.entryIds.slice(0, 1)), {
      writer: s3ManifestWriter({ endpoint: "https://acct.r2.cloudflarestorage.com", bucket: "first-manifests", keyId: "first-key", secretKey: "s" }, s3.fetch, "first/"),
      destination: { endpoint: "https://acct.r2.cloudflarestorage.com", bucket: "first-manifests", keyPrefix: "first/", manifestBaseUrl: "https://manifests.first.example.test/first" },
    });
    expect(out.manifestsPending).toEqual([]);
    const puts = s3.requests.filter((r) => r.method === "PUT");
    expect(puts.map((r) => [r.bucket, r.key, r.keyId])).toEqual([["first-manifests", "first/iiif/co-test-d001/manifest.json", "first-key"]]);
    const manifest = JSON.parse(s3.text("first-manifests", "first/iiif/co-test-d001/manifest.json")!);
    expect(manifest.id).toBe("https://manifests.first.example.test/first/iiif/co-test-d001/manifest.json");
    const row = await env.DB.prepare("SELECT iiif_manifest_url AS u, manifest_pending AS p FROM descriptions WHERE id = ?").bind(out.promoted[0].descriptionId).first();
    expect(row).toEqual({ u: "https://manifests.first.example.test/first/iiif/co-test-d001/manifest.json", p: 0 });
  });

  it("moves the parent's version strictly past one ahead of the clock", async () => {
    const ahead = Date.now() + 10_000;
    await env.DB.prepare("UPDATE descriptions SET updated_at = ? WHERE id = ?").bind(ahead, v.parentId).run();
    await create(codesFor(v.entryIds.slice(0, 1)));
    const after = await env.DB.prepare("SELECT updated_at AS v, child_count AS c FROM descriptions WHERE id = ?").bind(v.parentId).first<{ v: number; c: number }>();
    expect(after!.v).toBeGreaterThan(ahead);
    expect(after!.c).toBe(1);
  });

  it("reads the entries ready and those created apart", async () => {
    await create(codesFor(v.entryIds.slice(0, 1)));
    const read = await getPromotableEntries(db(), DEFAULT_TEST_TENANT_ID, v.volumeId);
    expect(read.promotable.map((e) => e.id)).toEqual(v.entryIds.slice(1));
    expect(read.alreadyPromoted.map((e) => e.id)).toEqual([v.entryIds[0]]);
  });
});

// @version v0.12.0
