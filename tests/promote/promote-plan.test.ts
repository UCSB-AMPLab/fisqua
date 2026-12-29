/**
 * Tests — description creation as a plan and a batch
 *
 * This suite pins the engine behind "Create descriptions"
 * (`app/lib/promote/promote.server.ts`) against workerd's D1:
 *
 *   - 200 entries become 200 descriptions, their `create` journal rows,
 *     their entries' `promoted` state and the parent's count in one
 *     batch of a handful of statements, none of which binds 100 values
 *     or more, and the plan's reads bind few values too;
 *   - an entry edited, or moved out of approved, after the plan read it
 *     stops the whole batch, and nothing is written;
 *   - codes used twice in the request, or already used in the
 *     workspace, are refused before anything is written;
 *   - positions follow the parent's last child as the batch finds it,
 *     so a description added meanwhile keeps its place;
 *   - manifests are written after the batch, and a failed write leaves
 *     the description marked pending until a later write succeeds;
 *   - the page's list of volumes counts their ready entries in one read;
 *   - an entry an open task covers is refused, by the plan and inside
 *     the batch;
 *   - the batch fails when the parent description is gone by the time it
 *     runs;
 *   - 200 entries with long fields are split so no JSON parameter reaches
 *     `MAX_PARAM_BYTES`, still in one batch;
 *   - each manifest is stored in `pending_manifests` by the batch and
 *     written from the stored body and key, so a later change of the
 *     manifest address, a resegmentation or the volume's deletion does
 *     not change or strand it;
 *   - an entry whose pages match none of the volume's is refused, and a
 *     stored manifest with no canvases is not written;
 *   - a stored manifest is written only to the destination (endpoint,
 *     bucket, prefix, address) it was built for, and stays pending
 *     otherwise; its row goes with its description; a description no
 *     longer pending (its manifest was written, perhaps more recently than
 *     the stored body) has its row dropped unwritten; one whose code changed
 *     has its manifest rebuilt and written under its current key, or its
 *     row kept with the reason when that cannot be done;
 *   - every write holds the key's lease: a description that takes a key
 *     while another write holds it stays pending (`busy`) and is written
 *     by the next retry; an expired lease is taken over, and the
 *     workspace's expired leases are cleared when a run starts; a write
 *     whose outcome is unknown keeps its row (`write_failed`) and its
 *     lease until the lease runs out, while a definite refusal gives the
 *     lease up at once; a lease that runs out before the write stops it
 *     (`busy`); a failure while recording gives the lease up; a write
 *     whose recording was refused stays pending with its reason;
 *     a rename during the write keeps the row (`code_changed`) for the
 *     next retry; overlapping retries journal one address change; a retry
 *     with no one to journal it never moves the address;
 *   - a run makes about three D1 calls per manifest, and past its call
 *     budget leaves the rest pending (`deferred`); it stays within the
 *     budget when every manifest costs the most (rebuilt, written, its
 *     recording refused);
 *   - only a 4xx refusal other than 408 and 429 gives the lease up at
 *     once; a 5xx, a status of 0 or none, or an abort keeps it;
 *   - a renewal whose answer arrives too late to finish the write inside
 *     the lease stops the write (`busy`);
 *   - under the lease, a description no longer pending drops the row, a
 *     replaced stored manifest (new revision) keeps the new row with its
 *     own reason, a changed
 *     code keeps the row (`code_changed`), and a changed destination keeps
 *     it, counted in `movedPending`; the same changes during the write
 *     refuse its recording;
 *   - only a row that is tried is stamped; a deferral sets only its
 *     reason, so rows never tried come first and then the longest waiting,
 *     and with a small budget (12 calls; 895 over 443 rows) repeated
 *     retries still reach the last row; a reason or stamp is written only
 *     to a row still as the run read it, so an overlapping retry's newer
 *     outcome stays;
 *   - a run whose budget cannot cover its opening and one manifest makes
 *     no D1 call (`notStarted`);
 *   - an attempt is recorded only on a row at the `attempt_seq` the run
 *     read, so an overlapping retry's outcome stands even when every
 *     timestamp is the same;
 *   - rows are read a bounded page at a time without their bodies, so no
 *     result grows with the backlog (bodies of 100 KB, 12 and 24 MB in
 *     all, under a 200 KB result limit), and the first page is the same
 *     size whatever the backlog;
 *   - every started run ends with one call that counts the rows still
 *     pending and those built for another destination, a short or empty
 *     last page included (104 rows, the last for another bucket; every
 *     write refused);
 *   - later pages follow a cursor over the reading order, so rows stamped
 *     at the run's own moment are all reached (a frozen clock), and rows
 *     the run handled that come back later in the order are passed over,
 *     a page of them only, with a row behind it, included;
 *   - every page reads only rows for the run's destination, so 200 rows
 *     for another bucket ahead of one for this one leave it written at a
 *     budget of 60, and one such row ahead of it leaves it written at
 *     budgets of 12, 13 and 14, the smallest that start a run;
 *   - with 16,000 rows the rest are put off by one statement with no list
 *     of rows, no bound value reaches 4 KB, and the run makes as many
 *     calls as with 500;
 *   - a write whose destination moved during it is reported as moved,
 *     the replacement kept;
 *   - a lease that runs out right after it was taken is given up, and a
 *     lease taken in a call whose answer failed is given up;
 *   - the S3 writer does not send a write whose signing ran too close to
 *     the lease's end (`busy`, the lease given up), and sends one in good
 *     time;
 *   - an entry changed under the same timestamp between the plan and the
 *     batch stops the batch;
 *   - a single entry whose bound JSON would reach the limit is refused;
 *   - the batch fails when the parent moved since the plan read it;
 *   - an entry whose mapped fields changed under the same timestamp is
 *     refused by its fingerprint.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { entries as entriesTable } from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedProject, seedRepository } from "../helpers/project-volumes";
import { codesFor, createVia, openPromotionTask, seedPromotionVolume, TEST_TARGET, type PromotionVolume } from "../helpers/promotion";
import { createTestDescription } from "../helpers/descriptions";
import { recordingD1 } from "../helpers/recording-d1";
import { SUFFIX_CHECK } from "../helpers/suffixed-address";
import { racingDb } from "../helpers/racing-d1";
import {
  composeDescriptionCreation,
  getVolumesWithPromotableEntries,
  isCodeTaken,
  pendingManifestCount,
  planDescriptionCreation,
  PromotionError,
  writePendingManifests,
  listPendingManifests,
  ENTRIES_CHANGED,
  PARENT_CHANGED,
  entryFingerprint,
  ENTRIES_IN_TASK,
  MAX_PARAM_BYTES,
  MANIFEST_LEASE_MS,
  MANIFEST_PUT_TIMEOUT_MS,
  MANIFEST_PUT_MARGIN_MS,
  type ChosenEntry,
} from "../../app/lib/promote/promote.server";
import { isBatchGuardError } from "../../app/lib/batch-guard.server";
import { s3ManifestWriter, type ManifestWriter } from "../../app/lib/pipeline/canonical.server";
import { AwsClient } from "aws4fetch";

const BASE = TEST_TARGET.manifestBaseUrl;
const DEST = TEST_TARGET;
const db = () => drizzle(env.DB);
const one = async <T>(q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<T>())!;
const n = async (q: string, ...binds: unknown[]) => (await one<{ n: number }>(q, ...binds)).n;

function writer(fail: (key: string) => boolean = () => false): ManifestWriter & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    async put(key) {
      // A definite refusal: storage answered, so nothing was written.
      if (fail(key)) throw Object.assign(new Error("PUT refused"), { status: 403 });
      keys.push(key);
      return null;
    },
  };
}

describe("description creation: plan and batch", () => {
  let userId: string;
  let projectId: string;
  let v: PromotionVolume;
  const plan = (chosen: readonly ChosenEntry[], over: Partial<Parameters<typeof planDescriptionCreation>[1]> = {}) =>
    planDescriptionCreation(db(), { tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: chosen, standard: "isadg", destination: DEST, userId, ...over });

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    userId = (await createTestUser()).id;
    projectId = await seedProject(userId);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes 200 descriptions, their journal rows, the entries and the parent's count in one batch of few statements", async () => {
    v = await seedPromotionVolume({ projectId, count: 200 });
    const p = await plan(codesFor(v.entryIds));
    expect(p.errors).toEqual([]);
    expect(p.rows).toHaveLength(200);
    const reviewer = (await createTestUser()).id;
    const statements = composeDescriptionCreation(db(), p, { userId, taskId: "task-1", reviewedBy: reviewer });
    // A handful of statements whatever the number of entries; four of them copy the entries' links, after a guard that every linked record is visible.
    expect(statements.length).toBeLessThanOrEqual(15);
    for (const s of statements) expect((s as unknown as { toSQL(): { params: unknown[] } }).toSQL().params.length).toBeLessThan(100);
    await db().batch(statements as any);

    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ? AND manifest_pending = 1", v.parentId)).toBe(200);
    expect(await n("SELECT count(*) AS n FROM entries WHERE volume_id = ? AND description_status = 'promoted' AND promoted_description_id IS NOT NULL", v.volumeId)).toBe(200);
    expect(await n("SELECT count(*) AS n FROM entries e JOIN descriptions d ON d.id = e.promoted_description_id WHERE e.volume_id = ? AND d.title = e.title", v.volumeId)).toBe(200);
    expect(await n("SELECT count(*) AS n FROM changelog WHERE kind = 'create' AND record_type = 'description' AND task_id = 'task-1' AND user_id = ? AND reviewed_by = ?", userId, reviewer)).toBe(200);
    expect((await one<{ c: number }>("SELECT child_count AS c FROM descriptions WHERE id = ?", v.parentId)).c).toBe(200);
    const positions = (await env.DB.prepare("SELECT position FROM descriptions WHERE parent_id = ? ORDER BY position").bind(v.parentId).all<{ position: number }>()).results.map((r) => r.position);
    expect(positions).toEqual(Array.from({ length: 200 }, (_, i) => i));
    // Each journal row's snapshot carries the position the row was given.
    const first = await one<{ diff: string; record_id: string }>("SELECT c.diff, c.record_id FROM changelog c JOIN descriptions d ON d.id = c.record_id WHERE d.position = 7");
    expect(JSON.parse(first.diff).position).toEqual({ old: null, new: 7 });
    expect(JSON.parse(first.diff).referenceCode).toEqual({ old: null, new: "co-test-d008" });
    expect(await one("SELECT created_by FROM descriptions WHERE id = ?", first.record_id)).toEqual({ created_by: userId });
  });

  it("reads 200 entries with no statement binding 100 values", async () => {
    v = await seedPromotionVolume({ projectId, count: 200 });
    const recorded = recordingD1();
    const p = await planDescriptionCreation(drizzle(recorded.db), {
      tenantId: DEFAULT_TEST_TENANT_ID,
      volumeId: v.volumeId,
      entries: codesFor(v.entryIds),
      standard: "isadg",
      destination: DEST,
      userId,
    });
    expect(p.rows).toHaveLength(200);
    expect(recorded.statements.length).toBeGreaterThan(0);
    for (const s of recorded.statements) expect(s.binds).toBeLessThan(100);
  });

  it("writes nothing when an entry is edited after the plan read it", async () => {
    v = await seedPromotionVolume({ projectId, count: 200 });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare("UPDATE entries SET title = 'Otra', updated_at = 99 WHERE id = ?").bind(v.entryIds[150]).run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((e) => e);
    expect(isBatchGuardError(err, ENTRIES_CHANGED)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
    expect(await n("SELECT count(*) AS n FROM changelog")).toBe(0);
    expect(await n("SELECT count(*) AS n FROM entries WHERE description_status = 'promoted'")).toBe(0);
    expect((await one<{ c: number }>("SELECT child_count AS c FROM descriptions WHERE id = ?", v.parentId)).c).toBe(0);
  });

  it("writes nothing when the volume's pages were changed after the plan read them", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare("UPDATE volumes SET pages_revision = pages_revision + 1 WHERE id = ?").bind(v.volumeId).run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((e) => e);
    expect(isBatchGuardError(err, ENTRIES_CHANGED)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("refuses an entry moved out of approved, whether the plan or the batch finds it", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare("UPDATE entries SET description_status = 'described' WHERE id = ?").bind(v.entryIds[1]).run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((e) => e);
    expect(isBatchGuardError(err, ENTRIES_CHANGED)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
    const again = await plan(codesFor(v.entryIds));
    expect(again.errors).toEqual([{ entryId: v.entryIds[1], problem: "not_approved" }]);
  });

  it("refuses an entry whose `updatedAt` is not the one the person saw", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const p = await plan(codesFor(v.entryIds).map((c, i) => ({ ...c, updatedAt: i === 0 ? 1 : 5 })));
    expect(p.errors).toEqual([{ entryId: v.entryIds[1], problem: "changed" }]);
    expect(p.rows.map((r) => r.entryId)).toEqual([v.entryIds[0]]);
  });

  it("refuses codes used twice in the request or already used in the workspace", async () => {
    v = await seedPromotionVolume({ projectId, count: 4 });
    await env.DB.prepare(
      "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, created_at, updated_at) VALUES ('taken', ?, ?, 'item', 'co-test-used', 'Otra', 1, 1)",
    )
      .bind(DEFAULT_TEST_TENANT_ID, v.repositoryId)
      .run();
    const p = await plan([
      { entryId: v.entryIds[0], referenceCode: "co-test-twice" },
      { entryId: v.entryIds[1], referenceCode: "co-test-twice" },
      { entryId: v.entryIds[2], referenceCode: "co-test-used" },
      { entryId: v.entryIds[3], referenceCode: "no spaces" },
    ]);
    expect(p.rows).toEqual([]);
    expect(p.errors).toEqual([
      { entryId: v.entryIds[0], problem: "duplicate_code", detail: "co-test-twice" },
      { entryId: v.entryIds[1], problem: "duplicate_code", detail: "co-test-twice" },
      { entryId: v.entryIds[3], problem: "invalid_code", detail: "no spaces" },
      { entryId: v.entryIds[2], problem: "code_taken", detail: "co-test-used" },
    ]);
    expect(composeDescriptionCreation(db(), p, { userId })).toEqual([]);
  });

  it("refuses the batch when a code is taken after the plan read it", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare(
      "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, created_at, updated_at) VALUES ('late', ?, ?, 'item', 'co-test-d002', 'Otra', 1, 1)",
    )
      .bind(DEFAULT_TEST_TENANT_ID, v.repositoryId)
      .run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((e) => e);
    expect(isCodeTaken(err)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM entries WHERE description_status = 'promoted'")).toBe(0);
  });

  it("refuses more than 200 entries", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const many = Array.from({ length: 201 }, (_, i) => ({ entryId: `e${i}`, referenceCode: `c${i}` }));
    await expect(plan(many)).rejects.toThrow(PromotionError);
  });

  it("places the new descriptions after a child added while the plan waited", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare(
      "INSERT INTO descriptions (id, tenant_id, repository_id, parent_id, position, description_level, reference_code, title, created_at, updated_at) VALUES ('meanwhile', ?, ?, ?, 0, 'item', 'co-test-other', 'Otra', 1, 1)",
    )
      .bind(DEFAULT_TEST_TENANT_ID, v.repositoryId, v.parentId)
      .run();
    await db().batch(composeDescriptionCreation(db(), p, { userId }) as any);
    const rows = (await env.DB.prepare("SELECT reference_code AS c, position FROM descriptions WHERE parent_id = ? ORDER BY position").bind(v.parentId).all()).results;
    expect(rows).toEqual([
      { c: "co-test-other", position: 0 },
      { c: "co-test-d001", position: 1 },
      { c: "co-test-d002", position: 2 },
      { c: "co-test-d003", position: 3 },
    ]);
  });

  it("writes manifests after the batch and keeps a failed one pending until it is written", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    const failing = writer((key) => key.includes("d002"));
    const made = await createVia({ writer: failing, tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const out = { promoted: made.plan.rows.map((r) => ({ descriptionId: r.descriptionId })), manifestsPending: made.failed };
    expect(out.promoted).toHaveLength(3);
    expect(failing.keys).toEqual(["iiif/co-test-d001/manifest.json", "iiif/co-test-d003/manifest.json"]);
    expect(out.manifestsPending).toEqual([out.promoted[1].descriptionId]);
    expect(await pendingManifestCount(db(), DEFAULT_TEST_TENANT_ID, { parentId: v.parentId })).toBe(1);
    // A journal row per description, with no task and no reviewer on the direct path.
    expect(await n("SELECT count(*) AS n FROM changelog WHERE kind = 'create' AND task_id IS NULL AND reviewed_by IS NULL AND user_id = ?", userId)).toBe(3);

    const retry = writer();
    const again = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: retry, destination: DEST });
    expect(again).toEqual({ written: [out.promoted[1].descriptionId], failed: [], dropped: [], pending: 0, movedPending: 0 });
    expect(retry.keys).toEqual(["iiif/co-test-d002/manifest.json"]);
    expect(await pendingManifestCount(db(), DEFAULT_TEST_TENANT_ID, { parentId: v.parentId })).toBe(0);
    const url = await one<{ u: string }>("SELECT iiif_manifest_url AS u FROM descriptions WHERE reference_code = 'co-test-d002'");
    expect(url.u).toBe(`${BASE}/iiif/co-test-d002/manifest.json`);
  });

  it("lists volumes with ready entries and their counts", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    const other = await seedPromotionVolume({ projectId, count: 2 });
    await env.DB.prepare("UPDATE entries SET description_status = 'described' WHERE id = ?").bind(other.entryIds[0]).run();
    await seedPromotionVolume({ projectId, count: 0 });
    const list = await getVolumesWithPromotableEntries(db(), DEFAULT_TEST_TENANT_ID);
    expect(list.map((x) => [x.id, x.promotableCount]).sort()).toEqual([[v.volumeId, 3], [other.volumeId, 1]].sort());
  });
  it("refuses an entry an open task covers, in the plan and inside the batch", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    const covering = await openPromotionTask(projectId, v.volumeId, [v.entryIds[0]], userId);
    const p = await plan(codesFor(v.entryIds));
    expect(p.errors).toEqual([{ entryId: v.entryIds[0], problem: "in_task" }]);
    // The covering task's own plan may use it.
    expect((await plan(codesFor(v.entryIds.slice(0, 1)), { taskId: covering })).errors).toEqual([]);
    // A task filed after the plan read the entries stops the batch.
    const later = await plan(codesFor(v.entryIds.slice(1)));
    await openPromotionTask(projectId, v.volumeId, [v.entryIds[2]], userId);
    const err = await db().batch(composeDescriptionCreation(db(), later, { userId }) as any).catch((e) => e);
    expect(isBatchGuardError(err, ENTRIES_IN_TASK)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("writes nothing when the parent description is gone by the time the batch runs", async () => {
    v = await seedPromotionVolume({ projectId, count: 2, anchored: false });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare("UPDATE volumes SET description_id = NULL WHERE id = ?").bind(v.volumeId).run();
    await env.DB.prepare("DELETE FROM descriptions WHERE id = ?").bind(v.parentId).run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((e) => e);
    expect(isBatchGuardError(err, PARENT_CHANGED)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM entries WHERE description_status = 'promoted'")).toBe(0);
    expect(await n("SELECT count(*) AS n FROM changelog")).toBe(0);
  });

  it("splits 200 entries with long fields so no JSON parameter reaches the limit, in one batch", async () => {
    v = await seedPromotionVolume({ projectId, count: 200 });
    await env.DB.prepare("UPDATE entries SET scope_content = ? WHERE volume_id = ?").bind("x".repeat(10_000), v.volumeId).run();
    const p = await plan(codesFor(v.entryIds));
    expect(p.rows).toHaveLength(200);
    const statements = composeDescriptionCreation(db(), p, { userId });
    const bytes = (x: unknown) => (typeof x === "string" ? new TextEncoder().encode(x).length : 0);
    let largest = 0;
    for (const st of statements) for (const param of (st as unknown as { toSQL(): { params: unknown[] } }).toSQL().params) largest = Math.max(largest, bytes(param));
    expect(largest).toBeGreaterThan(100_000);
    expect(largest).toBeLessThan(MAX_PARAM_BYTES);
    await db().batch(statements as any);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ? AND length(scope_content) = 10000", v.parentId)).toBe(200);
    expect(await n("SELECT count(*) AS n FROM changelog WHERE kind = 'create'")).toBe(200);
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(200);
    const positions = (await env.DB.prepare("SELECT position FROM descriptions WHERE parent_id = ? ORDER BY position").bind(v.parentId).all<{ position: number }>()).results.map((r) => r.position);
    expect(positions).toEqual(Array.from({ length: 200 }, (_, i) => i));
  });

  it("writes each manifest from its stored body and key, whatever changed since", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const out = { promoted: made.plan.rows.map((r) => ({ descriptionId: r.descriptionId })), manifestsPending: made.failed };
    expect(out.manifestsPending).toHaveLength(2);
    // The entries go (a resegmentation, the volume's deletion); the stored manifests stay.
    await env.DB.prepare("UPDATE entries SET promoted_description_id = NULL WHERE volume_id = ?").bind(v.volumeId).run();
    await env.DB.prepare("DELETE FROM entries WHERE volume_id = ?").bind(v.volumeId).run();
    expect(await pendingManifestCount(db(), DEFAULT_TEST_TENANT_ID, { parentId: v.parentId })).toBe(2);
    const bodies: string[] = [];
    const retry: ManifestWriter = { async put(_key, body) { bodies.push(body); return null; } };
    const again = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: retry, destination: DEST });
    expect(again.failed).toEqual([]);
    expect(again.written.sort()).toEqual(out.promoted.map((p) => p.descriptionId).sort());
    expect(bodies.map((b) => JSON.parse(b).id).sort()).toEqual([`${BASE}/iiif/co-test-d001/manifest.json`, `${BASE}/iiif/co-test-d002/manifest.json`]);
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(0);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE manifest_pending = 1")).toBe(0);
  });

  it("refuses an entry whose pages match none of the volume's, and never writes a manifest with no canvases", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    await env.DB.prepare("UPDATE entries SET start_page = 90, end_page = 91 WHERE id = ?").bind(v.entryIds[1]).run();
    const p = await plan(codesFor(v.entryIds));
    expect(p.errors).toEqual([{ entryId: v.entryIds[1], problem: "no_pages" }]);
    await db().batch(composeDescriptionCreation(db(), p, { userId }) as any);
    await env.DB.prepare("UPDATE pending_manifests SET body = json_set(body, '$.items', json('[]'))").run();
    const w = writer();
    expect(await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST })).toEqual({ written: [], failed: [p.rows[0].descriptionId], dropped: [], pending: 1, movedPending: 0 });
    expect(w.keys).toEqual([]);
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(1);
  });
  it("writes a stored manifest only to the destination it was built for", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const row = await one<Record<string, unknown>>("SELECT bucket, key_prefix, base_url, object_key FROM pending_manifests");
    expect(row).toEqual({ bucket: DEST.bucket, key_prefix: DEST.keyPrefix, base_url: DEST.manifestBaseUrl, object_key: "iiif/co-test-d001/manifest.json" });
    const w = writer();
    const moved = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: { ...DEST, bucket: "new-bucket" } });
    expect(moved).toEqual({ written: [], failed: [], dropped: [], pending: 1, movedPending: 1 });
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE description_id = ?", made.plan.rows[0].descriptionId)).toBe(1);
    expect(w.keys).toEqual([]);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE manifest_pending = 1")).toBe(1);
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(1);
  });

  it("drops a stored manifest whose description is gone or no longer pending; rebuilds one whose code changed under its current key", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const [a, b, c] = made.plan.rows.map((r) => r.descriptionId);
    await env.DB.prepare("UPDATE entries SET promoted_description_id = NULL WHERE promoted_description_id = ?").bind(a).run();
    await env.DB.prepare("DELETE FROM descriptions WHERE id = ?").bind(a).run();
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE description_id = ?", a)).toBe(0);
    await env.DB.prepare("UPDATE descriptions SET reference_code = 'co-test-renamed' WHERE id = ?").bind(b).run();
    await env.DB.prepare("UPDATE descriptions SET manifest_pending = 0 WHERE id = ?").bind(c).run();
    const bodies = new Map<string, string>();
    const w: ManifestWriter = { async put(key, body) { bodies.set(key, body); return null; } };
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
    expect(out.written).toEqual([b]);
    expect(out.dropped).toEqual([c]);
    expect([...bodies.keys()]).toEqual(["iiif/co-test-renamed/manifest.json"]);
    expect(JSON.parse(bodies.get("iiif/co-test-renamed/manifest.json")!).id).toBe(`${BASE}/iiif/co-test-renamed/manifest.json`);
    expect(await one("SELECT manifest_pending AS p, iiif_manifest_url AS u FROM descriptions WHERE id = ?", b)).toEqual({ p: 0, u: `${BASE}/iiif/co-test-renamed/manifest.json` });
    expect(await n("SELECT count(*) AS n FROM changelog WHERE record_id = ? AND kind = 'update' AND user_id = ?", b, userId)).toBe(1);
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(0);
  });

  it("keeps a renamed description's row, with its reason, when its manifest cannot be rebuilt", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const [b] = made.plan.rows.map((r) => r.descriptionId);
    await env.DB.prepare("UPDATE descriptions SET reference_code = 'co-test-renamed' WHERE id = ?").bind(b).run();
    await env.DB.prepare("DELETE FROM volume_pages WHERE volume_id = ?").bind(v.volumeId).run();
    await env.DB.prepare("UPDATE volumes SET manifest_url = '' WHERE id = ?").bind(v.volumeId).run();
    const w = writer();
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
    expect(out.failed).toEqual([b]);
    expect(w.keys).toEqual([]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", b)).toEqual({ e: "no_pages" });
    expect((await listPendingManifests(db(), DEFAULT_TEST_TENANT_ID)).map((p) => [p.descriptionId, p.lastError])).toEqual([[b, "no_pages"]]);
    expect(await one("SELECT manifest_pending AS p FROM descriptions WHERE id = ?", b)).toEqual({ p: 1 });
  });

  it("refuses a destination on another storage endpoint", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const w = writer();
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: { ...DEST, endpoint: "https://new.r2.cloudflarestorage.com" } });
    expect(out).toMatchObject({ written: [], pending: 1, movedPending: 1 });
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE description_id = ?", made.plan.rows[0].descriptionId)).toBe(1);
    expect(w.keys).toEqual([]);
  });

  it("leaves a description that takes a key while another write holds its lease pending, and writes it once the lease is free", async () => {
    // 1. A's descriptions, whose manifests were not written.
    v = await seedPromotionVolume({ projectId, count: 2 });
    const a = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const [, a2] = a.plan.rows.map((r) => r.descriptionId);
    // 2. A resegmentation takes A2's entry away.
    await env.DB.prepare("UPDATE entries SET promoted_description_id = NULL WHERE promoted_description_id = ?").bind(a2).run();
    const other = await seedPromotionVolume({ projectId, count: 1 });
    const stored = new Map<string, string>();
    const store: ManifestWriter = { async put(k, b) { stored.set(k, b); return null; } };
    let raced = false;
    const racing: ManifestWriter = {
      async put(key, body) {
        stored.set(key, body);
        // 3-5. While A's retry writes A2's key, A2 is deleted and B takes its code; B's own write waits for the lease.
        if (key === "iiif/co-test-d002/manifest.json" && !raced) {
          raced = true;
          await env.DB.prepare("DELETE FROM descriptions WHERE id = ?").bind(a2).run();
          await createVia({ writer: store, tenantId: DEFAULT_TEST_TENANT_ID, volumeId: other.volumeId, entries: [{ entryId: other.entryIds[0], referenceCode: "co-test-d002" }], standard: "isadg", userId });
        }
        return null;
      },
    };
    // 6. A's retry finishes; B's row is still there, pending, waiting for the lease.
    await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: racing, destination: DEST, userId });
    const bId = (await one<{ id: string }>("SELECT id FROM descriptions WHERE reference_code = 'co-test-d002'")).id;
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", bId)).toEqual({ e: "busy" });
    expect(await n("SELECT count(*) AS n FROM manifest_write_leases")).toBe(0);
    // The next retry writes B's manifest at the key.
    const again = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: store, destination: DEST, userId });
    expect(again.written).toEqual([bId]);
    expect(JSON.parse(stored.get("iiif/co-test-d002/manifest.json")!).items[0].items[0].items[0].body.id).toContain(other.volumeId);
    expect(await one("SELECT manifest_pending AS p FROM descriptions WHERE id = ?", bId)).toEqual({ p: 0 });
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(0);
  });

  it("waits for a live lease on the key and takes over an expired one", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    const key = "iiif/co-test-d001/manifest.json";
    await env.DB.prepare("INSERT INTO manifest_write_leases (tenant_id, object_key, token, expires_at) VALUES (?, ?, 'other', ?)").bind(DEFAULT_TEST_TENANT_ID, key, Date.now() + 60_000).run();
    const w = writer();
    const busy = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
    expect(busy.failed).toEqual([id]);
    expect(w.keys).toEqual([]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", id)).toEqual({ e: "busy" });
    await env.DB.prepare("UPDATE manifest_write_leases SET expires_at = 1").run();
    const done = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
    expect(done.written).toEqual([id]);
    expect(w.keys).toEqual([key]);
    expect(await n("SELECT count(*) AS n FROM manifest_write_leases")).toBe(0);
  });

  it("keeps the row and the lease after a write whose outcome is unknown, touching nothing else", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const [d1, d2] = made.plan.rows.map((r) => r.descriptionId);
    const stored = new Map<string, string>();
    const lost: ManifestWriter = {
      async put(key, body) {
        stored.set(key, body);
        if (key.includes("d001")) throw new Error("response lost");
        return null;
      },
    };
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: lost, destination: DEST, userId });
    expect(out.failed).toEqual([d1]);
    expect(out.written).toEqual([d2]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", d1)).toEqual({ e: "write_failed" });
    expect(await one("SELECT manifest_pending AS p FROM descriptions WHERE id = ?", d1)).toEqual({ p: 1 });
    // The write may still land: the key stays leased until the lease runs out.
    expect(await n("SELECT count(*) AS n FROM manifest_write_leases WHERE object_key = 'iiif/co-test-d001/manifest.json'")).toBe(1);
    expect((await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId })).failed).toEqual([d1]);
    await env.DB.prepare("UPDATE manifest_write_leases SET expires_at = 1").run();
    expect((await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId })).written).toEqual([d1]);
  });

  it("gives the lease up at once after a definite refusal from storage", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    expect(await n("SELECT count(*) AS n FROM manifest_write_leases")).toBe(0);
    expect(await one("SELECT last_error AS e FROM pending_manifests")).toEqual({ e: "write_failed" });
  });

  it("writes nothing when its lease runs out before the write, and leaves the row busy", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    // The lease runs out between taking it and the reads before the write.
    const late = drizzle(racingDb(async () => void (await env.DB.prepare("UPDATE manifest_write_leases SET expires_at = 1").run())));
    const w = writer();
    const out = await writePendingManifests(late, { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
    expect(w.keys).toEqual([]);
    expect(out.failed).toEqual([id]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", id)).toEqual({ e: "busy" });
  });

  it("gives the lease up when recording the write fails, and keeps the row", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    let batches = 0;
    const failing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            batches += 1;
            // The second batch records the write.
            if (batches === 2) throw new Error("D1 unavailable");
            return target.batch(stmts);
          };
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(writePendingManifests(drizzle(failing), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId })).rejects.toThrow("D1 unavailable");
    expect(await n("SELECT count(*) AS n FROM manifest_write_leases")).toBe(0);
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(1);
  });

  it("counts a write whose recording was refused as still pending, with its reason", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    const moving: ManifestWriter = {
      async put() {
        await env.DB.prepare("UPDATE descriptions SET iiif_manifest_url = 'https://elsewhere.example.test/m.json' WHERE id = ?").bind(id).run();
        return null;
      },
    };
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: moving, destination: DEST, userId });
    expect(out.failed).toEqual([id]);
    expect(out.dropped).toEqual([]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", id)).toEqual({ e: "busy" });
    expect(await n("SELECT count(*) AS n FROM manifest_write_leases")).toBe(0);
  });

  it("clears the workspace's expired leases when a run starts", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    await env.DB.prepare("INSERT INTO manifest_write_leases (tenant_id, object_key, token, expires_at) VALUES (?, 'iiif/old/manifest.json', 'gone', 1)").bind(DEFAULT_TEST_TENANT_ID).run();
    await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST });
    expect(await n("SELECT count(*) AS n FROM manifest_write_leases")).toBe(0);
  });

  it("makes about three D1 calls per manifest, and defers the rest past its call budget", async () => {
    v = await seedPromotionVolume({ projectId, count: 200 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    let recorded = recordingD1();
    const all = await writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId });
    expect(all.written).toHaveLength(200);
    expect(recorded.statements.length).toBeLessThanOrEqual(3 * 200 + 5);
    // With a budget of 40 calls, the run writes what fits and leaves the rest deferred.
    const v2 = await seedPromotionVolume({ projectId, count: 30, code: "co-test-two" });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v2.volumeId, entries: codesFor(v2.entryIds, "co-test-two-"), standard: "isadg", userId });
    // Never tried, so the rows the run does not reach are marked deferred.
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    recorded = recordingD1();
    const capped = await writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId, callBudget: 40 });
    expect(recorded.statements.length).toBeLessThanOrEqual(40);
    expect(capped.written.length).toBeGreaterThan(0);
    expect(capped.written.length + capped.pending!).toBe(30);
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE last_error = 'deferred'")).toBe(capped.pending);
  });

  it("keeps the row with code_changed when the description is renamed while its manifest is written", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    const renaming: ManifestWriter = {
      async put() {
        await env.DB.prepare("UPDATE descriptions SET reference_code = 'co-test-moved' WHERE id = ?").bind(id).run();
        return null;
      },
    };
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: renaming, destination: DEST, userId });
    expect(out.dropped).toEqual([]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", id)).toEqual({ e: "code_changed" });
    expect(await one("SELECT manifest_pending AS p FROM descriptions WHERE id = ?", id)).toEqual({ p: 1 });
    // The next retry rebuilds it for the code it holds now.
    const w = writer();
    expect((await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId })).written).toEqual([id]);
    expect(w.keys).toEqual(["iiif/co-test-moved/manifest.json"]);
  });

  it("writes a waiting manifest at a suffixed address of the description's own code where it is, and moves no address", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const { descriptionId: id, referenceCode: code } = made.plan.rows[0];
    await env.DB.prepare("UPDATE descriptions SET iiif_manifest_url = replace(iiif_manifest_url, ?1 || '/', ?1 || '--2/') WHERE id = ?2").bind(code, id).run();
    await env.DB.prepare("UPDATE pending_manifests SET object_key = replace(object_key, ?1 || '/', ?1 || '--2/') WHERE description_id = ?2").bind(code, id).run();
    const before = await one("SELECT iiif_manifest_url AS u FROM descriptions WHERE id = ?", id);
    const w = writer();
    expect((await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId })).written).toEqual([id]);
    expect(w.keys).toEqual([`iiif/${code}--2/manifest.json`]);
    expect(await one("SELECT iiif_manifest_url AS u FROM descriptions WHERE id = ?", id)).toEqual(before);
  });

  it("treats a waiting manifest at a suffixed address as one of another code when a description has that code", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const { descriptionId: id, referenceCode: code } = made.plan.rows[0];
    // The other has no manifest yet: the address made from its code is its own all the same.
    await createTestDescription({ referenceCode: `${code}--2`, repositoryId: v.repositoryId });
    await env.DB.prepare("UPDATE pending_manifests SET object_key = replace(object_key, ?1 || '/', ?1 || '--2/') WHERE description_id = ?2").bind(code, id).run();
    const byNobody = writer();
    expect((await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: byNobody, destination: DEST })).failed).toEqual([id]);
    expect(byNobody.keys).toEqual([]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", id)).toEqual({ e: "code_changed" });
    const w = writer();
    expect((await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId })).written).toEqual([id]);
    expect(w.keys).toEqual([`iiif/${code}/manifest.json`]);
  });

  it("reads who else names an address only when it has a suffix", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const { descriptionId: id, referenceCode: code } = made.plan.rows[0];
    const recorded = recordingD1();
    const run = () => writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(() => true), destination: DEST, userId });
    await run();
    expect(recorded.statements.filter((s) => SUFFIX_CHECK.test(s.sql))).toEqual([]);
    await env.DB.prepare("UPDATE pending_manifests SET object_key = replace(object_key, ?1 || '/', ?1 || '--2/') WHERE description_id = ?2").bind(code, id).run();
    await run();
    expect(recorded.statements.filter((s) => SUFFIX_CHECK.test(s.sql))).toHaveLength(3);
  });

  it("journals one address change when two retries overlap", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    await env.DB.prepare("UPDATE descriptions SET reference_code = 'co-test-renamed' WHERE id = ?").bind(id).run();
    let inner: Awaited<ReturnType<typeof writePendingManifests>> | null = null;
    const overlapping: ManifestWriter = {
      async put() {
        if (!inner) inner = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId });
        return null;
      },
    };
    const outer = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: overlapping, destination: DEST, userId });
    expect(inner!.failed).toEqual([id]);
    expect(outer.written).toEqual([id]);
    expect(await n("SELECT count(*) AS n FROM changelog WHERE record_id = ? AND kind = 'update'", id)).toBe(1);
  });

  it("never moves the manifest address without someone to journal it", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    const before = await one<{ u: string }>("SELECT iiif_manifest_url AS u FROM descriptions WHERE id = ?", id);
    await env.DB.prepare("UPDATE descriptions SET reference_code = 'co-test-renamed' WHERE id = ?").bind(id).run();
    const w = writer();
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST });
    expect(out.failed).toEqual([id]);
    expect(w.keys).toEqual([]);
    expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", id)).toEqual({ e: "code_changed" });
    expect(await one<{ u: string }>("SELECT iiif_manifest_url AS u FROM descriptions WHERE id = ?", id)).toEqual(before);
  });

  it("writes nothing when an entry's fields change under the same timestamp after the plan read it", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare("UPDATE entries SET title = 'Edited' WHERE id = ?").bind(v.entryIds[1]).run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((e) => e);
    expect(isBatchGuardError(err, ENTRIES_CHANGED)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("refuses a single entry whose bound JSON would reach the limit, naming it", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    await env.DB.prepare("UPDATE entries SET scope_content = ? WHERE id = ?").bind("x".repeat(1_600_000), v.entryIds[0]).run();
    await env.DB.prepare("UPDATE entries SET scope_content = ? WHERE id = ?").bind('"'.repeat(510_000), v.entryIds[1]).run();
    const p = await plan(codesFor(v.entryIds));
    expect(p.errors).toEqual([
      { entryId: v.entryIds[0], problem: "entry_too_large" },
      { entryId: v.entryIds[1], problem: "entry_too_large" },
    ]);
    expect(p.rows.map((r) => r.entryId)).toEqual([v.entryIds[2]]);
  });

  it("writes nothing when the parent moved since the plan read it", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const p = await plan(codesFor(v.entryIds));
    await env.DB.prepare("UPDATE descriptions SET depth = 1, path_cache = 'Protocolo 2' WHERE id = ?").bind(v.parentId).run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((e) => e);
    expect(isBatchGuardError(err, PARENT_CHANGED)).toBe(true);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("refuses an entry whose mapped fields changed under the same timestamp", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const row = (await db().select().from(entriesTable).where(eq(entriesTable.id, v.entryIds[0])).get())!;
    const fingerprint = await entryFingerprint(row, row.endPage as number);
    expect((await plan(codesFor(v.entryIds).map((c) => ({ ...c, updatedAt: 1, fingerprint })))).errors).toEqual([]);
    await env.DB.prepare("UPDATE entries SET title = 'Otro título' WHERE id = ?").bind(v.entryIds[0]).run();
    const p = await plan(codesFor(v.entryIds).map((c) => ({ ...c, updatedAt: 1, fingerprint })));
    expect(p.errors).toEqual([{ entryId: v.entryIds[0], problem: "changed" }]);
  });

  // A write storage refused with this status, as the S3 writer reports one.
  const refusing = (status: unknown): ManifestWriter => ({
    async put() {
      throw Object.assign(new Error("PUT failed"), { status });
    },
  });
  const leases = () => n("SELECT count(*) AS n FROM manifest_write_leases");

  it("gives the lease up at once only for a storage refusal in the 4xx range other than 408 and 429", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    for (const [status, kept] of [
      [403, 0],
      [404, 0],
      [408, 1],
      [429, 1],
      [500, 1],
      [503, 1],
      [504, 1],
      [0, 1],
      ["504", 1],
      [undefined, 1],
    ] as const) {
      await env.DB.prepare("DELETE FROM manifest_write_leases").run();
      const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: refusing(status), destination: DEST, userId });
      expect(out.failed).toHaveLength(1);
      expect([status, await leases()]).toEqual([status, kept]);
    }
    // An aborted write (the timeout) keeps it too.
    await env.DB.prepare("DELETE FROM manifest_write_leases").run();
    const aborted: ManifestWriter = {
      async put() {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    };
    await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: aborted, destination: DEST, userId });
    expect(await leases()).toBe(1);
  });

  it("leaves room in a fresh lease for the whole write and its margin", () => {
    expect(MANIFEST_LEASE_MS - MANIFEST_PUT_TIMEOUT_MS - MANIFEST_PUT_MARGIN_MS).toBeGreaterThanOrEqual(30_000);
  });

  for (const late of [40_000, 61_000]) {
    it(`writes nothing when the renewal's answer arrives ${late / 1000} s late, too late to finish inside the lease`, async () => {
      v = await seedPromotionVolume({ projectId, count: 1 });
      const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
      const id = made.plan.rows[0].descriptionId;
      const realNow = Date.now.bind(Date);
      let delivered = false;
      const slow = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              const res = await target.batch(stmts);
              // The renewal ran; its answer is delivered `late` ms afterwards.
              if (!delivered) {
                delivered = true;
                vi.spyOn(Date, "now").mockImplementation(() => realNow() + late);
              }
              return res;
            };
          }
          const value = (target as any)[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const w = writer();
      const out = await writePendingManifests(drizzle(slow), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
      expect(delivered).toBe(true);
      expect(w.keys).toEqual([]);
      expect(out.failed).toEqual([id]);
      expect(await one("SELECT last_error AS e FROM pending_manifests WHERE description_id = ?", id)).toEqual({ e: "busy" });
      expect(await leases()).toBe(0);
    });
  }

  describe("under the lease, before the write", () => {
    const run = async (hook: () => Promise<void>) => {
      v = await seedPromotionVolume({ projectId, count: 1 });
      const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
      const id = made.plan.rows[0].descriptionId;
      const w = writer();
      const out = await writePendingManifests(drizzle(racingDb(hook)), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
      return { id, w, out };
    };

    it("drops the row, unwritten, when the description stops being pending", async () => {
      const { id, w, out } = await run(async () => void (await env.DB.prepare("UPDATE descriptions SET manifest_pending = 0").run()));
      expect(w.keys).toEqual([]);
      expect(out.dropped).toEqual([id]);
      expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(0);
      expect(await leases()).toBe(0);
    });

    it("writes nothing, and keeps the new row, when the stored manifest is replaced", async () => {
      const { id, w, out } = await run(
        async () => void (await env.DB.prepare("UPDATE pending_manifests SET body = json_set(body, '$.label', json('{\"none\":[\"replaced\"]}')), revision = 'replaced'").run()),
      );
      expect(w.keys).toEqual([]);
      expect(out.failed).toEqual([id]);
      expect(await one("SELECT revision AS r, last_error AS e, json_extract(body, '$.label.none[0]') AS l FROM pending_manifests")).toEqual({ r: "replaced", e: "write_failed", l: "replaced" });
      expect(await leases()).toBe(0);
    });

    it("writes nothing when the code changes", async () => {
      const { id, w, out } = await run(async () => void (await env.DB.prepare("UPDATE descriptions SET reference_code = 'co-test-other' WHERE manifest_pending = 1").run()));
      expect(w.keys).toEqual([]);
      expect(out.failed).toEqual([id]);
      expect(await one("SELECT last_error AS e FROM pending_manifests")).toEqual({ e: "code_changed" });
    });

    it("keeps the row pending, counted among the rows built for another destination, when its destination changes", async () => {
      const { id, w, out } = await run(async () => void (await env.DB.prepare("UPDATE pending_manifests SET bucket = 'other-bucket'").run()));
      expect(w.keys).toEqual([]);
      expect(out).toMatchObject({ written: [], failed: [], dropped: [], pending: 1, movedPending: 1 });
      expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE description_id = ?", id)).toBe(1);
      expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(1);
      expect(await n("SELECT count(*) AS n FROM descriptions WHERE manifest_pending = 1")).toBe(1);
      expect(await leases()).toBe(0);
    });
  });

  describe("refused when recorded", () => {
    const during = async (change: string) => {
      v = await seedPromotionVolume({ projectId, count: 1 });
      const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
      const id = made.plan.rows[0].descriptionId;
      const w: ManifestWriter = {
        async put() {
          await env.DB.prepare(change).run();
          return null;
        },
      };
      return { id, out: await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId }) };
    };

    it("when the description stops being pending during the write: the row is dropped", async () => {
      const { id, out } = await during("UPDATE descriptions SET manifest_pending = 0 WHERE manifest_pending = 1");
      expect(out.written).toEqual([]);
      expect(out.dropped).toEqual([id]);
      expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(0);
    });

    it("when the stored manifest is replaced during the write: the new row stays", async () => {
      const { id, out } = await during("UPDATE pending_manifests SET revision = 'replaced'");
      expect(out.written).toEqual([]);
      expect(out.failed).toEqual([id]);
      // The replacement keeps its own reason: this run's outcome was for the row it read.
      expect(await one("SELECT revision AS r, last_error AS e FROM pending_manifests")).toEqual({ r: "replaced", e: "write_failed" });
      expect(await one("SELECT manifest_pending AS p FROM descriptions WHERE id = ?", id)).toEqual({ p: 1 });
    });
  });

  // A writer that refuses every key but those given, outright (403), as storage would.
  const refusingBut = (ok: (key: string) => boolean): ManifestWriter & { keys: string[] } => {
    const keys: string[] = [];
    return {
      keys,
      async put(key) {
        if (!ok(key)) throw Object.assign(new Error("PUT refused"), { status: 403 });
        keys.push(key);
        return null;
      },
    };
  };

  it("stamps only rows it tries and leaves a deferred row's stamp alone, so a small budget still reaches the last row", async () => {
    v = await seedPromotionVolume({ projectId, count: 3 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    const third = "iiif/co-test-d003/manifest.json";
    const w = refusingBut((k) => k === third);
    const runs = [];
    for (let i = 0; i < 3; i += 1) runs.push(await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId, callBudget: 12 }));
    // One row a run: the first, then the second, then the third, which is written; every other row is put off.
    expect(runs.map((r) => r.pending)).toEqual([3, 3, 2]);
    expect(runs[2].written).toHaveLength(1);
    expect(w.keys).toEqual([third]);
    // The deferral set only the reason of rows never tried; tried rows keep their last reason.
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE attempted_at IS NULL")).toBe(0);
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE last_error = 'write_failed'")).toBe(2);
  });

  it("reaches the last of 443 rows within three retries while the 442 before it keep being refused", async () => {
    for (const prefix of ["co-test-a", "co-test-b", "co-test-c"]) {
      const count = prefix === "co-test-c" ? 43 : 200;
      const vol = await seedPromotionVolume({ projectId, count, code: `${prefix}-vol` });
      await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: vol.volumeId, entries: codesFor(vol.entryIds, prefix), standard: "isadg", userId });
    }
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(443);
    const last = "iiif/co-test-c043/manifest.json";
    const w = refusingBut((k) => k === last);
    let reachedOn = 0;
    for (let retry = 1; retry <= 3 && reachedOn === 0; retry += 1) {
      const recorded = recordingD1();
      const out = await writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId, callBudget: 895 });
      expect(recorded.statements.length).toBeLessThanOrEqual(895);
      if (out.written.length > 0) reachedOn = retry;
    }
    expect(reachedOn).toBeGreaterThan(0);
    expect(w.keys).toEqual([last]);
  });

  it("makes no D1 call, and leaves every row as it was, when its budget cannot cover its opening and one manifest", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const before = (await env.DB.prepare("SELECT description_id, last_error, attempted_at FROM pending_manifests ORDER BY 1").all()).results;
    for (const budget of [0, 11]) {
      const recorded = recordingD1();
      const out = await writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId, callBudget: budget });
      expect(recorded.statements).toHaveLength(0);
      expect(out).toEqual({ written: [], failed: [], dropped: [], notStarted: true });
    }
    expect((await env.DB.prepare("SELECT description_id, last_error, attempted_at FROM pending_manifests ORDER BY 1").all()).results).toEqual(before);
  });

  it("never replaces what an overlapping retry recorded since it read a row", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const [, second] = made.plan.rows.map((r) => r.descriptionId);
    let seenByB: unknown = null;
    const lost = () => new Error("response lost");
    const a: ManifestWriter = {
      async put() {
        // B runs whole while A writes the first row: the first is busy for B, the second fails.
        const b: ManifestWriter = {
          async put() {
            throw lost();
          },
        };
        await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: b, destination: DEST, userId });
        seenByB = await one("SELECT last_error AS e, attempted_at AS t FROM pending_manifests WHERE description_id = ?", second);
        throw lost();
      },
    };
    // A has room for one row and defers the second.
    const outA = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: a, destination: DEST, userId, callBudget: 12 });
    expect(outA.pending).toBe(2);
    expect(outA.pending).toBe(await n("SELECT count(*) AS n FROM pending_manifests"));
    expect((seenByB as { e: string }).e).toBe("write_failed");
    expect(await one("SELECT last_error AS e, attempted_at AS t FROM pending_manifests WHERE description_id = ?", second)).toEqual(seenByB);
  });

  it("counts a write whose destination moved during it among the rows built for another destination, keeping the replacement", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    const moving: ManifestWriter = {
      async put() {
        await env.DB.prepare("UPDATE pending_manifests SET bucket = 'other-bucket', revision = 'replaced'").run();
        return null;
      },
    };
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: moving, destination: DEST, userId });
    expect(out).toMatchObject({ written: [], failed: [], dropped: [], pending: 1, movedPending: 1 });
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE description_id = ?", id)).toBe(1);
    expect(await one("SELECT bucket AS b, revision AS r FROM pending_manifests")).toEqual({ b: "other-bucket", r: "replaced" });
    expect(await leases()).toBe(0);
  });

  it("gives up its own lease when the lease runs out right after it was taken", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    const realNow = Date.now.bind(Date);
    const late = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            const stmt = target.prepare(q);
            if (!/^insert into "manifest_write_leases"/i.test(q)) return stmt;
            const thenLate = (st: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(st, {
                get(t, p) {
                  if (p === "bind") return (...vals: unknown[]) => thenLate(t.bind(...vals));
                  if (p === "all" || p === "raw" || p === "run" || p === "first") {
                    return async (...a: unknown[]) => {
                      const res = await (t as any)[p](...a);
                      // The lease is taken, and then its time runs out.
                      vi.spyOn(Date, "now").mockImplementation(() => realNow() + MANIFEST_LEASE_MS + 1_000);
                      return res;
                    };
                  }
                  const value = (t as any)[p];
                  return typeof value === "function" ? value.bind(t) : value;
                },
              });
            return thenLate(stmt);
          };
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const w = writer();
    const out = await writePendingManifests(drizzle(late), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId });
    expect(w.keys).toEqual([]);
    expect(out.failed).toEqual([id]);
    expect(await one("SELECT last_error AS e FROM pending_manifests")).toEqual({ e: "busy" });
    expect(await leases()).toBe(0);
  });

  it("does not send a write whose signing ran too close to the lease's end, and gives the lease up", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const id = made.plan.rows[0].descriptionId;
    const sent: string[] = [];
    const fetchImpl = (async (req: Request) => {
      sent.push(req.url);
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const s3 = s3ManifestWriter({ endpoint: DEST.endpoint, bucket: DEST.bucket, keyId: "k", secretKey: "s" }, fetchImpl, DEST.keyPrefix);
    const realNow = Date.now.bind(Date);
    const sign = AwsClient.prototype.sign;
    vi.spyOn(AwsClient.prototype, "sign").mockImplementation(async function (this: AwsClient, ...a: Parameters<AwsClient["sign"]>) {
      const signed = await sign.apply(this, a);
      // Signing took long enough that less than the write's time is left of the lease.
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + MANIFEST_LEASE_MS - MANIFEST_PUT_TIMEOUT_MS + 1_000);
      return signed;
    });
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: s3, destination: DEST, userId });
    expect(sent).toEqual([]);
    expect(out.failed).toEqual([id]);
    expect(await one("SELECT last_error AS e FROM pending_manifests")).toEqual({ e: "busy" });
    expect(await leases()).toBe(0);
  });

  it("sends a signed write in good time", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const sent: string[] = [];
    const fetchImpl = (async (req: Request) => {
      sent.push(req.url);
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const s3 = s3ManifestWriter({ endpoint: DEST.endpoint, bucket: DEST.bucket, keyId: "k", secretKey: "s" }, fetchImpl, DEST.keyPrefix);
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: s3, destination: DEST, userId });
    expect(out.written).toEqual([made.plan.rows[0].descriptionId]);
    expect(sent).toHaveLength(1);
  });
  it("gives up a lease taken in a call whose answer failed", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const lost = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            const stmt = target.prepare(q);
            if (!/^insert into "manifest_write_leases"/i.test(q)) return stmt;
            // The lease is taken; the answer never arrives.
            const answerLost = (s: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(s, {
                get(t, p) {
                  if (p === "bind") return (...vals: unknown[]) => answerLost(t.bind(...vals));
                  if (p === "all" || p === "raw" || p === "run" || p === "first") {
                    return async (...a: unknown[]) => {
                      await (t as any)[p](...a);
                      throw new Error("connection reset");
                    };
                  }
                  const value = (t as any)[p];
                  return typeof value === "function" ? value.bind(t) : value;
                },
              });
            return answerLost(stmt);
          };
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(writePendingManifests(drizzle(lost), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId })).rejects.toThrow();
    expect(await leases()).toBe(0);
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(1);
  });

  it("stays within its call budget when every manifest costs the most: rebuilt, written, and its recording refused", async () => {
    v = await seedPromotionVolume({ projectId, count: 200 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    await env.DB.prepare("UPDATE descriptions SET reference_code = reference_code || '-r' WHERE manifest_pending = 1").run();
    // Every write is refused when recorded: the address moves while it runs.
    let moves = 0;
    const moving: ManifestWriter = {
      async put(key) {
        moves += 1;
        await env.DB.prepare("UPDATE descriptions SET iiif_manifest_url = ? WHERE reference_code = ?").bind(`https://elsewhere.example.test/${moves}/${key}`, key.split("/")[1]).run();
        return null;
      },
    };
    for (const budget of [900, 300, 57]) {
      const recorded = recordingD1();
      const out = await writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: moving, destination: DEST, userId, callBudget: budget });
      expect(out.written).toEqual([]);
      expect(out.pending ?? out.failed.length).toBe(200);
      expect(recorded.statements.length).toBeLessThanOrEqual(budget);
    }
  });

  it("never replaces an overlapping retry's attempt, even when every timestamp is the same", async () => {
    v = await seedPromotionVolume({ projectId, count: 2 });
    const made = await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const [first, second] = made.plan.rows.map((r) => r.descriptionId);
    const frozen = Date.now();
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = ?").bind(frozen).run();
    vi.spyOn(Date, "now").mockImplementation(() => frozen);
    const lost = () => new Error("response lost");
    let afterB: unknown[] = [];
    const a: ManifestWriter = {
      async put() {
        const b: ManifestWriter = {
          async put() {
            throw lost();
          },
        };
        await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: b, destination: DEST, userId });
        afterB = (await env.DB.prepare("SELECT description_id AS d, last_error AS e, attempted_at AS t, attempt_seq AS s FROM pending_manifests ORDER BY object_key").all()).results;
        throw lost();
      },
    };
    await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: a, destination: DEST, userId, callBudget: 12 });
    expect(afterB.map((r: any) => [r.d, r.e])).toEqual([
      [first, "busy"],
      [second, "write_failed"],
    ]);
    // A finished after B: B's outcomes stand on both rows.
    expect((await env.DB.prepare("SELECT description_id AS d, last_error AS e, attempted_at AS t, attempt_seq AS s FROM pending_manifests ORDER BY object_key").all()).results).toEqual(afterB);
  });

  /** A D1 binding that refuses any single result larger than `maxBytes`, and records the largest result of each SQL text. */
  function cappedResults(maxBytes: number) {
    const largest = new Map<string, number>();
    const check = (sqlText: string, result: unknown) => {
      const bytes = JSON.stringify(result ?? null).length;
      largest.set(sqlText, Math.max(largest.get(sqlText) ?? 0, bytes));
      if (bytes > maxBytes) throw new Error(`result of ${bytes} bytes is over the limit`);
      return result;
    };
    const wrap = (sqlText: string, st: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(st, {
        get(t, p) {
          if (p === "bind") return (...vals: unknown[]) => wrap(sqlText, t.bind(...vals));
          if (p === "all" || p === "raw" || p === "run" || p === "first") return async (...a: unknown[]) => check(sqlText, await (t as any)[p](...a));
          const value = (t as any)[p];
          return typeof value === "function" ? value.bind(t) : value;
        },
      });
    const binding = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (q: string) => wrap(q, target.prepare(q));
        if (prop === "batch") return async (stmts: D1PreparedStatement[]) => (await target.batch(stmts)).map((r) => check("BATCH", r));
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { binding, largest };
  }

  it("reads no result larger than one manifest, however large the backlog's bodies, and still tries the rows it admits", async () => {
    const openingBytes: number[] = [];
    for (const count of [120, 240]) {
      await cleanDatabase();
      userId = (await createTestUser()).id;
      projectId = await seedProject(userId);
      for (let made = 0; made < count; made += 120) {
        const vol = await seedPromotionVolume({ projectId, count: 120, code: `co-test-big${made}-vol` });
        await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: vol.volumeId, entries: codesFor(vol.entryIds, `co-test-big${made}-`), standard: "isadg", userId });
      }
      // Each body grows to about 100 KB: 12 MB, then 24 MB, in all.
      await env.DB.prepare("UPDATE pending_manifests SET body = json_set(body, '$.pad', replace(hex(zeroblob(50000)), '0', 'x')), attempted_at = NULL, last_error = NULL").run();
      const capped = cappedResults(200_000);
      const w = writer();
      const out = await writePendingManifests(drizzle(capped.binding), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId, callBudget: 900 });
      expect(out.written.length).toBeGreaterThan(100);
      expect(Math.max(...capped.largest.values())).toBeLessThan(200_000);
      const opening = [...capped.largest.entries()].find(([q]) => /^select "description_id", "endpoint"/i.test(q));
      openingBytes.push(opening![1]);
    }
    // The first page reads as many rows either way: its size does not follow the backlog's.
    expect(openingBytes[0]).toBe(openingBytes[1]);
  });

  it("puts off the rest of 16,000 rows in one statement with no list of rows, making the calls it makes for 500", async () => {
    const callsFor: number[] = [];
    for (const count of [500, 16_000]) {
      await cleanDatabase();
      const repo = await seedRepository();
      await env.DB.prepare(
        `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?)
         INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, manifest_pending, created_at, updated_at)
         SELECT printf('bulk-%05d', i), ?, ?, 'item', printf('co-test-bulk-%05d', i), 'Bulk', 1, 1, 1 FROM k`,
      ).bind(count, DEFAULT_TEST_TENANT_ID, repo).run();
      await env.DB.prepare(
        `INSERT INTO pending_manifests (tenant_id, description_id, task_id, endpoint, bucket, key_prefix, base_url, object_key, body, created_at)
         SELECT tenant_id, id, NULL, ?, ?, ?, ?, 'iiif/' || reference_code || '/manifest.json', '{"items":[{"id":"c"}]}', 1 FROM descriptions WHERE id LIKE 'bulk-%'`,
      ).bind(DEST.endpoint, DEST.bucket, DEST.keyPrefix, DEST.manifestBaseUrl).run();
      const binds: Array<{ sql: string; largest: number; values: number }> = [];
      const wrap = (sqlText: string, st: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(st, {
          get(t, p) {
            if (p === "bind")
              return (...vals: unknown[]) => {
                binds.push({ sql: sqlText, largest: Math.max(0, ...vals.map((x) => String(x ?? "").length)), values: vals.length });
                return wrap(sqlText, t.bind(...vals));
              };
            const value = (t as any)[p];
            return typeof value === "function" ? value.bind(t) : value;
          },
        });
      const watched = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") return (q: string) => wrap(q, target.prepare(q));
          const value = (target as any)[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const recorded = recordingD1(watched);
      const out = await writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, callBudget: 835 });
      expect(recorded.statements.length).toBeLessThanOrEqual(835);
      expect(out.pending).toBe(count - out.written.length);
      callsFor.push(recorded.statements.length);
      expect(Math.max(...binds.map((b) => b.largest))).toBeLessThan(4_096);
      const deferral = binds.filter((b) => /^update "pending_manifests" set "last_error" = \? where/i.test(b.sql));
      expect(deferral).toHaveLength(1);
      expect(deferral[0].values).toBeLessThanOrEqual(8);
      expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE last_error = 'deferred'")).toBe(count - out.written.length);
    }
    expect(callsFor[1]).toBe(callsFor[0]);
  });

  it("ends every run with the count of rows still pending and of those built for another destination, a short last page included", async () => {
    v = await seedPromotionVolume({ projectId, count: 104 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    await env.DB.prepare("UPDATE pending_manifests SET bucket = 'other-bucket' WHERE object_key = 'iiif/co-test-d104/manifest.json'").run();
    const moved = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId, callBudget: 835 });
    expect(moved.written).toHaveLength(103);
    expect(moved).toMatchObject({ pending: 1, movedPending: 1 });
  });

  it("counts every row still pending when storage refuses every write", async () => {
    v = await seedPromotionVolume({ projectId, count: 104 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    const refused = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(() => true), destination: DEST, userId, callBudget: 835 });
    expect(refused.written).toEqual([]);
    expect(refused).toMatchObject({ pending: 104, movedPending: 0 });
  });

  it("writes the row it can write on the first retry when a row for another destination comes first, at the smallest budgets", async () => {
    for (const budget of [12, 13, 14]) {
      await cleanDatabase();
      userId = (await createTestUser()).id;
      projectId = await seedProject(userId);
      v = await seedPromotionVolume({ projectId, count: 2 });
      await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
      await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
      // The first key, read first, was built for another bucket.
      await env.DB.prepare("UPDATE pending_manifests SET bucket = 'other-bucket' WHERE object_key = 'iiif/co-test-d001/manifest.json'").run();
      const w = writer();
      const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId, callBudget: budget });
      expect({ budget, keys: w.keys, pending: out.pending, movedPending: out.movedPending }).toEqual({ budget, keys: ["iiif/co-test-d002/manifest.json"], pending: 1, movedPending: 1 });
    }
  });

  it("reads every page only for its own destination, so a long run of rows for another one never starves a row it can write", async () => {
    v = await seedPromotionVolume({ projectId, count: 200 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const last = await seedPromotionVolume({ projectId, count: 1 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: last.volumeId, entries: codesFor(last.entryIds, "co-test-z"), standard: "isadg", userId });
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    // The first 200 keys were built for another bucket; the last is for this one.
    await env.DB.prepare("UPDATE pending_manifests SET bucket = 'other-bucket' WHERE object_key <> 'iiif/co-test-z001/manifest.json'").run();
    const w = writer();
    // A budget of 60 reads pages of at most 7: 200 rows for another bucket would take every page there is.
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: w, destination: DEST, userId, callBudget: 60 });
    expect(w.keys).toEqual(["iiif/co-test-z001/manifest.json"]);
    expect(out).toMatchObject({ pending: 200, movedPending: 200 });
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE bucket = ?", DEST.bucket)).toBe(0);
  });

  it("pages on by cursor, so rows stamped at the same moment as the run are all reached", async () => {
    v = await seedPromotionVolume({ projectId, count: 104 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    const frozen = Date.now();
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = ?").bind(frozen).run();
    vi.spyOn(Date, "now").mockImplementation(() => frozen);
    const recorded = recordingD1();
    const out = await writePendingManifests(drizzle(recorded.db), { tenantId: DEFAULT_TEST_TENANT_ID, writer: writer(), destination: DEST, userId, callBudget: 835 });
    expect(out.written).toHaveLength(104);
    expect(out.pending).toBe(0);
    expect(recorded.statements.length).toBeLessThan(835 - 100);
  });

  it("passes over rows it has already handled when they come back later in the order, and still reaches the rest", async () => {
    v = await seedPromotionVolume({ projectId, count: 10 });
    await createVia({ writer: writer(() => true), tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: codesFor(v.entryIds), standard: "isadg", userId });
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    // Every write refused: each row tried is stamped now, after every row not yet tried, and comes back at the end.
    const w = writer(() => true);
    const tried: string[] = [];
    const counting: ManifestWriter = {
      async put(key, body, o) {
        tried.push(key);
        return w.put(key, body, o);
      },
    };
    // One more row, tried long ago but after the moment the others are stamped at: it comes after them in the order.
    const late = await env.DB.prepare("SELECT description_id AS id, object_key AS k FROM pending_manifests ORDER BY object_key DESC LIMIT 1").first<{ id: string; k: string }>();
    const frozen = Date.now();
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = ?, attempt_seq = 1 WHERE description_id = ?").bind(frozen + 1, late!.id).run();
    vi.spyOn(Date, "now").mockImplementation(() => frozen);
    // A budget of 82: the opening page holds the 9 rows never tried; the next is full of them again, stamped at the
    // frozen moment, ahead of the late row, which only a page after that reaches.
    const out = await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: counting, destination: DEST, userId, callBudget: 82 });
    expect(tried).toHaveLength(10);
    expect(new Set(tried).size).toBe(10);
    expect(tried[tried.length - 1]).toBe(late!.k);
    expect(out.pending).toBe(10);
  });

  it("stores each manifest with the task the plan is for", async () => {
    v = await seedPromotionVolume({ projectId, count: 1 });
    const task = await openPromotionTask(projectId, v.volumeId, v.entryIds, userId);
    const p = await plan(codesFor(v.entryIds), { taskId: task });
    await db().batch(composeDescriptionCreation(db(), p, { userId }) as any);
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE task_id = ?", task)).toBe(1);
  });
});

// @version v0.12.0
