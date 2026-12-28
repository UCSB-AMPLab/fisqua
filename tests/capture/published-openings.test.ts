/**
 * Tests — a reopened volume keeps its published openings
 *
 * This suite publishes a volume of three openings (11 a single, 12 a
 * spread, 14 a single), reopens it by sending a retake request, and pins:
 *
 *   - a handover that lacks a published opening, has it excluded, or
 *     lacks one side of it, is refused with 422 and the rule
 *     `published-opening-missing`, and one that has two published
 *     openings in the other order with `published-order-changed`, each
 *     naming the records; the volume stays reopened and takes the
 *     corrected handover;
 *   - an opening the unit still owes a retake of (rejected there, or an
 *     open placeholder) is not missing, and one added is accepted;
 *   - a second side of an opening published with one image is an
 *     addition, not a missing or reordered opening;
 *   - capture QC refuses to exclude a published opening, or to mark a
 *     published side missing (`published_opening`, `checkDecisionBody`,
 *     which the drafts route runs too), and allows both for what was never
 *     published; the viewer's openings name their published sides.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { captureWorld, currentDelivery, deliver, HOST, image, manifest, publish, rows, volume, writeSet, type CaptureWorld } from "../helpers/capture-world";
import { recordDecisionsAction } from "../../app/lib/capture/qc.server";
import { reopenStatements } from "../../app/lib/capture/reopen.server";
import { loadCaptureQcVolume } from "../../app/lib/capture/viewer.server";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:test";

const REF = "co-test-001";
type Json = Record<string, any>;
let world: CaptureWorld;
let pv: string;

const base = () => volume(REF, { noRejected: true });
/** The handover with its records changed; every record keeps its images. */
const changed = (change: (records: Json[]) => Json[]) => {
  const v = base();
  v.records = change(v.records).map((r: Json, i: number) => ({ ...r, sequence: i + 1 }));
  return manifest([v], "1.9");
};
const approveAll = (ids = [11, 12, 14]) => writeSet(world, pv, ids.map((id) => ({ captuaRecordId: id, decision: "approved" as const })));

async function setUp(first = manifest([base()], "1.9")): Promise<void> {
  world = await captureWorld([REF]);
  pv = (await deliver(world, first)).volumeId;
  await approveAll();
  await publish(world, pv);
  await drizzle(env.DB).batch(reopenStatements(drizzle(env.DB), { tenantId: T, volumeId: pv, now: world.clock.now }) as any);
  world.clock.now += 1000;
}
const refusal = async (m: Json): Promise<Json> => {
  const err = await deliver(world, m).then(() => null, (e: Error) => e);
  const [, status, body] = /refused: (\d+) (.*)$/s.exec(err?.message ?? "")!;
  return { status: Number(status), problems: JSON.parse(body).problems };
};
const decide = async (record: Json): Promise<{ status: number; json: Json }> => {
  const res = await recordDecisionsAction(
    world.deps as any,
    new Request(`${HOST}/x`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manifestId: await currentDelivery(pv), records: [record] }),
    }),
    pv, world.tenant, world.admin,
  );
  return { status: res.status, json: (await res.json()) as Json };
};

beforeAll(async () => {
  await applyMigrations();
});
beforeEach(() => setUp());

