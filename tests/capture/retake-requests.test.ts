/**
 * Tests — sending, withdrawing and placing a retake request
 *
 * This suite drives `retake-requests.server.ts` over a published volume
 * of three openings and four pages: page 1 is opening 11, pages 2 and 3
 * are the spread 12, page 4 is opening 14. It pins one refusal each; the
 * decision, volume state and request a replacement and an insertion
 * leave; two requests on one opening; a withdrawal before the unit has
 * fetched the decision and after; a request queued while the volume is
 * processed again, or while the unit has as many as it can take, and
 * sent once there is room; two admins acting on one opening at the same
 * moment; a send that a publication overtakes; the earlier decision of
 * an opening, kept only while something is asked of it; a request added
 * to a rejection that already says part of it; a withdrawal whose notes
 * would not fit, refused with nothing written; and the entry given to
 * pages inserted outside any entry.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import {
  captureWorld, catalogue, currentDelivery, decisionsAnswer, deliver, HOST, image, manifest, publish, rows, runOn, status, volume, writeSet, type CaptureWorld,
} from "../helpers/capture-world";
import { insertRow } from "../helpers/media-pipeline";
import {
  entriesAtGap, placeInsertedPages, sendDueRequests, sendQueuedRequests, sendRetakeRequest, withdrawRetakeRequest, type SendRetake,
} from "../../app/lib/capture/retake-requests.server";
import { handleVolumeDecisions, recordDecisionsAction } from "../../app/lib/capture/qc.server";
import { loadRetakeRequests } from "../../app/lib/capture/retakes.server";
import { pageChangeStatements, readPageChange } from "../../app/lib/pages/apply.server";
import { racingAfter, racingDb } from "../helpers/racing-d1";

const REF = "co-test-001";
let world: CaptureWorld;
let pv: string;
let vol: string;

const send = (args: SendRetake) => sendRetakeRequest(world.deps, world.tenant, world.admin, args);
const withdraw = (requestId: string) => withdrawRetakeRequest(world.deps, world.tenant, world.admin, { requestId });
const request = async (id: string) => (await rows("SELECT * FROM retake_requests WHERE id = ?", id))[0];
const pipelineState = async () => (await rows("SELECT state, reopened_at FROM pipeline_volumes WHERE id = ?", pv))[0];
const decisionOn = async (record: number) =>
  (await rows("SELECT decision, reason, side, note FROM capture_qc_decisions WHERE delivery_id = ? AND captua_record_id = ?", await currentDelivery(pv), record))[0];

async function ask(id: string, page: number, problem: string, note: string | null = null): Promise<string> {
  await insertRow("retake_requests", {
    id, tenant_id: T, volume_id: vol, page_id: `${vol}-p${page}`, problem, note, requested_by: world.admin.id, requested_at: world.clock.now,
  });
  return id;
}
async function entry(id: string, position: number, startPage: number, over: Record<string, unknown> = {}): Promise<void> {
  await insertRow("entries", { id, tenant_id: T, volume_id: vol, position, start_page: startPage, start_y: 0, title: id, created_at: 1, updated_at: 1, ...over });
}
const approveAll = () => writeSet(world, pv, [11, 12, 14].map((id) => ({ captuaRecordId: id, decision: "approved" as const })));

async function setUp(version = "1.9"): Promise<void> {
  world = await captureWorld([REF]);
  pv = (await deliver(world, manifest([volume(REF, { noRejected: true })], version))).volumeId;
  await approveAll();
  await publish(world, pv);
  vol = await catalogue(world, pv, 4);
}

beforeAll(async () => {
  await applyMigrations();
});
beforeEach(() => setUp());

/** Publishes the current delivery with the statements a publication applies to the cataloguing volume; new pages are `new-1`, `new-2`, …. */
async function publishWithPages(): Promise<void> {
  const db = world.deps.db;
  const [{ description_id: descriptionId, canonical_url: canonicalUrl }] = await rows(
    "SELECT v.description_id, b.canonical_url FROM pipeline_volumes v JOIN pipeline_publications b ON b.pipeline_volume_id = v.id AND b.superseded_at IS NULL WHERE v.id = ?", pv);
  const read = await readPageChange(db, { tenantId: T, pipelineVolumeId: pv, descriptionId, canonicalUrl });
  if (!read.ok || !read.found) throw new Error(`no change to apply: ${JSON.stringify(read)}`);
  let n = 0;
  const publicationId = await publish(world, pv);
  const { guards, statements } = await pageChangeStatements(db, {
    ...read.found, tenantId: T, pipelineVolumeId: pv, publicationId, descriptionId, userId: world.admin.id, now: world.clock.now, newId: () => `new-${++n}`,
    pages: read.found.after.map((_, i) => ({ position: i + 1, imageUrl: `https://i.example/again/${i + 1}`, width: 1, height: 1, label: `img ${i + 1}` })),
  });
  await db.batch([...guards, ...statements] as any);
}

