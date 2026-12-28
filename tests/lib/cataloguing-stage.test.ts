/**
 * Tests — the cataloguing stage of a volume
 *
 * This suite pins `cataloguingStageOf`, the mapping from a volume's
 * status and its item entries to the cataloguing stage, and
 * `readCataloguingStages`, the batch read keyed by description id. Once
 * the segmentation is approved, an item given to someone (a description
 * task on it) or in progress, though none is described yet, puts the
 * volume at `describing`. The read: the
 * anchored volume, its holding projects in the order they took it, and
 * its item entry counts; `none` for a description with no volume; an id
 * of another workspace left out; 200 ids read in chunks of at most 90,
 * with nothing written. The table below pins the statuses this maps, so
 * that any change to them is deliberate.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { giveTask } from "../helpers/task-envelope";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER_T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedRepository, seedDescription, seedProject, seedVolume, holdVolume, seedEntry } from "../helpers/project-volumes";
import { recordingD1, isWrite } from "../helpers/recording-d1";
import { cataloguingStageOf, readCataloguingStages } from "../../app/lib/cataloguing-stage.server";
import { STAGE_READ_CHUNK } from "../../app/lib/volume-stage";
import type { VolumeStatus } from "../../app/lib/validation/enums";

const none = { total: 0, started: 0, described: 0, approved: 0, promoted: 0 };
const unassigned = { total: 3, started: 0, described: 0, approved: 0, promoted: 0 };
const startedOnly = { total: 3, started: 1, described: 0, approved: 0, promoted: 0 };
const some = { total: 3, started: 1, described: 1, approved: 0, promoted: 0 };
const allDescribed = { total: 3, started: 3, described: 3, approved: 1, promoted: 0 };
const allApproved = { total: 3, started: 3, described: 3, approved: 3, promoted: 1 };
const allPromoted = { total: 3, started: 3, described: 3, approved: 3, promoted: 3 };

describe("cataloguingStageOf", () => {
  it.each([
    ["unstarted", none, "unstarted"],
    ["in_progress", none, "segmenting"],
    ["segmented", none, "segmented"],
    ["approved", none, "segmentation_approved"],
    ["approved", unassigned, "segmentation_approved"],
    ["approved", startedOnly, "describing"],
    ["approved", some, "describing"],
    ["approved", allDescribed, "described"],
    ["approved", allApproved, "reviewed"],
    ["approved", allPromoted, "promoted"],
  ] as const)("cataloguingStageOf(%s, %o) is %s", (status, entries, stage) => {
    expect(cataloguingStageOf(status as VolumeStatus, entries)).toBe(stage);
  });
});

describe("readCataloguingStages", () => {
  let u: string, pA: string, pB: string, repo: string, desc: string, bare: string, otherWorkspaceDesc: string, v: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    u = (await createTestUser()).id;
    pA = await seedProject(u);
    pB = await seedProject(u);
    repo = await seedRepository();
    desc = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-CAT" });
    bare = await seedDescription({ repositoryId: repo, referenceCode: "CO-VA-BARE" });
    otherWorkspaceDesc = await seedDescription({ tenantId: OTHER_T, repositoryId: await seedRepository(OTHER_T), referenceCode: "CO-VA-CAT" });
    v = await seedVolume({ projectId: pA, referenceCode: "CO-VA-CAT", descriptionId: desc, status: "approved" });
    await holdVolume(pA, v, 10);
    await holdVolume(pB, v, 20);
    await seedEntry(v, 0, "described");
    await seedEntry(v, 1, "in_progress");
    await seedEntry(v, 2, "unassigned");
    // A blank page entry is not described, and does not count.
    const blank = await seedEntry(v, 3, "unassigned");
    await env.DB.prepare("UPDATE entries SET type = 'blank' WHERE id = ?").bind(blank).run();
    await env.DB.prepare("UPDATE entries SET type = 'item' WHERE id != ?").bind(blank).run();
  });

  it("readCataloguingStages reads an anchored volume, its holding projects and its entry counts", async () => {
    expect((await readCataloguingStages(drizzle(env.DB), T, [desc], 0)).get(desc)).toEqual({
      stage: "describing",
      volumeId: v,
      projectIds: [pA, pB],
      entries: { total: 3, started: 2, described: 1, approved: 0, promoted: 0 },
    });
  });

  it("counts an item not started but given to someone as started, and a withdrawn task as nothing", async () => {
    const given = (await env.DB.prepare("SELECT id FROM entries WHERE volume_id = ? AND position = 2").bind(v).first<{ id: string }>())!.id;
    const taskId = await giveTask("cataloguing.description", pA, { type: "entry", id: given }, { userId: u });
    expect((await readCataloguingStages(drizzle(env.DB), T, [desc], 0)).get(desc)!.entries.started).toBe(3);
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE id = ?").bind(taskId).run();
    expect((await readCataloguingStages(drizzle(env.DB), T, [desc], 0)).get(desc)!.entries.started).toBe(2);
  });

  it("a description with no volume is none; an id of another workspace is left out", async () => {
    const m = await readCataloguingStages(drizzle(env.DB), T, [bare, otherWorkspaceDesc], 0);
    expect(m.get(bare)).toMatchObject({ stage: "none", volumeId: null, projectIds: [] });
    expect(m.has(otherWorkspaceDesc)).toBe(false);
  });

  it("reads 200 ids in chunks of at most 90 and writes nothing", async () => {
    const ids = [desc, ...Array.from({ length: 199 }, () => crypto.randomUUID())];
    const recorded = recordingD1();
    const m = await readCataloguingStages(drizzle(recorded.db), T, ids, 0);
    expect(m.get(desc)?.stage).toBe("describing");
    expect(recorded.statements.filter((s) => isWrite(s.sql))).toEqual([]);
    expect(Math.max(...recorded.statements.map((s) => s.binds))).toBeLessThanOrEqual(STAGE_READ_CHUNK + 5);
    expect(recorded.statements.filter((s) => /from "descriptions"/i.test(s.sql))).toHaveLength(3);
  });
});

// @version v0.12.0