describe("the next handover", () => {
  it.each<[string, (r: Json[]) => Json[]]>([
    ["is not in it", (r) => r.filter((x) => x.captuaRecordId !== 12)],
    ["is excluded in it", (r) => r.map((x) => (x.captuaRecordId === 12 ? { ...x, status: "excluded" } : x))],
    ["lost its left page", (r) => r.map((x) => (x.captuaRecordId === 12 ? { ...x, status: "missing", missingSide: "left", closedReason: "leaf_missing_from_volume", images: [x.images[1]] } : x))],
  ])("is refused when a published opening %s, and the corrected one is taken", async (_, change) => {
    const first = await currentDelivery(pv);
    expect(await refusal(changed(change))).toMatchObject({ status: 422, problems: [{ rule: "published-opening-missing", captuaRecordIds: [12], stem: REF, referenceCode: REF }] });
    expect(await currentDelivery(pv)).toBe(first);
    expect((await rows("SELECT state, reopened_at FROM pipeline_volumes"))[0]).toMatchObject({ state: "received", reopened_at: expect.any(Number) });
    expect((await deliver(world, changed((r) => r))).state).toBe("registered");
  });

  it("is refused when published openings are in another order", async () => {
    const out = await refusal(changed(([a, b, c]) => [b, a, c]));
    expect(out).toMatchObject({ status: 422, problems: [{ rule: "published-order-changed", captuaRecordIds: [11] }] });
  });

  it("is told of the published openings it lacks beside what else is wrong with it", async () => {
    const out = await refusal(changed((r) => r.map((x) => ({ ...x, status: "excluded" }))));
    expect(out).toMatchObject({ status: 422, problems: [{ rule: "no-pages" }, { rule: "published-opening-missing", captuaRecordIds: [11, 12, 14] }] });
  });

  it("may owe a published opening's retake, and may add an opening", async () => {
    const owed = changed((r) => r.map((x) => (x.captuaRecordId === 12 ? { ...x, status: "rejected", rejectionNote: "blurred" } : x)));
    expect((await deliver(world, owed)).state).toBe("registered");
    const added = { captuaRecordId: 20, status: "in_review", rejectionNote: null, images: [image(REF, 9, 0, "single")] };
    expect((await deliver(world, changed(([a, ...rest]) => [a, added, ...rest]))).state).toBe("registered");
  });

  it("is not checked on a volume never published", async () => {
    world = await captureWorld([REF]);
    await deliver(world, manifest([base()], "1.9"));
    expect((await deliver(world, changed((r) => r.slice(1)))).state).toBe("registered");
  });
});

describe("an opening published with one side", () => {
  /** Opening 12 with its left page never captured. */
  const half = (r: Json[]) =>
    r.map((x) => (x.captuaRecordId === 12 ? { ...x, status: "missing", missingSide: "left", closedReason: "leaf_missing_from_volume", images: [x.images[1]] } : x));

  it("may come back complete, and its new side alone can be marked missing", async () => {
    await setUp(changed(half));
    expect((await rows("SELECT role FROM pipeline_published_pages ORDER BY seq")).map((r) => r.role)).toEqual(["single", "right", "single"]);
    expect((await deliver(world, changed((r) => r))).state).toBe("registered");
    expect(await decide({ captuaRecordId: 12, decision: "missing_page", side: "right" })).toMatchObject({ status: 422, json: { error: "published_opening" } });
    expect((await decide({ captuaRecordId: 12, decision: "missing_page", side: "left" })).status).toBe(200);
  });
});

describe("capture QC on a reopened volume", () => {
  it("gives the viewer the published sides of each opening", async () => {
    const data = await loadCaptureQcVolume(world.deps.db, world.tenant, world.admin, pv, world.clock.now);
    expect(data.openings.map((o) => [o.captuaRecordId, o.published])).toEqual([[11, ["single"]], [12, ["left", "right"]], [14, ["single"]]]);
  });

  it("refuses to exclude a published opening or mark a side of it missing, and takes a rejection", async () => {
    expect(await decide({ captuaRecordId: 11, decision: "excluded" })).toMatchObject({ status: 422, json: { error: "published_opening", captua_record_ids: [11] } });
    expect(await decide({ captuaRecordId: 12, decision: "missing_page", side: "left" })).toMatchObject({ status: 422, json: { error: "published_opening", captua_record_ids: [12] } });
    expect((await decide({ captuaRecordId: 12, decision: "rejected", reason: "blur", side: "left" })).status).toBe(200);
  });

  it("allows both on an opening added since, and before a volume is published", async () => {
    const added = { captuaRecordId: 20, status: "in_review", rejectionNote: null, images: [image(REF, 9, 0, "left"), image(REF, 9, 1, "right")] };
    await deliver(world, changed(([a, ...rest]) => [a, added, ...rest]));
    expect((await decide({ captuaRecordId: 20, decision: "missing_page", side: "left" })).status).toBe(200);
    expect((await decide({ captuaRecordId: 20, decision: "excluded" })).status).toBe(200);
    world = await captureWorld([REF]);
    pv = (await deliver(world, manifest([base()], "1.9"))).volumeId;
    expect((await decide({ captuaRecordId: 11, decision: "excluded" })).status).toBe(200);
  });
});

// @version v0.12.0