/** Publishes the volume again with a new page 1, as the final batch does: a new publication, its list, the pages, the gaps kept and the revision. */
const overtake = async () => {
  const [was] = await rows("SELECT * FROM pipeline_publications WHERE superseded_at IS NULL");
  await env.DB.prepare("UPDATE pipeline_publications SET superseded_at = ? WHERE id = ?").bind(world.clock.now, was.id).run();
  await insertRow("pipeline_publications", { ...was, id: "pub-2", claim_id: "claim-2" });
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO pipeline_published_pages (tenant_id, pipeline_volume_id, publication_id, seq, page_key, captua_record_id, role, image_sha256)
      SELECT tenant_id, pipeline_volume_id, 'pub-2', seq + 1, page_key, captua_record_id, role, image_sha256 FROM pipeline_published_pages WHERE publication_id = ?`).bind(was.id),
    env.DB.prepare(`INSERT INTO pipeline_published_pages (tenant_id, pipeline_volume_id, publication_id, seq, page_key, captua_record_id, role, image_sha256)
      SELECT tenant_id, pipeline_volume_id, 'pub-2', 1, 'new', 99, 'single', image_sha256 FROM pipeline_published_pages LIMIT 1`),
    env.DB.prepare("UPDATE volume_pages SET position = position + 1 WHERE volume_id = ?").bind(vol),
    env.DB.prepare("UPDATE retake_requests SET gap_after = gap_after + 1 WHERE volume_id = ?").bind(vol),
    env.DB.prepare("UPDATE volumes SET pages_revision = pages_revision + 1 WHERE id = ?").bind(vol),
  ]);
  await insertRow("volume_pages", { id: "new", tenant_id: T, volume_id: vol, position: 1, image_url: "https://i.example/new", width: 1, height: 1, created_at: 1 });
};

describe("sending a request", () => {
  it("refuses a request that does not exist, or is another workspace's", async () => {
    expect(await send({ requestId: "none" })).toEqual({ ok: false, reason: "not_found" });
    await ask("q", 2, "blur");
    expect(await sendRetakeRequest(world.deps, { id: "another" }, world.admin, { requestId: "q" })).toEqual({ ok: false, reason: "not_found" });
  });

  it.each(["repeated", "out_of_order", "blank"])("refuses %s, which a new image cannot fix", async (problem) => {
    expect(await send({ requestId: await ask("q", 2, problem) })).toEqual({ ok: false, reason: "not_retakable" });
  });

  it("refuses a volume Fisqua has no page list for, or with another number of pages", async () => {
    await ask("q", 2, "blur");
    await env.DB.prepare("DELETE FROM volume_pages WHERE id = ?").bind(`${vol}-p4`).run();
    expect(await send({ requestId: "q" })).toEqual({ ok: false, reason: "not_processed" });
    await env.DB.prepare("UPDATE volumes SET description_id = NULL WHERE id = ?").bind(vol).run();
    expect(await send({ requestId: "q" })).toEqual({ ok: false, reason: "not_processed" });
  });

  it("reads again when the volume is published between its reads, and does not call the manifest another", async () => {
    await env.DB.prepare("UPDATE pipeline_publications SET superseded_at = 1").run();
    const race = racingAfter((q) => q.includes("b.canonical_url, v.manifest_url"), async () => void (await env.DB.prepare("UPDATE pipeline_publications SET superseded_at = NULL").run()));
    await ask("q", 2, "blur");
    expect(await sendRetakeRequest({ ...world.deps, db: drizzle(race.db) as any }, world.tenant, world.admin, { requestId: "q" })).toEqual({ ok: true });
    expect(race.fired()).toBe(true);
  });

  it("refuses a volume whose cataloguing volume shows another manifest, and reopens nothing", async () => {
    const before = await rows("SELECT * FROM capture_qc_decisions ORDER BY captua_record_id");
    await env.DB.prepare("UPDATE volumes SET manifest_url = 'https://elsewhere.example.org/manifest.json' WHERE id = ?").bind(vol).run();
    await ask("q", 2, "blur");
    expect(await send({ requestId: "q" })).toEqual({ ok: false, reason: "cataloguing_volume_differs" });
    expect(await pipelineState()).toEqual({ state: "published", reopened_at: null });
    expect(await rows("SELECT * FROM capture_qc_decisions ORDER BY captua_record_id")).toEqual(before);
    expect((await request("q")).stage).toBe("waiting");
  });

  it("takes a manifest address stored with a fragment as the same manifest", async () => {
    await env.DB.prepare("UPDATE volumes SET manifest_url = manifest_url || '#page=1' WHERE id = ?").bind(vol).run();
    expect(await send({ requestId: await ask("q", 2, "blur") })).toEqual({ ok: true });
  });

  it("refuses a volume registered with the command, whose unit would never read it", async () => {
    await env.DB.prepare("UPDATE capture_deliveries SET route = 'file', scanner_id = NULL WHERE pipeline_volume_id = ?").bind(pv).run();
    expect(await send({ requestId: await ask("q", 2, "blur") })).toEqual({ ok: false, reason: "no_scanner" });
  });

  it("refuses a missing page without a gap, inside an opening, before page 1 and past the end", async () => {
    await ask("q", 2, "missing");
    expect(await send({ requestId: "q" })).toEqual({ ok: false, reason: "gap_required" });
    for (const gapAfter of [2, 0, 5]) {
      expect(await send({ requestId: "q", gapAfter })).toEqual({ ok: false, reason: "gap_not_between_openings" });
    }
  });

  it("refuses an entry that is not at the gap, and no entry where there is one", async () => {
    await entry("e1", 0, 1);
    await entry("e2", 1, 4);
    await ask("q", 2, "missing");
    expect(await send({ requestId: "q", gapAfter: 1, entryId: "e2" })).toEqual({ ok: false, reason: "entry_not_at_gap" });
    expect(await send({ requestId: "q", gapAfter: 1 })).toEqual({ ok: false, reason: "entry_not_at_gap" });
  });

  it("refuses a missing page to a unit whose contract has no requests for one", async () => {
    await setUp("1.1");
    expect(await send({ requestId: await ask("q", 1, "missing"), gapAfter: 1 })).toEqual({ ok: false, reason: "scanner_too_old" });
  });

  it("refuses to send twice", async () => {
    await ask("q", 2, "blur");
    expect(await send({ requestId: "q" })).toEqual({ ok: true });
    expect(await send({ requestId: "q" })).toEqual({ ok: false, reason: "already_sent" });
  });

  it("rejects the page's opening and reopens the volume for a replacement", async () => {
    expect(await send({ requestId: await ask("q", 3, "blur", "The lower half") })).toEqual({ ok: true });
    expect(await decisionOn(12)).toEqual({ decision: "rejected", reason: "blur", side: "right", note: "The lower half" });
    expect(await pipelineState()).toEqual({ state: "received", reopened_at: world.clock.now });
    expect(await request("q")).toMatchObject({
      state: "open", stage: "sent", kind: "replace", sent_at: expect.any(Number), sent_by: world.admin.id, sent_delivery_id: await currentDelivery(pv), sent_record_id: 12,
    });
    expect((await status(world, REF)).state).toBe("retakes_requested");
  });

  it("names no side for an opening with one image, and sends another problem as other with a note", async () => {
    await send({ requestId: await ask("q", 4, "damaged"), note: "The page is damaged" });
    expect(await decisionOn(14)).toEqual({ decision: "rejected", reason: "other", side: null, note: "The page is damaged" });
    expect((await request("q")).note).toBe("The page is damaged");
  });

  it("names no side for an opening published with one of its two images", async () => {
    await env.DB.prepare("UPDATE pipeline_published_pages SET role = 'left' WHERE seq = 4").run();
    await send({ requestId: await ask("q", 4, "blur") });
    expect(await decisionOn(14)).toMatchObject({ decision: "rejected", side: null });
  });

  it("sends two requests on one opening as one rejection of both sides", async () => {
    await ask("q1", 2, "blur");
    await ask("q2", 3, "blur");
    await send({ requestId: "q1" });
    await send({ requestId: "q2" });
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", reason: "blur", side: "both" });
    await withdraw("q1");
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", reason: "blur", side: "right" });
    expect((await pipelineState()).state).toBe("received");
  });

  it("asks for a missing opening after the opening before the gap", async () => {
    await entry("e1", 0, 1);
    await entry("e2", 1, 4);
    expect(await send({ requestId: await ask("q", 4, "missing"), gapAfter: 3, entryId: "e2", note: "Folio 3 is missing" })).toEqual({ ok: true });
    const row = await request("q");
    expect(row).toMatchObject({ kind: "insert", gap_after: 3, entry_id: "e2", stage: "sent", sent_record_id: 12 });
    expect(JSON.parse(row.entry_seen)).toEqual({ startPage: 4, startY: 0, endPage: null, endY: null, lastPage: 4, lastY: 1 });
    const { json } = await decisionsAnswer(world, REF);
    expect(json?.requests).toEqual([expect.objectContaining({ requestId: row.sent_request_id, afterRecordId: 12, note: "Folio 3 is missing" })]);
    expect((await status(world, REF)).state).toBe("retakes_requested");
  });
});

describe("the entries at a gap", () => {
  it("lists the ones that end before it, start after it or cover it", async () => {
    await entry("e1", 0, 1);
    await entry("c1", 0, 1, { parent_id: "e1", end_page: 1, end_y: 1 });
    await entry("c2", 1, 2, { parent_id: "e1", end_page: 3, end_y: 1 });
    await entry("e2", 1, 4);
    const at = async (gap: number) => (await entriesAtGap(world.deps.db, T, vol, gap)).map((e) => e.id);
    expect(await at(1)).toEqual(["e1", "c1", "c2"]);
    expect(await at(3)).toEqual(["e1", "c2", "e2"]);
    expect(await at(4)).toEqual(["e2"]);
  });
});

describe("withdrawing a request", () => {
  it("closes one that was never sent", async () => {
    expect(await withdraw(await ask("q", 2, "blank"))).toEqual({ ok: true });
    expect(await request("q")).toMatchObject({ state: "withdrawn", closed_at: world.clock.now, closed_by: world.admin.id });
    expect(await withdraw("q")).toEqual({ ok: false, reason: "not_found" });
  });

  it("takes a rejection back while the unit has not read it, and publishes the volume again", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    world.clock.now += 1000;
    expect(await withdraw("q")).toEqual({ ok: true });
    expect((await decisionOn(12)).decision).toBe("approved");
    expect(await pipelineState()).toEqual({ state: "published", reopened_at: null });
  });

  it("takes a missing-opening request back too", async () => {
    await send({ requestId: await ask("q", 2, "missing"), gapAfter: 1 });
    world.clock.now += 1000;
    await withdraw("q");
    expect(await rows("SELECT id FROM capture_qc_requests")).toEqual([]);
    expect((await pipelineState()).state).toBe("published");
  });

  it("closes only the request once the unit has read it, and the retake is accepted all the same", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    world.clock.now += 1000;
    await decisionsAnswer(world, REF);
    world.clock.now += 1000;
    expect(await withdraw("q")).toEqual({ ok: true });
    expect((await request("q")).state).toBe("withdrawn");
    expect((await decisionOn(12)).decision).toBe("rejected");
    expect((await pipelineState()).state).toBe("received");
    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"));
    expect(await decisionOn(12)).toBeUndefined();
  });
});

describe("withdrawing a request while capture QC asks for something else on the delivery", () => {
  const decideOn = async (body: Record<string, unknown>) =>
    (await recordDecisionsAction(
      world.deps as any,
      new Request("https://fisqua.test/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifestId: await currentDelivery(pv), records: [], ...body }) }),
      pv, world.tenant, world.admin,
    )).status;

  it.each([
    ["a missing opening", { requests: [{ afterRecordId: 14, note: "The last leaf" }] }],
    ["a new image of another opening", { records: [{ captuaRecordId: 14, decision: "rejected", reason: "blur" }] }],
  ])("leaves the volume reopened for %s", async (_, body) => {
    await send({ requestId: await ask("a", 2, "blur") });
    world.clock.now += 1000;
    expect(await decideOn(body)).toBe(200);
    expect(await withdraw("a")).toEqual({ ok: true });
    expect((await decisionOn(12)).decision).toBe("approved");
    expect((await pipelineState()).state).toBe("received");
    expect((await status(world, REF)).state).toBe("retakes_requested");
    expect((await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"))).state).toBe("registered");
  });
});

describe("withdrawing a request whose opening capture QC has rejected again since", () => {
  const reject = async (record: number, over: Record<string, unknown>) =>
    (await recordDecisionsAction(
      world.deps as any,
      new Request("https://fisqua.test/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manifestId: await currentDelivery(pv), records: [{ captuaRecordId: record, decision: "rejected", ...over }] }),
      }),
      pv, world.tenant, world.admin,
    )).status;
  const theirs = { reason: "glare", side: "right", note: "The lamp shows on folio 2v" };

  it("leaves the decision, and the volume reopened for the scanner", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    world.clock.now += 1000;
    expect(await reject(12, theirs)).toBe(200);
    expect(await withdraw("q")).toEqual({ ok: true });
    expect(await request("q")).toMatchObject({ state: "withdrawn", stage: "waiting" });
    expect(await decisionOn(12)).toEqual({ decision: "rejected", ...theirs });
    expect((await pipelineState()).state).toBe("received");
    expect((await status(world, REF)).state).toBe("retakes_requested");
  });

  it("leaves it whichever of the opening's requests are withdrawn", async () => {
    await send({ requestId: await ask("left", 2, "blur") });
    await send({ requestId: await ask("right", 3, "focus") });
    world.clock.now += 1000;
    expect(await reject(12, theirs)).toBe(200);
    for (const id of ["left", "right"]) {
      expect(await withdraw(id)).toEqual({ ok: true });
      expect(await decisionOn(12)).toEqual({ decision: "rejected", ...theirs });
    }
    expect((await pipelineState()).state).toBe("received");
  });

  it("leaves it when a reviewer saves the same rejection again, or only moves the lines of its note", async () => {
    const note = "Photograph in this order\nFolio 12 verso\nFolio 13 recto";
    await send({ requestId: await ask("q1", 2, "blur", note) });
    await send({ requestId: await ask("q2", 4, "blur", note) });
    world.clock.now += 1000;
    const moved = "Photograph in this order\nFolio 13 recto\nFolio 12 verso";
    expect(await reject(12, { reason: "blur", side: "left", note: moved })).toBe(200);
    expect(await reject(14, { reason: "blur", note })).toBe(200);
    await withdraw("q1");
    await withdraw("q2");
    expect(await decisionOn(12)).toEqual({ decision: "rejected", reason: "blur", side: "left", note: moved });
    expect(await decisionOn(14)).toMatchObject({ decision: "rejected", reason: "blur", note });
    expect((await pipelineState()).state).toBe("received");
  });

  it("takes back what two requests wrote, one after the other", async () => {
    const [left, right] = ["l", "r"].map((c) => c.repeat(900));
    await send({ requestId: await ask("left", 2, "blur", left) });
    await send({ requestId: await ask("right", 3, "blur", right) });
    expect((await decisionOn(12)).note).toHaveLength(1801);
    await withdraw("left");
    expect(await decisionOn(12)).toEqual({ decision: "rejected", reason: "blur", side: "right", note: right });
    await withdraw("right");
    expect((await decisionOn(12)).decision).toBe("approved");
    expect((await pipelineState()).state).toBe("published");
  });

  /** One rotation for an image of the opening. */
  const turnsOf = async (record: number, quarterTurns: number) =>
    (await rows("SELECT capture_id AS captureId, role FROM capture_images WHERE delivery_id = ? AND captua_record_id = ? LIMIT 1", await currentDelivery(pv), record)).map((r) => ({ ...r, quarterTurns }));
  const approve = async (...records: number[]) => approveTurned(0, ...records);
  const approveTurned = async (quarterTurns: number, ...records: number[]) =>
    (await recordDecisionsAction(
      world.deps as any,
      new Request("https://fisqua.test/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manifestId: await currentDelivery(pv), records: await Promise.all(records.map(async (captuaRecordId) => ({ captuaRecordId, decision: "approved", rotations: quarterTurns === 0 ? [] : await turnsOf(captuaRecordId, quarterTurns) }))) }),
      }),
      pv, world.tenant, world.admin,
    )).status;

  it("publishes the volume again once the reviewer approves the last opening rejected", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    world.clock.now += 1000;
    expect([await reject(12, theirs), await reject(14, { reason: "blur" })]).toEqual([200, 200]);
    expect(await withdraw("q")).toEqual({ ok: true });
    expect(await approve(12)).toBe(200);
    expect((await pipelineState()).state).toBe("received");
    expect(await approve(14)).toBe(200);
    expect(await pipelineState()).toEqual({ state: "published", reopened_at: null });
  });

  it("leaves it with capture when the approval turns an image, to be processed again with it", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    world.clock.now += 1000;
    expect(await reject(12, theirs)).toBe(200);
    expect(await withdraw("q")).toEqual({ ok: true });
    expect(await approveTurned(1, 12)).toBe(200);
    expect((await pipelineState()).state).toBe("received");
    // As it was published, it is published again.
    expect(await approve(12)).toBe(200);
    expect(await pipelineState()).toEqual({ state: "published", reopened_at: null });
  });

  it("leaves it with capture while a request is still sent, or once the unit has read the rejection", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    world.clock.now += 1000;
    expect(await reject(12, theirs)).toBe(200);
    // The request still asks for the opening.
    expect(await approve(12)).toBe(409);
    expect((await pipelineState()).state).toBe("received");
    expect(await withdraw("q")).toEqual({ ok: true });
    await decisionsAnswer(world, REF);
    // The database's own time, which the test's clock does not set.
    await env.DB.prepare("UPDATE capture_qc_fetches SET last_fetched_at = ?").bind(world.clock.now).run();
    world.clock.now += 1000;
    expect(await approve(12)).toBe(200);
    expect((await pipelineState()).state).toBe("received");
    expect((await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"))).state).toBe("registered");
  });

  const other = { reason: "glare", problem: "glare", side: "right", note: "The lamp hides the last line" };
  const joined = { decision: "rejected", reason: "glare", side: "both", note: "The lamp hides the last line\nblur" };

  it.each([
    ["sent", async () => void (await send({ requestId: await ask("q", 2, "blur") }))],
    ["sent from the queue", async () => {
      await ask("q", 2, "blur");
      await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'replace', sent_by = ? WHERE id = 'q'").bind(world.admin.id).run();
      expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 1, returned: 0 });
    }],
  ])("adds a request %s after it to the rejection, and never approves the opening", async (_, sending) => {
    await send({ requestId: await ask("a", 4, "blur") });
    world.clock.now += 1000;
    expect(await reject(12, other)).toBe(200);
    const [was] = await rows("SELECT problem, decided_by, decided_by_name, decided_at FROM capture_qc_decisions WHERE captua_record_id = 12 AND decision = 'rejected'");
    world.clock.now += 1000;
    await sending();
    expect(await decisionOn(12)).toEqual(joined);
    expect(await rows("SELECT problem, decided_by, decided_by_name, decided_at FROM capture_qc_decisions WHERE captua_record_id = 12 AND decision = 'rejected'")).toEqual([was]);
    world.clock.now += 1000;
    expect(await withdraw("q")).toEqual({ ok: true });
    expect(await decisionOn(12)).toEqual(joined);

    // The scanner brings back the other opening only: nothing approves this one, so the volume is not ready to be published.
    const v = volume(REF, { noRejected: true });
    const r = v.records.find((x: any) => x.captuaRecordId === 14);
    r.images = [image(REF, 9, 0, "single")];
    await deliver(world, manifest([v], "1.9"));
    expect((await decisionOn(11)).decision).toBe("approved");
    expect(await decisionOn(12)).toBeUndefined();
    await writeSet(world, pv, [{ captuaRecordId: 14, decision: "approved" }]);
    expect((await status(world, REF)).state).toBe("in_capture_qc");
  });

  it("adds a second request to it, without saying anything twice", async () => {
    await send({ requestId: await ask("a", 4, "blur") });
    expect(await reject(12, { ...other, side: "left" })).toBe(200);
    await send({ requestId: await ask("q1", 2, "focus", "Out of focus at the gutter") });
    expect(await decisionOn(12)).toEqual({ decision: "rejected", reason: "glare", side: "left", note: `${other.note}\nfocus\nOut of focus at the gutter` });
    await withdraw("q1");
    await send({ requestId: await ask("q2", 3, "focus", "Out of focus at the gutter") });
    expect(await decisionOn(12)).toEqual({ decision: "rejected", reason: "glare", side: "both", note: `${other.note}\nfocus\nOut of focus at the gutter` });
  });
});

describe("withdrawing a second request", () => {
  it("leaves the volume reopened when the unit has read the first, withdrawn since", async () => {
    await send({ requestId: await ask("a", 2, "blur") });
    world.clock.now += 1000;
    await decisionsAnswer(world, REF);
    world.clock.now += 1000;
    await withdraw("a");
    world.clock.now += 1000;
    await send({ requestId: await ask("b", 4, "blur") });
    world.clock.now += 1000;
    await withdraw("b");
    expect((await decisionOn(14)).decision).toBe("approved");
    expect((await pipelineState()).state).toBe("received");
    expect((await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"))).state).toBe("registered");
  });
});

describe("a request sent while a retake is on its way", () => {
  it("waits, leaves the run alone, and is sent once the result is published", async () => {
    await send({ requestId: await ask("q1", 2, "blur") });
    world.clock.now += 1000;
    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"));
    await approveAll();
    world.clock.now += 1000;
    await runOn(world, pv);
    const before = await rows("SELECT * FROM capture_qc_sets ORDER BY delivery_id");

    expect(await send({ requestId: await ask("q2", 4, "glare") })).toEqual({ ok: true });
    expect(await request("q2")).toMatchObject({ stage: "queued", sent_at: null, sent_by: world.admin.id });
    expect(await rows("SELECT * FROM capture_qc_sets ORDER BY delivery_id")).toEqual(before);

    await publish(world, pv);
    expect(await sendQueuedRequests(world.deps, T, vol)).toEqual({ sent: 1, returned: 0 });
    expect(await request("q2")).toMatchObject({ stage: "sent", sent_record_id: 14 });
    expect((await decisionOn(14)).reason).toBe("glare");
    expect((await pipelineState()).state).toBe("received");
  });

  it("goes back to waiting when the delivery's notes are too long altogether, and the next one is sent", async () => {
    // Stands in for the cap on the bytes of a set's notes, which three openings cannot reach.
    await env.DB.prepare(`CREATE TRIGGER notes_cap BEFORE INSERT ON capture_qc_decisions WHEN NEW.note LIKE '%over the cap%'
      BEGIN SELECT RAISE(ABORT, 'CHECK constraint failed: notes_bytes <= 1000000'); END`).run();
    try {
      await ask("q1", 1, "blur", "over the cap");
      expect(await send({ requestId: "q1" })).toEqual({ ok: false, reason: "notes_too_long" });
      await ask("q2", 4, "blur");
      await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'replace', sent_by = ?").bind(world.admin.id).run();
      expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 1, returned: 1 });
      expect([(await request("q1")).stage, (await request("q2")).stage]).toEqual(["waiting", "sent"]);
    } finally {
      await env.DB.prepare("DROP TRIGGER notes_cap").run();
    }
  });

  it("is refused, not cut, when its note is too long together with the one already sent on the opening", async () => {
    await send({ requestId: await ask("q1", 2, "blur", "a".repeat(1500)) });
    const sent = await decisionOn(12);
    await ask("q2", 3, "glare", "b".repeat(1500));
    expect(await send({ requestId: "q2" })).toEqual({ ok: false, reason: "opening_notes_too_long" });
    expect(await decisionOn(12)).toEqual(sent);
    expect((await request("q2")).stage).toBe("waiting");
    // Queued, it goes back to waiting.
    await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'replace', sent_by = ? WHERE id = 'q2'").bind(world.admin.id).run();
    expect(await sendQueuedRequests(world.deps, T, vol)).toEqual({ sent: 0, returned: 1 });
    expect((await request("q2")).stage).toBe("waiting");
    // Two that fit together are both told whole.
    await env.DB.prepare("UPDATE retake_requests SET note = ? WHERE id = 'q2'").bind("b".repeat(487)).run();
    expect(await send({ requestId: "q2" })).toEqual({ ok: true });
    expect((await decisionOn(12)).note).toBe(`blur, glare\n${"a".repeat(1500)}\n${"b".repeat(487)}`);
  });

  it("goes back to waiting when it can no longer be sent", async () => {
    await entry("e1", 0, 1);
    await ask("q", 2, "missing");
    await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'insert', gap_after = 1, entry_id = NULL, sent_by = ? WHERE id = 'q'").bind(world.admin.id).run();
    expect(await sendQueuedRequests(world.deps, T, vol)).toEqual({ sent: 0, returned: 1 });
    expect((await request("q")).stage).toBe("waiting");
  });
});

describe("what the unit has at a time", () => {
  it("is at most 40 requests of a volume: the next one waits", async () => {
    const delivery = await currentDelivery(pv);
    for (let i = 0; i < 40; i += 1) {
      await ask(`s-${i}`, 1, "blur");
      await env.DB.prepare("UPDATE retake_requests SET stage = 'sent', kind = 'replace', sent_at = 1, sent_by = ?, sent_delivery_id = ?, sent_record_id = 11 WHERE id = ?")
        .bind(world.admin.id, delivery, `s-${i}`).run();
    }
    expect(await send({ requestId: await ask("q", 4, "blur") })).toEqual({ ok: true });
    expect((await request("q")).stage).toBe("queued");
    expect(await sendQueuedRequests(world.deps, T, vol)).toEqual({ sent: 0, returned: 0 });
    // One the unit has read, withdrawn since, is still on its way back.
    await env.DB.prepare("UPDATE retake_requests SET state = 'withdrawn', closed_at = 1, closed_by = ? WHERE id = 's-0'").bind(world.admin.id).run();
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 0, returned: 0 });
    // One taken back before the unit read it is not.
    await env.DB.prepare("UPDATE retake_requests SET stage = 'waiting', sent_at = NULL, sent_delivery_id = NULL, sent_record_id = NULL WHERE id = 's-0'").run();
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 1, returned: 0 });
    expect((await request("q")).stage).toBe("sent");
  });

  it("is at most one missing page at a gap", async () => {
    await send({ requestId: await ask("q1", 1, "missing"), gapAfter: 1 });
    await send({ requestId: await ask("q2", 2, "missing"), gapAfter: 1 });
    await send({ requestId: await ask("q3", 4, "missing"), gapAfter: 3 });
    expect([(await request("q1")).stage, (await request("q2")).stage, (await request("q3")).stage]).toEqual(["sent", "queued", "sent"]);
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 0, returned: 0 });
    await withdraw("q1");
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 1, returned: 0 });
    expect(await request("q2")).toMatchObject({ stage: "sent", gap_after: 1 });
  });
});

describe("the decision a request replaces", () => {
  const prior = () => rows("SELECT captua_record_id, decision, note FROM capture_qc_prior_decisions ORDER BY captua_record_id");
  /** Gives opening 11's approval a note and a reviewer's name and time. */
  const noted = async () =>
    void (await env.DB.prepare("UPDATE capture_qc_decisions SET note = 'Seen by a reviewer', decided_by_name = 'Test Reviewer', decided_at = 1234567 WHERE captua_record_id = 11").run());
  const decide = async (decision: string | null, extra: Record<string, unknown> = {}) => {
    world.clock.now += 1000;
    const body = { manifestId: await currentDelivery(pv), records: [{ captuaRecordId: 11, decision, ...extra }] };
    const res = await recordDecisionsAction(
      world.deps as any,
      new Request("https://fisqua.test/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      pv, world.tenant, world.admin,
    );
    expect(res.status).toBe(200);
  };

  it("is used up when it is put back, and is not put back again once capture QC has cleared it", async () => {
    await noted();
    await send({ requestId: await ask("b", 4, "blur") });
    await send({ requestId: await ask("a1", 1, "blur") });
    expect(await prior()).toEqual([
      { captua_record_id: 11, decision: "approved", note: "Seen by a reviewer" },
      { captua_record_id: 14, decision: "approved", note: null },
    ]);
    await withdraw("a1");
    expect(await decisionOn(11)).toMatchObject({ decision: "approved", note: "Seen by a reviewer" });
    expect((await prior()).map((p) => p.captua_record_id)).toEqual([14]);
    await decide(null);
    expect(await decisionOn(11)).toBeUndefined();

    // The opening has no decision, so the next request keeps none.
    await send({ requestId: await ask("a2", 1, "glare") });
    expect((await prior()).map((p) => p.captua_record_id)).toEqual([14]);
    await withdraw("a2");
    expect(await rows("SELECT decision, note, decided_by_name FROM capture_qc_decisions WHERE captua_record_id = 11")).toEqual([
      { decision: "approved", note: null, decided_by_name: world.admin.name },
    ]);
  });

  it("is removed when capture QC decides the opening again while it is asked for", async () => {
    await noted();
    await send({ requestId: await ask("a", 1, "blur") });
    await decide("rejected", { reason: "glare", note: "The lamp shows" });
    expect(await prior()).toEqual([]);
    await withdraw("a");
    expect(await decisionOn(11)).toMatchObject({ decision: "rejected", reason: "glare", note: "The lamp shows" });
  });

  it("leaves none behind when a stray one is there and the opening has no decision", async () => {
    await send({ requestId: await ask("b", 4, "blur") });
    await decide(null);
    await insertRow("capture_qc_prior_decisions", {
      tenant_id: T, delivery_id: await currentDelivery(pv), captua_record_id: 11, decision: "approved", note: "Of another time", decided_by: world.admin.id, decided_by_name: "Test Reviewer", decided_at: 1,
    });
    await send({ requestId: await ask("a", 1, "blur") });
    expect((await prior()).map((p) => p.captua_record_id)).toEqual([14]);
  });

  it("stays while another request on the opening is open, and is used up when a new delivery arrives", async () => {
    await send({ requestId: await ask("left", 2, "blur") });
    await send({ requestId: await ask("right", 3, "glare") });
    await withdraw("left");
    expect((await prior()).map((p) => p.captua_record_id)).toEqual([12]);
    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"));
    expect(await prior()).toEqual([]);
  });
});

describe("a request added to a reviewer's rejection", () => {
  const rejected = async (reason: "glare" | "other", note: string) => {
    // A request on another opening reopens the volume, so that capture QC can decide on it.
    await send({ requestId: await ask("b", 4, "blur") });
    world.clock.now += 1000;
    await writeSet(world, pv, [{ captuaRecordId: 12, decision: "rejected", reason, note }]);
  };

  it("does not repeat a note it already has, and names the reason that is new", async () => {
    const note = "a".repeat(1000);
    await rejected("glare", note);
    expect(await send({ requestId: await ask("q", 2, "blur", note) })).toEqual({ ok: true });
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", reason: "glare", note: `${note}\nblur` });
  });

  it("does not name a reason it already names, and adds the note that is new", async () => {
    await rejected("other", "blur, glare\nThe upper corner");
    expect(await send({ requestId: await ask("q", 2, "blur", "The lower corner") })).toEqual({ ok: true });
    expect((await decisionOn(12)).note).toBe("blur, glare\nThe upper corner\nThe lower corner");
  });
});

describe("a withdrawal whose notes would not fit", () => {
  const state = async () => ({
    decisions: await rows("SELECT * FROM capture_qc_decisions ORDER BY captua_record_id"),
    prior: await rows("SELECT * FROM capture_qc_prior_decisions ORDER BY captua_record_id"),
    requests: await rows("SELECT * FROM retake_requests ORDER BY id"),
    sets: await rows("SELECT * FROM capture_qc_sets"),
  });

  it("is refused when the notes left on the opening are too long together, and another can be withdrawn first", async () => {
    await send({ requestId: await ask("q1", 2, "blur", "a") });
    await send({ requestId: await ask("q2", 3, "glare", "b") });
    await send({ requestId: await ask("q3", 2, "shadow", "c") });
    // Notes accepted when the reasons were not counted in their length.
    await env.DB.prepare("UPDATE retake_requests SET note = CASE id WHEN 'q1' THEN ? WHEN 'q2' THEN ? ELSE note END").bind("a".repeat(999), "b".repeat(998)).run();
    const before = await state();
    expect(await withdraw("q3")).toEqual({ ok: false, reason: "opening_notes_too_long" });
    expect(await state()).toEqual(before);
    expect(await withdraw("q1")).toEqual({ ok: true });
    expect(await withdraw("q3")).toEqual({ ok: true });
    expect(await decisionOn(12)).toMatchObject({ reason: "glare", note: "b".repeat(998) });
  });

  it("is refused when the note put back takes the delivery's notes over the cap", async () => {
    const note = "n".repeat(1000);
    await env.DB.prepare("UPDATE capture_qc_decisions SET note = ? WHERE captua_record_id = 11").bind(note).run();
    await send({ requestId: await ask("q", 1, "blur") });
    // The delivery's requests take all the bytes its notes may.
    const delivery = await currentDelivery(pv);
    for (let i = 0; i < 125; i += 1) {
      await env.DB.prepare(`INSERT INTO capture_qc_requests (tenant_id, id, delivery_id, kind, after_record_id, note, requested_by, requested_by_name, requested_at, sent_at)
        VALUES (?, ?, ?, 'missing_opening', 14, ?, ?, 'Test Person', 1, 1)`).bind(T, `req-${i}`, delivery, "\u{10000}".repeat(2000), world.admin.id).run();
    }
    const before = await state();
    expect(await withdraw("q")).toEqual({ ok: false, reason: "notes_too_long" });
    expect(await state()).toEqual(before);
    await env.DB.prepare("DELETE FROM capture_qc_requests").run();
    expect(await withdraw("q")).toEqual({ ok: true });
    expect(await decisionOn(11)).toMatchObject({ decision: "approved", note });
  });
});

describe("two things at once", () => {
  const racing = (hook: () => Promise<unknown>) => ({ ...world.deps, db: drizzle(racingDb(async () => void (await hook()))) as any });

  it("keeps both sides when two requests on one opening are sent together", async () => {
    await ask("left", 2, "blur");
    await ask("right", 3, "blur");
    const deps = racing(() => send({ requestId: "right" }));
    expect(await sendRetakeRequest(deps, world.tenant, world.admin, { requestId: "left" })).toEqual({ ok: true });
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", side: "both" });
  });

  it("keeps the rejection of a request sent while another on the opening is withdrawn", async () => {
    await ask("left", 2, "blur");
    await ask("right", 3, "blur");
    await send({ requestId: "left" });
    world.clock.now += 1000;
    const deps = racing(() => send({ requestId: "right" }));
    expect(await withdrawRetakeRequest(deps, world.tenant, world.admin, { requestId: "left" })).toEqual({ ok: true });
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", side: "right" });
    expect(await request("right")).toMatchObject({ stage: "sent", state: "open" });
  });

  /** Deps whose first read of the request is followed by that publication, before anything else is read. */
  const overtaken = () => {
    const race = racingAfter((q) => q.includes("p.position, r.problem, r.note, r.stage"), overtake);
    return { fired: race.fired, deps: { ...world.deps, db: drizzle(race.db) as any } };
  };

  it("asks for the right opening when a publication moves the page while it is sent", async () => {
    await ask("q", 3, "blur");
    const { fired, deps } = overtaken();
    expect(await sendRetakeRequest(deps, world.tenant, world.admin, { requestId: "q" })).toEqual({ ok: true });
    expect(fired()).toBe(true);
    // Page 3 was the right page of the spread, and is page 4 now.
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", side: "right" });
  });

  it.each([3, 4])("refuses a missing page when a publication moves the gap after page %i while it is sent", async (gapAfter) => {
    await ask("q", 4, "missing");
    const { fired, deps } = overtaken();
    expect(await sendRetakeRequest(deps, world.tenant, world.admin, { requestId: "q", gapAfter })).toEqual({ ok: false, reason: "changed" });
    expect(fired()).toBe(true);
    expect(await rows("SELECT id FROM capture_qc_requests")).toEqual([]);
    expect(await request("q")).toMatchObject({ stage: "waiting", gap_after: null });
  });

  it("refuses a missing page whose gap was chosen on the pages of an earlier publication", async () => {
    await ask("q", 4, "missing");
    await overtake();
    expect(await send({ requestId: "q", gapAfter: 4, pagesRevision: 0 })).toEqual({ ok: false, reason: "changed" });
    expect(await send({ requestId: "q", gapAfter: 5, pagesRevision: 1 })).toEqual({ ok: true });
  });

  it.each([[3, 12], [4, 14]])("sends a queued missing page after its own opening when a publication moves the gap after page %i", async (gapAfter, record) => {
    await ask("q", 4, "missing");
    await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'insert', gap_after = ?, sent_by = ? WHERE id = 'q'").bind(gapAfter, world.admin.id).run();
    const { fired, deps } = overtaken();
    expect(await sendQueuedRequests(deps, T, vol)).toEqual({ sent: 1, returned: 0 });
    expect(fired()).toBe(true);
    expect(await request("q")).toMatchObject({ stage: "sent", gap_after: gapAfter + 1, sent_record_id: record });
  });
});

describe("the note Fisqua writes for a missing page", () => {
  const missingNotes = async () => (await decisionsAnswer(world, REF)).json?.requests.map((r: any) => r.note);
  /** Queues the request while a retake is processed, and publishes the volume with a page inserted before the gap. */
  const queuedAndMoved = async (args: SendRetake) => {
    await send({ requestId: await ask("first", 1, "blur") });
    world.clock.now += 1000;
    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"));
    await approveAll();
    expect(await send(args)).toEqual({ ok: true });
    expect(await request(args.requestId)).toMatchObject({ stage: "queued", gap_after: 3 });
    await publish(world, pv);
    await env.DB.prepare("UPDATE retake_requests SET state = 'met', closed_at = 1 WHERE id = 'first'").run();
    await overtake();
    expect(await sendQueuedRequests(world.deps, T, vol)).toEqual({ sent: 1, returned: 0 });
  };

  it.each([
    ["en", "A page is missing after page 4."],
    ["es", "Falta una página después de la página 4."],
  ])("names the gap as it is when a queued request is sent, in the sender's language (%s)", async (locale, note) => {
    await env.DB.prepare("UPDATE users SET locale = ? WHERE id = ?").bind(locale, world.admin.id).run();
    await ask("q", 4, "missing");
    await queuedAndMoved({ requestId: "q", gapAfter: 3, note: "A page is missing after page 3." });
    expect(await missingNotes()).toEqual([note]);
    expect((await request("q")).note).toBeNull();
  });

  it("does not replace a note a person typed", async () => {
    await ask("q", 4, "missing", "Folio 3 is missing after page 3");
    await queuedAndMoved({ requestId: "q", gapAfter: 3, note: "A page is missing after page 3." });
    expect(await missingNotes()).toEqual(["Folio 3 is missing after page 3"]);
    expect((await request("q")).note).toBe("Folio 3 is missing after page 3");
  });
});

describe("a request the unit has read, withdrawn since", () => {
  const read = async (id: string) => {
    world.clock.now += 1000;
    await decisionsAnswer(world, REF);
    world.clock.now += 1000;
    await withdraw(id);
    world.clock.now += 1000;
  };
  const decide = async (record: number, decision: "approved" | "rejected" | null) => {
    const res = await recordDecisionsAction(
      world.deps as any,
      new Request("https://fisqua.test/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manifestId: await currentDelivery(pv), records: [{ captuaRecordId: record, decision, ...(decision === "rejected" ? { reason: "blur", side: "left" } : {}) }] }),
      }),
      pv, world.tenant, world.admin,
    );
    return { status: res.status, json: (await res.json()) as any };
  };

  it("keeps its opening rejected when another request on it is withdrawn, and capture QC cannot approve it", async () => {
    await send({ requestId: await ask("left", 2, "blur") });
    await read("left");
    await send({ requestId: await ask("right", 3, "glare") });
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", side: "both" });
    await withdraw("right");
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", reason: "blur", side: "left" });
    expect((await pipelineState()).state).toBe("received");

    expect(await decide(12, "approved")).toMatchObject({ status: 409, json: { error: "awaiting_retake", captua_record_ids: [12], opening: 2, clearing: false } });
    expect(await decide(12, null)).toMatchObject({ status: 409, json: { error: "awaiting_retake", captua_record_ids: [12], opening: 2, clearing: true } });
    expect(await decide(12, "rejected")).toMatchObject({ status: 200 });
    expect(await decide(11, "approved")).toMatchObject({ status: 200 });
    // The handover that answers it is reviewed as any other.
    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })], "1.9"));
    expect(await decide(12, "approved")).toMatchObject({ status: 200 });
  });

  it("does not count when it was taken back before the unit read anything", async () => {
    await send({ requestId: await ask("left", 2, "blur") });
    await send({ requestId: await ask("other", 4, "blur") });
    await withdraw("left");
    await decisionsAnswer(world, REF);
    await send({ requestId: await ask("right", 3, "glare") });
    expect(await decisionOn(12)).toMatchObject({ decision: "rejected", side: "right" });
  });

  it("cannot be approved while it is still open either", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    expect(await decide(12, "approved")).toMatchObject({ status: 409, json: { error: "awaiting_retake", captua_record_ids: [12], opening: 2, clearing: false } });
  });

  it("names the first of several openings in the order of the volume, whatever their record ids", async () => {
    const v = volume(REF, { noRejected: true });
    v.records = [v.records[2], v.records[0], v.records[1]].map((r: any, i: number) => ({ ...r, sequence: i + 1 }));
    world = await captureWorld([REF]);
    pv = (await deliver(world, manifest([v], "1.9"))).volumeId;
    await approveAll();
    await publish(world, pv);
    vol = await catalogue(world, pv, 4);
    await send({ requestId: await ask("q1", 3, "blur") });
    await send({ requestId: await ask("q2", 1, "blur") });
    const res = await recordDecisionsAction(
      world.deps as any,
      new Request("https://fisqua.test/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manifestId: await currentDelivery(pv), records: [12, 14].map((captuaRecordId) => ({ captuaRecordId, decision: "approved" })) }),
      }),
      pv, world.tenant, world.admin,
    );
    expect(await res.json()).toEqual({ error: "awaiting_retake", captua_record_ids: [14, 12], opening: 1, clearing: false });
  });

  it("cannot have its decision cleared before the unit reads it, and can still be withdrawn", async () => {
    await send({ requestId: await ask("q", 2, "blur") });
    expect(await decide(12, null)).toMatchObject({ status: 409, json: { error: "awaiting_retake", captua_record_ids: [12], opening: 2, clearing: true } });
    expect((await decisionOn(12)).decision).toBe("rejected");
    expect(await withdraw("q")).toEqual({ ok: true });
    expect((await decisionOn(12)).decision).toBe("approved");
    expect((await pipelineState()).state).toBe("published");
  });

  it("cannot be cleared when it is sent while the clearing is under way", async () => {
    await send({ requestId: await ask("first", 4, "blur") });
    await ask("q", 2, "blur");
    const race = racingAfter((q) => /FROM "?capture_qc_decisions"? WHERE/i.test(q) && /set_revision/.test(q), async () => void (await send({ requestId: "q" })));
    const res = await recordDecisionsAction(
      { ...world.deps, db: drizzle(race.db) } as any,
      new Request("https://fisqua.test/x", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manifestId: await currentDelivery(pv), records: [{ captuaRecordId: 12, decision: null }] }),
      }),
      pv, world.tenant, world.admin,
    );
    expect(race.fired()).toBe(true);
    expect({ status: res.status, json: await res.json() }).toMatchObject({ status: 409, json: { error: "awaiting_retake", clearing: true } });
    expect((await decisionOn(12)).decision).toBe("rejected");
  });

  it("keeps a missing page's gap, and its place among the 40, until the volume is published", async () => {
    await send({ requestId: await ask("q1", 1, "missing"), gapAfter: 1 });
    await read("q1");
    await send({ requestId: await ask("q2", 2, "missing"), gapAfter: 1 });
    expect((await request("q2")).stage).toBe("queued");
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 0, returned: 0 });
    expect((await decisionsAnswer(world, REF)).json?.requests).toHaveLength(1);
    const delivery = await currentDelivery(pv);
    for (let i = 0; i < 39; i += 1) {
      await ask(`s-${i}`, 1, "blur");
      await env.DB.prepare("UPDATE retake_requests SET stage = 'sent', kind = 'replace', sent_at = 1, sent_by = ?, sent_delivery_id = ?, sent_record_id = 11 WHERE id = ?")
        .bind(world.admin.id, delivery, `s-${i}`).run();
    }
    await send({ requestId: await ask("q3", 4, "blur") });
    expect((await request("q3")).stage).toBe("queued");
    await env.DB.prepare("DELETE FROM retake_requests WHERE id LIKE 's-%'").run();

    // The unit's page, at the gap, is published: the gap is free.
    const added = { captuaRecordId: 20, sequence: 2, status: "approved", rejectionNote: null, images: [image(REF, 9, 0, "single")] };
    const v = volume(REF, { noRejected: true });
    v.records = [v.records[0], added, ...v.records.slice(1)].map((r: any, i: number) => ({ ...r, sequence: i + 1 }));
    await deliver(world, manifest([v], "1.9"));
    // Between the handover and the publication nothing is sent, by the sweep or by an admin.
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 0, returned: 0 });
    expect(await sendQueuedRequests(world.deps, T, vol)).toEqual({ sent: 0, returned: 0 });
    await send({ requestId: await ask("q4", 1, "blur") });
    await writeSet(world, pv, [11, 20, 12, 14].map((id) => ({ captuaRecordId: id, decision: "approved" as const })));
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 0, returned: 0 });
    expect((await rows("SELECT id, stage FROM retake_requests WHERE state = 'open' ORDER BY id")).map((r) => [r.id, r.stage])).toEqual([["q2", "queued"], ["q3", "queued"], ["q4", "queued"]]);

    await publishWithPages();
    expect(await rows("SELECT id, position FROM volume_pages WHERE volume_id = ? ORDER BY position", vol)).toEqual([
      { id: `${vol}-p1`, position: 1 }, { id: "new-1", position: 2 }, { id: `${vol}-p2`, position: 3 }, { id: `${vol}-p3`, position: 4 }, { id: `${vol}-p4`, position: 5 },
    ]);
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 400 })).toEqual({ sent: 3, returned: 0 });
    expect(await rows("SELECT id, gap_after, sent_record_id FROM retake_requests WHERE state = 'open' ORDER BY id")).toEqual([
      { id: "q2", gap_after: 1, sent_record_id: 11 }, { id: "q3", gap_after: null, sent_record_id: 14 }, { id: "q4", gap_after: null, sent_record_id: 11 },
    ]);
  });
});

describe("the times a request is sent and read", () => {
  it("are in the order of the writes, when the unit asks before a send and is answered after it", async () => {
    await ask("q", 2, "blur");
    const db = drizzle(racingDb(async () => {
      world.clock.now += 1;
      await send({ requestId: "q" });
    })) as any;
    const req = new Request(`${HOST}/api/capture/v1/volumes/${REF}/decisions`, { headers: { Authorization: `Bearer ${world.token}` } });
    const answer = (await (await handleVolumeDecisions({ ...world.deps, db }, req, REF)).json()) as any;
    expect(answer.records.find((r: any) => r.captuaRecordId === 12).decision).toBe("rejected");
    world.clock.now += 1000;
    await withdraw("q");
    expect((await decisionOn(12)).decision).toBe("rejected");
    expect((await pipelineState()).state).toBe("received");
  });

  it("are in the order of the writes, when a sweep under way sends after the unit has read", async () => {
    await ask("q", 2, "blur");
    await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'replace', sent_by = ? WHERE id = 'q'").bind(world.admin.id).run();
    const started = world.clock.now;
    world.clock.now += 500;
    await decisionsAnswer(world, REF);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await sendDueRequests({ ...world.deps, now: () => started }, { limit: 5, budget: 300 })).toMatchObject({ sent: 1 });
    await withdraw("q");
    expect((await decisionOn(12)).decision).toBe("approved");
    expect((await pipelineState()).state).toBe("published");
  });
});

describe("the queue", () => {
  const queued = async (id: string, page: number) => {
    await ask(id, page, "blur");
    await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'replace', sent_by = ? WHERE id = ?").bind(world.admin.id, id).run();
  };

  it("is carried on from on a volume the first send reopened", async () => {
    await send({ requestId: await ask("q1", 1, "blur") });
    await queued("q2", 4);
    expect((await pipelineState()).state).toBe("received");
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 1, returned: 0 });
    expect((await request("q2")).stage).toBe("sent");
  });

  it("keeps the entry's range as it was when the entry was chosen", async () => {
    await entry("e1", 0, 1, { end_page: 3, end_y: 1 });
    await ask("q", 3, "missing");
    const chosen = JSON.stringify({ startPage: 1, startY: 0, endPage: 3, endY: 1 });
    await env.DB.prepare("UPDATE retake_requests SET stage = 'queued', kind = 'insert', gap_after = 3, entry_id = 'e1', entry_seen = ?, sent_by = ? WHERE id = 'q'")
      .bind(chosen, world.admin.id).run();
    await env.DB.prepare("UPDATE entries SET start_y = 0.5 WHERE id = 'e1'").run();
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 300 })).toEqual({ sent: 1, returned: 0 });
    expect(await request("q")).toMatchObject({ stage: "sent", entry_id: "e1", entry_seen: chosen });
  });

  it("stops at its budget with the rest still queued", async () => {
    for (const page of [1, 2, 4]) await queued(`q${page}`, page);
    expect(await sendDueRequests(world.deps, { limit: 5, budget: 90 })).toEqual({ sent: 1, returned: 0 });
    expect((await rows("SELECT stage FROM retake_requests ORDER BY id")).map((r) => r.stage)).toEqual(["sent", "queued", "queued"]);
  });
});

describe("placing inserted pages", () => {
  const revision = async () => Number((await rows("SELECT pages_revision FROM volumes WHERE id = ?", vol))[0].pages_revision);
  const shown = async () => {
    const gap = (await loadRetakeRequests(world.deps.db, T, true, world.clock.now)).find((r) => r.id === "q")?.choices?.gaps[0];
    return { from: gap ? gap.after + 1 : null, through: gap?.through ?? null };
  };
  const place = async (entryId: string, pagesRevision?: number, run?: Awaited<ReturnType<typeof shown>>) =>
    placeInsertedPages(world.deps, world.tenant, world.admin, { requestId: "q", entryId, pagesRevision: pagesRevision ?? (await revision()), ...(run ?? (await shown())) });

  beforeEach(async () => {
    // Pages 2 and 3 are inserted and belong to no entry.
    await entry("e1", 0, 1, { end_page: 1, end_y: 1 });
    await entry("e2", 1, 4);
    await entry("e2a", 0, 4, { parent_id: "e2", end_page: 4, end_y: 1 });
    await ask("q", 1, "missing");
    await env.DB.prepare("UPDATE retake_requests SET stage = 'needs_entry', kind = 'insert', gap_after = 1, inserted_page_ids = ? WHERE id = 'q'")
      .bind(JSON.stringify([`${vol}-p2`, `${vol}-p3`])).run();
  });

  it("extends the entry before them", async () => {
    expect(await place("e1")).toEqual({ ok: true });
    expect((await rows("SELECT start_page, end_page, end_y FROM entries WHERE id = 'e1'"))[0]).toEqual({ start_page: 1, end_page: 3, end_y: 1 });
    expect(await request("q")).toMatchObject({ state: "met", entry_id: "e1", closed_by: world.admin.id });
    expect((await rows("SELECT pages_revision FROM volumes WHERE id = ?", vol))[0].pages_revision).toBe(1);
  });

  it("extends the entry after them, with the one above it", async () => {
    expect(await place("e2a")).toEqual({ ok: true });
    expect(await rows("SELECT id, start_page, end_page FROM entries ORDER BY id")).toEqual([
      { id: "e1", start_page: 1, end_page: 1 },
      { id: "e2", start_page: 2, end_page: null },
      { id: "e2a", start_page: 2, end_page: 4 },
    ]);
  });

  it("places pages that came at two places one run at a time", async () => {
    // Pages 2 and 4 are inserted, page 3 is an entry's own.
    await env.DB.prepare("DELETE FROM entries").run();
    await entry("e1", 0, 1, { end_page: 1, end_y: 1 });
    await entry("e3", 1, 3, { end_page: 3, end_y: 1 });
    await env.DB.prepare("UPDATE retake_requests SET inserted_page_ids = ? WHERE id = 'q'").bind(JSON.stringify([`${vol}-p2`, `${vol}-p4`])).run();
    const offered = async () =>
      (await loadRetakeRequests(world.deps.db, T, true, world.clock.now)).find((r) => r.id === "q")?.choices?.gaps.map((g) => [g.after, g.entries.map((e) => e.id)]);
    expect(await offered()).toEqual([[1, ["e1", "e3"]]]);
    expect(await place("nowhere")).toEqual({ ok: false, reason: "entry_not_at_gap" });
    expect(await place("e1")).toEqual({ ok: true });
    expect(await rows("SELECT state, stage, inserted_page_ids FROM retake_requests WHERE id = 'q'")).toEqual([
      { state: "open", stage: "needs_entry", inserted_page_ids: JSON.stringify([`${vol}-p4`]) },
    ]);
    expect(await offered()).toEqual([[3, ["e3"]]]);
    expect(await place("e3")).toEqual({ ok: true });
    expect(await request("q")).toMatchObject({ state: "met", entry_id: "e3" });
    expect(await rows("SELECT id, start_page, end_page FROM entries ORDER BY id")).toEqual([
      { id: "e1", start_page: 1, end_page: 2 },
      { id: "e3", start_page: 3, end_page: 4 },
    ]);
  });

  it("refuses a choice made before another run was placed", async () => {
    // Pages 2 and 4 are inserted around the one entry, and two people opened the dialog of page 2.
    await env.DB.prepare("DELETE FROM entries").run();
    await entry("e3", 0, 3, { end_page: 3, end_y: 1 });
    await env.DB.prepare("UPDATE retake_requests SET inserted_page_ids = ? WHERE id = 'q'").bind(JSON.stringify([`${vol}-p2`, `${vol}-p4`])).run();
    const opened = await revision();
    expect(await place("e3", opened)).toEqual({ ok: true });
    expect(await place("e3", opened)).toEqual({ ok: false, reason: "changed" });
    expect(await rows("SELECT start_page, end_page FROM entries")).toEqual([{ start_page: 2, end_page: 3 }]);
    expect(await place("e3")).toEqual({ ok: true });
  });

  it("passes over a run with no entry beside it, and keeps its page to be withdrawn", async () => {
    // Pages 1 and 3 are inserted, and the only entry starts on page 4.
    await env.DB.prepare("DELETE FROM entries").run();
    await entry("e4", 0, 4);
    await env.DB.prepare("UPDATE retake_requests SET inserted_page_ids = ? WHERE id = 'q'").bind(JSON.stringify([`${vol}-p1`, `${vol}-p3`])).run();
    const offered = async () =>
      (await loadRetakeRequests(world.deps.db, T, true, world.clock.now)).find((r) => r.id === "q")?.choices?.gaps.map((g) => [g.after, g.entries.map((e) => e.id)]);
    expect(await offered()).toEqual([[2, ["e4"]]]);
    expect(await place("e4")).toEqual({ ok: true });
    expect(await rows("SELECT start_page FROM entries")).toEqual([{ start_page: 3 }]);
    expect(await rows("SELECT state, stage, inserted_page_ids FROM retake_requests WHERE id = 'q'")).toEqual([
      { state: "open", stage: "needs_entry", inserted_page_ids: JSON.stringify([`${vol}-p1`]) },
    ]);
    expect(await offered()).toEqual([]);
    expect(await place("e4")).toEqual({ ok: false, reason: "changed" });
  });

  it("refuses a choice made before an edit of the outline made another group the next one", async () => {
    // Pages 2 and 4 are inserted around the one entry, on page 3, which is then moved to page 5.
    await env.DB.prepare("DELETE FROM entries").run();
    await entry("e3", 0, 3);
    await env.DB.prepare("UPDATE retake_requests SET inserted_page_ids = ? WHERE id = 'q'").bind(JSON.stringify([`${vol}-p2`, `${vol}-p4`])).run();
    const opened = await shown();
    expect(opened).toEqual({ from: 2, through: 2 });
    await env.DB.prepare("UPDATE entries SET start_page = 5 WHERE id = 'e3'").run();
    expect(await place("e3", undefined, opened)).toEqual({ ok: false, reason: "changed" });
    expect(await rows("SELECT start_page FROM entries")).toEqual([{ start_page: 5 }]);
  });

  it("refuses an entry elsewhere, and a request that needs none", async () => {
    await entry("e9", 2, 9);
    expect(await place("e9")).toEqual({ ok: false, reason: "entry_not_at_gap" });
    await env.DB.prepare("UPDATE retake_requests SET stage = 'sent' WHERE id = 'q'").run();
    expect(await place("e1")).toEqual({ ok: false, reason: "not_found" });
  });
});

// @version v0.12.0
