/**
 * Tests — the stages of a volume together
 *
 * This suite pins `readVolumeStages`, the read the volume board uses:
 * the capture, media pipeline, preservation, cataloguing and export
 * reads for the same description ids, joined by id, each module's
 * `failing` flag carried through. A description with nothing in any module is `none` in each
 * and `unpublished` in export; an id of another workspace is left out;
 * the module reads run one after another, never two at once; and the
 * reads come from a list (`STAGE_READS`), so that a module's read can be
 * added or left out without changing the combined read.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_FEDERATION_ID as F,
  DEFAULT_TEST_TENANT_ID as T,
  SECOND_TEST_TENANT_ID as OTHER_T,
} from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { insertRow, seedReceivedVolumes, type ReceivedVolumes } from "../helpers/media-pipeline";
import { seedRepository, seedDescription, seedProject, seedVolume, holdVolume, seedEntry } from "../helpers/project-volumes";
import { recordingD1 } from "../helpers/recording-d1";
import { readVolumeStages, readStagesWith, STAGE_READS } from "../../app/lib/volume-stages.server";
import { readExportStages } from "../../app/lib/export/volume-stage.server";

const NOW = 1_800_000_000_000;

describe("readVolumeStages", () => {
  let world: ReceivedVolumes;
  let desc: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    world = await seedReceivedVolumes({ count: 1 });
    const [v] = world.volumes;
    desc = v.descriptionId;
    // Capture: a registered delivery whose QC is approved, now published.
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published' WHERE id = ?").bind(v.id).run();
    await insertRow("capture_deliveries", {
      tenant_id: T,
      id: crypto.randomUUID(),
      route: "file",
      scanner_id: null,
      reference_code: v.referenceCode,
      pipeline_volume_id: v.id,
      body_sha256: "a".repeat(64),
      state: "registered",
      problems: "[]",
      answer_status: 200,
      answer_body: "{}",
      records: "[]",
      openings: 4,
      rejected_records: 0,
      received_at: NOW - 10,
      superseded_by: null,
      superseded_at: null,
      seq: 1,
      write_id: null,
    });
    // Preservation: an object of one version with its canonical copy only.
    const objectId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, description_id, unit_kind, head_version, inventory_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'tomo', 1, ?, 1, 1)",
    ).bind(objectId, F, T, `co-test/${v.referenceCode}`, v.referenceCode, desc, "a".repeat(64)).run();
    await env.DB.prepare(
      "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) VALUES (?, ?, 1, '2026-11-01T00:00:00Z', 'v', 1, 1, ?, 1)",
    ).bind(T, objectId, "a".repeat(64)).run();
    await env.DB.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, head_version_seen, created_at, updated_at) VALUES (?, ?, ?, 'b2', 'loc', 'canonical', 1, 1, 1)",
    ).bind(crypto.randomUUID(), T, objectId).run();
    // Cataloguing: an approved segmentation with one of two items described.
    const u = (await createTestUser()).id;
    const p = await seedProject(u);
    const vol = await seedVolume({ projectId: p, referenceCode: v.referenceCode, descriptionId: desc, status: "approved" });
    await holdVolume(p, vol, 1);
    await seedEntry(vol, 0, "described");
    await seedEntry(vol, 1, "unassigned");
    await env.DB.prepare("UPDATE entries SET type = 'item'").run();
    // Export: published and exported.
    await env.DB.prepare("UPDATE descriptions SET is_published = 1, last_exported_at = ?, updated_at = ? WHERE id = ?").bind(NOW - 5, NOW - 6, desc).run();
  });

  it("reads all five stages of one description", async () => {
    expect((await readVolumeStages(drizzle(env.DB), T, [desc], NOW)).get(desc)).toEqual({
      capture: expect.objectContaining({ stage: "qc_passed", failing: false }),
      pipeline: expect.objectContaining({ stage: "published", failing: false }),
      preservation: expect.objectContaining({ stage: "registered", failing: false }),
      cataloguing: expect.objectContaining({ stage: "describing" }),
      export: expect.objectContaining({ stage: "exported", changedSinceExport: false }),
    });
  });

  it("a description with nothing in any module is none in each and unpublished in export", async () => {
    const bare = await seedDescription({ repositoryId: await seedRepository(), referenceCode: "CO-VA-NOTHING" });
    expect((await readVolumeStages(drizzle(env.DB), T, [bare], NOW)).get(bare)).toEqual({
      capture: { stage: "none", screenState: null, receivedAt: null, failing: false },
      pipeline: { stage: "none", pipelineVolumeId: null, restricted: false, openReviewCount: 0, failing: false },
      preservation: { stage: "none", overdue: false, failing: false, objectId: null },
      cataloguing: { stage: "none", volumeId: null, projectIds: [], entries: { total: 0, started: 0, described: 0, approved: 0, promoted: 0 } },
      export: { stage: "unpublished", exportedAt: null, changedSinceExport: false },
    });
  });

  it("an id of another workspace is left out", async () => {
    const other = await seedDescription({ tenantId: OTHER_T, repositoryId: await seedRepository(OTHER_T), referenceCode: "CO-VA-ELSEWHERE" });
    const m = await readVolumeStages(drizzle(env.DB), T, [desc, other], NOW);
    expect([...m.keys()]).toEqual([desc]);
  });

  it("takes its module reads from a list, so that one can be added or left out", async () => {
    expect(Object.keys(STAGE_READS)).toEqual(["capture", "pipeline", "preservation", "cataloguing", "export"]);
    const m = await readStagesWith({ export: readExportStages }, drizzle(env.DB), T, [desc], NOW);
    expect(m.get(desc)).toEqual({ export: expect.objectContaining({ stage: "exported" }) });
  });

  it("runs the reads one after another", async () => {
    const recorded = recordingD1();
    await readVolumeStages(drizzle(recorded.db), T, [desc], NOW);
    const s = recorded.statements;
    expect(s.length).toBeGreaterThan(5);
    // No statement starts before the one before it has ended.
    for (let i = 1; i < s.length; i++) expect(s[i].startedAt).toBeGreaterThan(s[i - 1].endedAt);
  });
});

// @version v0.11.0
