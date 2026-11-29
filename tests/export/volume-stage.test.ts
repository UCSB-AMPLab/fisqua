/**
 * Tests — the export stage of a volume
 *
 * This suite pins `exportStageOf`, which reads a description's publish
 * flag and its last export into the export stage, and
 * `readExportStages`, the batch read keyed by description id. An
 * unpublished description is `unpublished`; a published one never
 * exported is `awaiting_export`; an exported one is `exported`, and
 * `changedSinceExport` says whether it was edited after that export.
 * Only the tenant's descriptions are read, and nothing is written.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER_T } from "../helpers/db";
import { seedRepository, seedDescription } from "../helpers/project-volumes";
import { recordingD1, isWrite } from "../helpers/recording-d1";
import { exportStageOf, readExportStages } from "../../app/lib/export/volume-stage.server";

describe("exportStageOf", () => {
  it("exportStageOf covers unpublished, awaiting export, exported and changed since export", () => {
    expect(exportStageOf({ isPublished: false, lastExportedAt: 50, updatedAt: 10 })).toEqual({ stage: "unpublished", exportedAt: 50, changedSinceExport: false });
    expect(exportStageOf({ isPublished: null, lastExportedAt: null, updatedAt: 10 })).toEqual({ stage: "unpublished", exportedAt: null, changedSinceExport: false });
    expect(exportStageOf({ isPublished: true, lastExportedAt: null, updatedAt: 10 })).toEqual({ stage: "awaiting_export", exportedAt: null, changedSinceExport: false });
    expect(exportStageOf({ isPublished: true, lastExportedAt: 50, updatedAt: 10 })).toEqual({ stage: "exported", exportedAt: 50, changedSinceExport: false });
    expect(exportStageOf({ isPublished: true, lastExportedAt: 50, updatedAt: 60 })).toEqual({ stage: "exported", exportedAt: 50, changedSinceExport: true });
  });
});

describe("readExportStages", () => {
  let repo: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    repo = await seedRepository();
  });

  it("readExportStages reads the tenant's descriptions only and writes nothing", async () => {
    const exported = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-EXP", isPublished: true, lastExportedAt: 50, updatedAt: 60 });
    const draft = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-DRAFT" });
    const other = await seedDescription({ tenantId: OTHER_T, repositoryId: await seedRepository(OTHER_T), referenceCode: "CO-VA-EXP", isPublished: true });
    const recorded = recordingD1();
    const m = await readExportStages(drizzle(recorded.db), T, [exported, draft, other], 0);
    expect(m.get(exported)).toEqual({ stage: "exported", exportedAt: 50, changedSinceExport: true });
    expect(m.get(draft)).toEqual({ stage: "unpublished", exportedAt: null, changedSinceExport: false });
    expect(m.has(other)).toBe(false);
    expect(recorded.statements.filter((s) => isWrite(s.sql))).toEqual([]);
  });
});

// @version v0.10.0
