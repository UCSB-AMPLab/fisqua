/**
 * Tests — a retake applied to the cataloguing volume
 *
 * This suite publishes a processed volume a second time and pins what
 * the publication's batch does on the cataloguing side
 * (`app/lib/pages/apply.server.ts`): a replaced page keeps its id, its
 * flags and comments, and shows the new image; an inserted page moves
 * the later pages, the entries (`moveEntries`) and the
 * descriptions' page text; the requests are met, wait for an entry, or
 * go back to be sent again; and an open query follows its page to its new address,
 * except on a replaced page. A query filed while the pages change is moved
 * with the others or refused. It then pins the manifests rebuilt after
 * the batch: every description's, from its cursor, within a budget, at
 * the address it has.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations } from "../helpers/db";
import { createTestDescription } from "../helpers/descriptions";
import { insertRow } from "../helpers/media-pipeline";
import { envCtx } from "../helpers/task-envelope";
import {
  all, askedAbout, DESCRIPTIONS, digestOf, entry, manifestStore, OLD_ROOT, pageText, promoted, publishDeps, query, QUERY_TARGET, readyAgain, request, T, VOLUME, type Again,
} from "../helpers/republish";
import { recordingD1 } from "../helpers/recording-d1";
import { SUFFIX_CHECK } from "../helpers/suffixed-address";
import { racingAfter } from "../helpers/racing-d1";
import { countInvocationQueries } from "../../app/lib/invocation-queries.server";
import { resumePageChanges } from "../../app/lib/pages/apply.server";
import { storedCropSchema, type StoredCrop } from "../../app/lib/decisions/queries/schemas";
import { fileQuery } from "../../app/lib/queries/file.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import * as schema from "../../app/db/schema";
import type { EntryRange, SeenRange } from "../../app/lib/pages/entry-gap.server";
import { publishVolume } from "../../app/lib/pipeline/publish.server";
import { placeInsertedPages } from "../../app/lib/capture/retake-requests.server";

const publish = (seed: Again) => publishVolume(publishDeps(), { id: seed.tenantId }, { id: seed.userId }, { volumeId: seed.volumeId, runId: seed.runId });
const newRoot = (seed: Again) => (seed.heldManifest as any).items[0].items[0].items[0].body.service[0].id.replace(/\/[^/]+$/, "");
const pagesNow = () => all("SELECT id, position, image_url, width, label FROM volume_pages WHERE volume_id = ? ORDER BY position", VOLUME);
const range = async (id: string) => {
  const [e] = await all("SELECT start_page, start_y, end_page, end_y FROM entries WHERE id = ?", id);
  return [[e.start_page, e.start_y], e.end_page === null ? null : [e.end_page, e.end_y]];
};
const requestNow = async (id: string) => (await all("SELECT state, stage, inserted_page_ids, closed_by FROM retake_requests WHERE id = ?", id))[0];
const seen = (r: SeenRange) => JSON.stringify(r);

/** The volume's delivery came from a scanner. */
const scanned = async () => {
  await insertRow("capture_scanners", { id: "s-1", tenant_id: T, name: "rig", token_sha256: "0".repeat(64), token_created_at: 1, created_at: 1, updated_at: 1 });
  await env.DB.prepare("UPDATE capture_deliveries SET route = 'link', scanner_id = 's-1', contract_minor = 9").run();
};

const store = manifestStore();
const resume = (budget: number) =>
  resumePageChanges({ db: drizzle(env.DB), destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), now: () => Date.now() }, { budget });

beforeAll(async () => {
  await applyMigrations();
});

describe("a volume added to its project by an address with a fragment", () => {
  it("is published again, and one that shows another manifest is refused", async () => {
    let seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await env.DB.prepare("UPDATE volumes SET manifest_url = manifest_url || '#page=1' WHERE id = ?").bind(VOLUME).run();
    await publish(seed);
    expect((await pagesNow()).map((p) => p.image_url)).toEqual(seed.pageKeys.map((k) => `${newRoot(seed)}/${k}`));
    seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await env.DB.prepare("UPDATE volumes SET manifest_url = 'https://elsewhere.example.org/manifest.json' WHERE id = ?").bind(VOLUME).run();
    await expect(publish(seed)).rejects.toMatchObject({ code: "cataloguing_volume_differs" });
  });

  it("is published again when its description names the manifest with a fragment, and keeps no address before it", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await env.DB.prepare("UPDATE descriptions SET iiif_manifest_url = iiif_manifest_url || '#page=1' WHERE id = ?").bind(seed.descriptionId).run();
    await publish(seed);
    expect(await all("SELECT iiif_manifest_url AS url FROM descriptions WHERE id = ?", seed.descriptionId)).toEqual([{ url: seed.canonicalUrl }]);
    expect(await all("SELECT previous_catalogue_url AS url FROM pipeline_publications WHERE superseded_at IS NULL")).toEqual([{ url: null }]);
  });
});

describe("a replaced page", () => {
  it("keeps its id, flags and comments, and shows the new image; the request is met", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["1", "2#2", "3"] });
    await insertRow("qc_flags", { id: "f-1", tenant_id: T, volume_id: VOLUME, page_id: "p2", reported_by: seed.userId, problem_type: "damaged", description: "x", created_at: 1 });
    await insertRow("comments", { id: "c-1", tenant_id: T, volume_id: VOLUME, page_id: "p2", author_id: seed.userId, text: "x", created_at: 1, updated_at: 1 });
    await request(seed, "r-1", "p2", { kind: "replace", sent_record_id: 2 });
    await request(seed, "r-2", "p3", { kind: "replace", sent_record_id: 3 });
    await scanned();
    await publish(seed);

    const pages = await pagesNow();
    expect(pages.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    expect(pages.map((p) => p.image_url)).toEqual(seed.pageKeys.map((k) => `${newRoot(seed)}/${k}`));
    expect(pages[1].width).toBe(1000);
    expect(await all("SELECT page_id FROM qc_flags UNION ALL SELECT page_id FROM comments")).toEqual([{ page_id: "p2" }, { page_id: "p2" }]);
    expect(await requestNow("r-1")).toMatchObject({ state: "met", closed_by: seed.userId });
    // The unit did not answer this one: it waits to be sent again.
    expect(await all("SELECT state, stage, sent_at, sent_by, sent_delivery_id, sent_record_id, sent_request_id FROM retake_requests WHERE id = 'r-2'")).toEqual([
      { state: "open", stage: "queued", sent_at: null, sent_by: seed.userId, sent_delivery_id: null, sent_record_id: null, sent_request_id: null },
    ]);
    expect(await all("SELECT page_count, pages_revision FROM volumes WHERE id = ?", VOLUME)).toEqual([{ page_count: 3, pages_revision: 1 }]);
    expect(await all("SELECT state FROM volume_page_changes")).toEqual([{ state: "manifests" }]);
  });
});

describe("an inserted page", () => {
  it("moves later pages, entries and page text, and joins the entry chosen", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3", "4"], after: ["1", "2", "9", "3", "4"], ocr: true, requestIds: { 9: "sent-1" } });
    await entry("a", 0, [1, 0], [2, 1]);
    await entry("b", 1, [3, 0], [4, 1]);
    for (const e of ["a", "b"]) {
      await promoted(seed, e);
      await pageText(`d-${e}`, ["old 1", "old 2"], "an-earlier-run");
    }
    await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "a", entry_seen: seen({ startPage: 1, startY: 0, endPage: 2, endY: 1 }), sent_request_id: "sent-1" });
    await publish(seed);

    const pages = await pagesNow();
    expect(pages.map((p) => p.position)).toEqual([1, 2, 3, 4, 5]);
    expect([pages[0].id, pages[1].id, pages[3].id, pages[4].id]).toEqual(["p1", "p2", "p3", "p4"]);
    expect(await range("a")).toEqual([[1, 0], [3, 1]]);
    expect(await range("b")).toEqual([[4, 0], [5, 1]]);
    expect(await requestNow("r-1")).toMatchObject({ state: "met", inserted_page_ids: JSON.stringify([pages[2].id]) });
    const text = async (d: string) => (await all("SELECT page_seq, text FROM ocr_pages WHERE description_id = ? ORDER BY page_seq", d)).map((r) => [r.page_seq, r.text]);
    expect(await text("d-a")).toEqual([1, 2, 3].map((n) => [n, `Page text ${seed.pageKeys[n - 1]}`]));
    expect(await text("d-b")).toEqual([4, 5].map((n, i) => [i + 1, `Page text ${seed.pageKeys[n - 1]}`]));
  });

  it("leaves a transcript brought in by hand as it is", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"], ocr: true });
    await entry("a", 0, [1, 0], [2, 1]);
    await promoted(seed, "a");
    await pageText("d-a", ["by hand"], null);
    await publish(seed);
    expect(await all("SELECT text FROM ocr_pages WHERE description_id = 'd-a'")).toEqual([{ text: "by hand" }]);
  });

  it("stays outside any entry when the one chosen was edited since, and joins the entry given later", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3", "4"], after: ["1", "2", "9", "3", "4"], requestIds: { 9: "sent-1" } });
    await entry("a", 0, [1, 0], null);
    await entry("b", 1, [3, 0], null);
    await promoted(seed, "a");
    await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "a", entry_seen: seen({ startPage: 1, startY: 0.5, endPage: null, endY: null }), sent_request_id: "sent-1" });
    await publish(seed);

    const inserted = (await pagesNow())[2].id;
    expect(await requestNow("r-1")).toMatchObject({ state: "open", stage: "needs_entry", inserted_page_ids: JSON.stringify([inserted]) });
    // Entry a had no end and would reach over the page; it is given the one it had.
    expect(await range("a")).toEqual([[1, 0], [2, 1]]);
    expect(await range("b")).toEqual([[4, 0], null]);

    const deps = { db: drizzle(env.DB), now: () => 50, newId: () => crypto.randomUUID() };
    expect(await placeInsertedPages(deps, { id: T }, { id: seed.userId }, { requestId: "r-1", entryId: "b", pagesRevision: 1, from: 3, through: 3 })).toEqual({ ok: true });
    expect(await range("b")).toEqual([[3, 0], null]);
    expect(await requestNow("r-1")).toMatchObject({ state: "met" });
    expect(await all("SELECT pages_revision FROM volumes WHERE id = ?", VOLUME)).toEqual([{ pages_revision: 2 }]);
  });

  it("stays outside any entry when the one chosen reaches further since, by the entry after it, and joins it where that is not known", async () => {
    const to = async (lastPage: number | undefined) => {
      const seed = await readyAgain({ before: ["1", "2", "3", "4", "5", "6", "7"], after: ["1", "2", "9", "3", "4", "5", "6", "7"], requestIds: { 9: "sent-1" } });
      // The middle entry reached page 5 when it was chosen; the last one has been moved from page 6 to page 7 since.
      await entry("first", 0, [1, 0], null);
      await entry("middle", 1, [3, 0], null);
      await entry("last", 2, [7, 0], null);
      const kept = { startPage: 3, startY: 0, endPage: null, endY: null, ...(lastPage === undefined ? {} : { lastPage }) };
      await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "middle", entry_seen: seen(kept), sent_request_id: "sent-1" });
      await publish(seed);
      return [await requestNow("r-1"), await range("middle")];
    };
    expect(await to(5)).toEqual([expect.objectContaining({ state: "open", stage: "needs_entry" }), [[4, 0], null]]);
    expect(await to(6)).toEqual([expect.objectContaining({ state: "met" }), [[3, 0], null]]);
    // A request saved without the last page is compared by the stored range alone.
    expect(await to(undefined)).toEqual([expect.objectContaining({ state: "met" }), [[3, 0], null]]);
  });

  it("stays outside any entry when the one chosen reaches further down its last page since, and joins it where the height is not known", async () => {
    const to = async (lastY: number | undefined) => {
      const seed = await readyAgain({ before: ["1", "2", "3", "4", "5", "6", "7"], after: ["1", "2", "9", "3", "4", "5", "6", "7"], requestIds: { 9: "sent-1" } });
      // The last entry has been moved from a quarter down page 6 to three quarters down it.
      await entry("first", 0, [1, 0], null);
      await entry("middle", 1, [3, 0], null);
      await entry("last", 2, [6, 0.75], null);
      const kept = { startPage: 3, startY: 0, endPage: null, endY: null, lastPage: 6, ...(lastY === undefined ? {} : { lastY }) };
      await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "middle", entry_seen: seen(kept), sent_request_id: "sent-1" });
      await publish(seed);
      return [await requestNow("r-1"), await range("middle")];
    };
    expect(await to(0.25)).toEqual([expect.objectContaining({ state: "open", stage: "needs_entry" }), [[4, 0], null]]);
    expect(await to(0.75)).toEqual([expect.objectContaining({ state: "met" }), [[3, 0], null]]);
    expect(await to(undefined)).toEqual([expect.objectContaining({ state: "met" }), [[3, 0], null]]);
  });

  it("moves the end kept with a request that stays open, with the entry or without it", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3", "4"], after: ["9", "1", "2", "3", "4"] });
    await entry("a", 0, [1, 0], null);
    await entry("b", 1, [3, 0], null);
    const open = (id: string, entrySeen: SeenRange) => request(seed, id, "p2", { kind: "insert", stage: "queued", gap_after: 2, entry_id: "b", entry_seen: seen(entrySeen) });
    const b = { startPage: 3, startY: 0, endPage: null, endY: null };
    await open("r-same", { ...b, lastPage: 4, lastY: 1 });
    await open("r-changed", { ...b, lastPage: 3, lastY: 0.5 });
    await open("r-page", { ...b, lastPage: 4 });
    await open("r-older", b);
    await publish(seed);
    const kept = Object.fromEntries((await all("SELECT id, entry_seen FROM retake_requests")).map((r) => [r.id, JSON.parse(r.entry_seen)]));
    const now = { ...b, startPage: 4 };
    expect(kept).toEqual({ "r-same": { ...now, lastPage: 5, lastY: 1 }, "r-changed": { ...now, lastPage: 4, lastY: 0.5 }, "r-page": { ...now, lastPage: 5 }, "r-older": now });
  });

  it("stays inside an entry that covers both sides of the gap, and the request is met, though the entry chosen was changed or deleted", async () => {
    // The entry chosen was made longer since: it covers the gap now.
    let seed = await readyAgain({ before: ["1", "2", "3", "4", "5"], after: ["1", "2", "9", "3", "4", "5"], requestIds: { 9: "sent-1" } });
    await entry("a", 0, [1, 0], [4, 1]);
    await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "a", entry_seen: seen({ startPage: 1, startY: 0, endPage: 2, endY: 1 }), sent_request_id: "sent-1" });
    await publish(seed);
    expect(await range("a")).toEqual([[1, 0], [5, 1]]);
    expect(await requestNow("r-1")).toMatchObject({ state: "met", closed_by: seed.userId });

    // The child chosen was deleted since: the entry that held it covers the gap.
    seed = await readyAgain({ before: ["1", "2", "3", "4", "5"], after: ["1", "2", "9", "3", "4", "5"], requestIds: { 9: "sent-1" } });
    await entry("whole", 0, [1, 0], [4, 1]);
    await entry("second", 0, [3, 0], [4, 1], "whole");
    await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: null, entry_seen: seen({ startPage: 1, startY: 0, endPage: 2, endY: 1 }), sent_request_id: "sent-1" });
    await publish(seed);
    expect([await range("whole"), await range("second")]).toEqual([[[1, 0], [5, 1]], [[4, 0], [5, 1]]]);
    expect(await requestNow("r-1")).toMatchObject({ state: "met" });
  });

  it("is given to no entry when no request asked for it and none covers the gap", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["1", "9", "2", "3", "8"] });
    await entry("a", 0, [1, 0], null);
    await entry("b", 1, [2, 0], null);
    await publish(seed);
    // Without an end of their own, a would reach over the first new page and b over the last.
    expect([await range("a"), await range("b")]).toEqual([[[1, 0], [1, 1]], [[3, 0], [4, 1]]]);
  });

  it("joins an entry inside another that has to be extended too, with a second page asked for at the same gap", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3", "4"], after: ["1", "2", "20", "21", "3", "4"], requestIds: { 20: "for-child", 21: "for-b" } });
    await entry("top", 0, [1, 0], [2, 1]);
    await entry("child", 0, [2, 0], [2, 1], "top");
    await entry("b", 1, [3, 0], [4, 1]);
    await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "child", entry_seen: seen({ startPage: 2, startY: 0, endPage: 2, endY: 1 }), sent_request_id: "for-child" });
    await request(seed, "r-2", "p3", { kind: "insert", gap_after: 2, entry_id: "b", entry_seen: seen({ startPage: 3, startY: 0, endPage: 4, endY: 1 }), sent_request_id: "for-b" });
    await publish(seed);
    expect([await range("top"), await range("child"), await range("b")]).toEqual([[[1, 0], [3, 1]], [[2, 0], [3, 1]], [[4, 0], [6, 1]]]);
    for (const id of ["r-1", "r-2"]) expect(await requestNow(id)).toMatchObject({ state: "met" });
  });

  it("joins neither entry when two were asked for at one gap and came in the other order", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3", "4"], after: ["1", "2", "21", "20", "3", "4"], requestIds: { 20: "for-a", 21: "for-b" } });
    await entry("a", 0, [1, 0], [2, 1]);
    await entry("b", 1, [3, 0], [4, 1]);
    await request(seed, "r-a", "p2", { kind: "insert", gap_after: 2, entry_id: "a", entry_seen: seen({ startPage: 1, startY: 0, endPage: 2, endY: 1 }), sent_request_id: "for-a" });
    await request(seed, "r-b", "p3", { kind: "insert", gap_after: 2, entry_id: "b", entry_seen: seen({ startPage: 3, startY: 0, endPage: 4, endY: 1 }), sent_request_id: "for-b" });
    await publish(seed);
    expect([await range("a"), await range("b")]).toEqual([[[1, 0], [2, 1]], [[5, 0], [6, 1]]]);
    for (const id of ["r-a", "r-b"]) expect(await requestNow(id)).toMatchObject({ state: "open", stage: "needs_entry" });
  });

  it("moves the entries for two gaps and an entry holding another", async () => {
    const before = ["1", "2", "3", "4", "5", "6", "7", "8"];
    const after = ["1", "2", "20", "3", "4", "5", "21", "6", "7", "8"];
    const seed = await readyAgain({ before, after, requestIds: { 20: "s-1", 21: "s-2" } });
    const ranges: Record<string, EntryRange & { parent?: string }> = {
      whole: { startPage: 1, startY: 0, endPage: 5, endY: 1 },
      first: { startPage: 1, startY: 0.2, endPage: 2, endY: 0.8, parent: "whole" },
      second: { startPage: 3, startY: 0, endPage: 5, endY: 1, parent: "whole" },
      last: { startPage: 6, startY: 0, endPage: 8, endY: 1 },
    };
    const parentsFirst = Object.entries(ranges);
    for (const [i, [id, r]] of parentsFirst.entries()) await entry(id, i, [r.startPage, r.startY], [r.endPage as number, r.endY as number], r.parent ?? null);
    const ask = (id: string, gap: number, e: string, sent: string) => {
      const { parent: _, ...r } = ranges[e];
      return request(seed, id, "p2", { kind: "insert", gap_after: gap, entry_id: e, entry_seen: seen(r), sent_request_id: sent });
    };
    await ask("r-1", 2, "first", "s-1");
    await ask("r-2", 5, "last", "s-2");
    // Still open: its gap moves with the pages, and the range it keeps is the entry's new one.
    await request(seed, "r-3", "p7", { kind: "insert", gap_after: 7, stage: "queued", entry_id: "last", entry_seen: seen({ startPage: 6, startY: 0, endPage: 8, endY: 1 }) });
    await publish(seed);

    expect(Object.fromEntries(await Promise.all(parentsFirst.map(async ([id]) => [id, await range(id)])))).toEqual({
      whole: [[1, 0], [6, 1]],
      first: [[1, 0.2], [3, 1]],
      second: [[4, 0], [6, 1]],
      last: [[7, 0], [10, 1]],
    });
    expect(await requestNow("r-1")).toMatchObject({ state: "met" });
    expect(await requestNow("r-2")).toMatchObject({ state: "met" });
    expect(await all("SELECT gap_after, json_extract(entry_seen, '$.startPage') AS s, json_extract(entry_seen, '$.endPage') AS e FROM retake_requests WHERE id = 'r-3'")).toEqual([
      { gap_after: 9, s: 7, e: 10 },
    ]);
  });
});

describe("the gap of a request still to be sent", () => {
  const gapOf = async (id: string) => (await all("SELECT gap_after FROM retake_requests WHERE id = ?", id))[0].gap_after;

  it("moves past a page that completes the opening before it", async () => {
    const seed = await readyAgain({ before: ["1", "2/left", "3"], after: ["1", "2/left", "2/right", "3"] });
    await request(seed, "r-1", "p2", { kind: "insert", stage: "queued", gap_after: 2 });
    await request(seed, "r-2", "p3", { kind: "insert", stage: "queued", gap_after: 3 });
    await publish(seed);
    expect(await gapOf("r-1")).toBe(3);
    expect(await gapOf("r-2")).toBe(4);
  });

  it("stays beside the entry chosen for it when a page inserted there joins the other", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3", "4"], after: ["1", "2", "9", "3", "4"], requestIds: { 9: "sent-1" } });
    await entry("a", 0, [1, 0], [2, 1]);
    await entry("b", 1, [3, 0], [4, 1]);
    const a = seen({ startPage: 1, startY: 0, endPage: 2, endY: 1 });
    const b = seen({ startPage: 3, startY: 0, endPage: 4, endY: 1 });
    await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "a", entry_seen: a, sent_request_id: "sent-1" });
    await request(seed, "r-b", "p3", { kind: "insert", stage: "queued", gap_after: 2, entry_id: "b", entry_seen: b });
    await request(seed, "r-a", "p2", { kind: "insert", stage: "queued", gap_after: 2, entry_id: "a", entry_seen: a });
    await publish(seed);
    expect(await range("a")).toEqual([[1, 0], [3, 1]]);
    expect(await range("b")).toEqual([[4, 0], [5, 1]]);
    expect(await gapOf("r-b")).toBe(3);
    // Inside its own entry, on either side of the page that came: the first of the two.
    expect(await gapOf("r-a")).toBe(2);
  });
});

/** What a stored crop holds beside the page it is on. */
const CROP = { region: { x: 1, y: 2, w: 3, h: 4 }, serviceVersion: 3, level: 0, imageSize: { width: 100, height: 200 }, tiles: [{ width: 512, height: 512, scaleFactors: [1, 2] }] };

describe("a query on the volume's images", () => {
  it("follows a page that moved, and stays on the old image of a replaced one", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["9", "1", "2#2", "3"] });
    await entry("a", 0, [3, 0], [3, 1]);
    const url = await promoted(seed, "a");
    const own = url.replace("manifest.json", "canvas/1");
    const crop = (n: number, over: Record<string, unknown> = {}) => ({ ...CROP, label: `Page ${n}`, manifestUrl: seed.canonicalUrl, canvasId: `${OLD_ROOT}/canvas/${n}`, imageServiceId: `${OLD_ROOT}/old-${n}`, ...over });
    // The third is of the promoted description's own manifest, whose canvases are counted from the entry's first page.
    const promotedCrop = crop(3, { manifestUrl: url, canvasId: own });
    const lines = { imageNumber: 3, canvasId: `${OLD_ROOT}/canvas/3`, lines: { from: 1, to: 2 }, text: "x" };
    const evidence = { crops: [crop(1), crop(2), promotedCrop], htr: [lines] };
    for (const c of evidence.crops) storedCropSchema.parse(c);
    await askedAbout(seed);
    await query(seed, "q-open", evidence);
    await query(seed, "q-closed", evidence, "withdrawn");
    await publish(seed);

    const [payload, closed] = (await all("SELECT payload FROM query_tasks ORDER BY task_id DESC")).map((r) => JSON.parse(r.payload));
    const root = newRoot(seed);
    expect(payload.targets).toEqual([QUERY_TARGET]);
    expect(payload.evidence).toEqual({
      crops: [
        { ...crop(1), canvasId: `${root}/canvas/2`, imageServiceId: `${root}/${seed.pageKeys[1]}` },
        crop(2),
        { ...promotedCrop, imageServiceId: `${root}/${seed.pageKeys[3]}` },
      ],
      htr: [{ ...lines, canvasId: `${root}/canvas/4` }],
    });
    expect(closed.evidence).toEqual(evidence);
  });
});

describe("a query filed while the volume's pages change", () => {
  const crop = (seed: Again, root: string, image: string, n: number) => ({ ...CROP, label: "x", manifestUrl: seed.canonicalUrl, canvasId: `${root}/canvas/${n}`, imageServiceId: `${root}/${image}` });

  it("is moved too when it is filed after the publication read the open ones", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["9", "1", "2"] });
    await askedAbout(seed);
    const race = racingAfter((q) => /SELECT q\.task_id, q\.payload FROM query_tasks/.test(q), () => query(seed, "q-late", { crops: [crop(seed, OLD_ROOT, "old-1", 1)] }));
    await publishVolume(publishDeps({ db: drizzle(race.db, { schema }) }), { id: seed.tenantId }, { id: seed.userId }, { volumeId: seed.volumeId, runId: seed.runId });
    expect(race.fired()).toBe(true);
    const cited = JSON.parse((await all("SELECT payload FROM query_tasks"))[0].payload).evidence.crops[0];
    expect(cited).toMatchObject({ canvasId: `${newRoot(seed)}/canvas/2`, imageServiceId: `${newRoot(seed)}/${seed.pageKeys[1]}` });
  });

  it("is refused until the manifests are written again, and when that ended since the filing began", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["9", "1", "2"] });
    await askedAbout(seed);
    await entry("a", 0, [1, 0], [2, 1]);
    const url = await promoted(seed, "a");
    // The manifest published before names the images it shows.
    await (env as any).MANIFESTS_BUCKET.put(seed.canonicalKey, JSON.stringify({ items: [{ service: [{ id: `${OLD_ROOT}/old-1` }] }] }));
    await publish(seed);
    const file = (manifestUrl: string, now: number, evidence?: Record<string, unknown>) =>
      fileQuery(envCtx(null, { kinds: TASK_KINDS, now }), {
        queryKind: "reading", projectId: seed.projectId, origin: { kind: "program", label: "Fisqua (bot)" }, originUserId: seed.userId,
        payload: { targets: [QUERY_TARGET], evidence: evidence ?? { crops: [{ ...crop(seed, newRoot(seed), seed.pageKeys[0], 1), manifestUrl }] } },
        cropCheck: async (crops) => ({ problems: [], crops: crops as StoredCrop[], notes: [] }),
      });
    const began = Date.now();
    for (const at of [seed.canonicalUrl, url]) expect(await file(at, began)).toMatchObject({ ok: false, reason: "images_changing" });
    expect(await all("SELECT task_id FROM query_tasks")).toEqual([]);
    // The lines read on a canvas of the volume are under its images' address, the new one or the one before.
    const lines = (root: string) => ({ htr: [{ imageNumber: 1, canvasId: `${root}/canvas/1`, lines: { from: 1, to: 2 }, text: "x" }] });
    for (const root of [newRoot(seed), OLD_ROOT]) expect(await file(url, began, lines(root)), root).toMatchObject({ ok: false, reason: "images_changing" });
    expect(await file(url, began, lines("https://images.example.test/other"))).toMatchObject({ ok: true });
    // One that cites no image, or the images of something else, is filed.
    expect(await file(url, began, {})).toMatchObject({ ok: true });
    expect(await file("https://images.example.test/other/manifest.json", began)).toMatchObject({ ok: true });

    expect(await resume(300)).toEqual({ done: 1, left: 0 });
    expect(await file(url, began)).toMatchObject({ ok: false, reason: "images_changing" });
    expect(await file(url, Date.now() + 1000)).toMatchObject({ ok: true });
  });
});

describe("a query on a description whose entry is given the page later", () => {
  it("follows its page when the entry's first page moves", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["1", "2", "9", "3"], requestIds: { 9: "sent-1" } });
    await entry("a", 0, [1, 0], [2, 1]);
    await entry("b", 1, [3, 0], [3, 1]);
    const url = await promoted(seed, "b");
    const canvas = (n: number) => url.replace("manifest.json", `canvas/${n}`);
    await askedAbout(seed);
    await query(seed, "q-open", { crops: [storedCropSchema.parse({ ...CROP, label: "x", manifestUrl: url, canvasId: canvas(1), imageServiceId: `${OLD_ROOT}/old-3` })] });
    await request(seed, "r-1", "p2", { kind: "insert", gap_after: 2, entry_id: "b", entry_seen: seen({ startPage: 3, startY: 0.5, endPage: 3, endY: 1 }), sent_request_id: "sent-1" });
    await publish(seed);
    const cited = async () => JSON.parse((await all("SELECT payload FROM query_tasks"))[0].payload).evidence.crops[0];
    expect(await cited()).toMatchObject({ canvasId: canvas(1), imageServiceId: `${newRoot(seed)}/${seed.pageKeys[3]}` });

    expect(await placeInsertedPages({ db: drizzle(env.DB), now: () => 50, newId: () => crypto.randomUUID() }, { id: T }, { id: seed.userId }, { requestId: "r-1", entryId: "b", pagesRevision: 1, from: 3, through: 3 })).toEqual({ ok: true });
    expect(await cited()).toMatchObject({ canvasId: canvas(2), imageServiceId: `${newRoot(seed)}/${seed.pageKeys[3]}` });
  });
});

describe("a volume with nothing to apply", () => {
  it("is published as before when it has no cataloguing volume", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"], catalogued: false });
    await publish(seed);
    expect(await all("SELECT id FROM volume_page_changes")).toEqual([]);
    expect(await all("SELECT image_sha256 FROM pipeline_published_pages l JOIN pipeline_publications p ON p.id = l.publication_id WHERE p.superseded_at IS NULL")).toEqual([
      { image_sha256: digestOf(1, "single", "2") },
    ]);
  });
});

const canvasImages = (m: any) => m.items.map((c: any) => c.items[0].items[0].body.service[0].id);

describe("the manifests after the batch", () => {
  it("are rebuilt for every description, a few at a time, from where the last call stopped", async () => {
    store.objects.clear();
    const n = 30;
    const before = Array.from({ length: n }, (_, i) => String(i + 1));
    const seed = await readyAgain({ before, after: ["99", ...before] });
    for (let i = 1; i <= n; i += 1) {
      const id = `e${String(i).padStart(2, "0")}`;
      await entry(id, i - 1, [i, 0], [i, 1]);
      await promoted(seed, id);
    }
    await publish(seed);
    expect(store.objects.size).toBe(0);

    expect(await resume(150)).toEqual({ done: 0, left: 1 });
    const first = store.objects.size;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(n);
    const [{ cursor }] = await all("SELECT cursor FROM volume_page_changes");
    expect(cursor).not.toBeNull();

    let out = { done: 0, left: 1 };
    for (let i = 0; i < 20 && out.done === 0; i += 1) out = await resume(300);
    expect(out).toEqual({ done: 1, left: 0 });
    expect(store.objects.size).toBe(n);
    for (let i = 1; i <= n; i += 1) {
      const m = store.objects.get(`iiif/co-test-e${String(i).padStart(2, "0")}/manifest.json`);
      expect(canvasImages(m)).toEqual([`${newRoot(seed)}/${seed.pageKeys[i]}`]);
    }
    expect(await all("SELECT description_id FROM pending_manifests")).toEqual([]);
    expect(await all("SELECT COUNT(*) AS n FROM descriptions WHERE manifest_pending = 1")).toEqual([{ n: 0 }]);
    expect(await resume(300)).toEqual({ done: 0, left: 0 });
  });

  it("stay at a suffixed address of the description's own code, with their ids under it", async () => {
    store.objects.clear();
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await entry("a", 0, [1, 0], [1, 1]);
    const url = (await promoted(seed, "a")).replace("co-test-a", "co-test-a--2");
    await env.DB.prepare("UPDATE descriptions SET iiif_manifest_url = ? WHERE id = 'd-a'").bind(url).run();
    await publish(seed);
    expect(await resume(300)).toEqual({ done: 1, left: 0 });
    expect([...store.objects.keys()]).toEqual(["iiif/co-test-a--2/manifest.json"]);
    const m = store.objects.get("iiif/co-test-a--2/manifest.json") as any;
    expect(m.id).toBe(url);
    expect(m.items[0].id).toBe(url.replace("manifest.json", "canvas/1"));
    expect(await all("SELECT iiif_manifest_url AS url FROM descriptions WHERE id = 'd-a'")).toEqual([{ url }]);
  });

  it("leave the manifest of a description whose code is the suffixed one, and go to the address made from the code", async () => {
    store.objects.clear();
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await entry("a", 0, [1, 0], [1, 1]);
    const url = await promoted(seed, "a");
    const theirs = url.replace("co-test-a", "co-test-a--2");
    await createTestDescription({ id: "d-other", tenantId: T, repositoryId: seed.repositoryId, descriptionLevel: "item", referenceCode: "co-test-a--2", title: "Other" });
    await env.DB.prepare("UPDATE descriptions SET iiif_manifest_url = ? WHERE id IN ('d-a', 'd-other')").bind(theirs).run();
    await publish(seed);
    expect(await resume(300)).toEqual({ done: 1, left: 0 });
    expect([...store.objects.keys()]).toEqual(["iiif/co-test-a/manifest.json"]);
    expect((store.objects.get("iiif/co-test-a/manifest.json") as any).id).toBe(url);
    expect(await all("SELECT id, iiif_manifest_url AS url FROM descriptions WHERE id IN ('d-a', 'd-other') ORDER BY id")).toEqual([{ id: "d-a", url }, { id: "d-other", url: theirs }]);
  });

  it("take no read more for ordinary addresses", async () => {
    store.objects.clear();
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await entry("a", 0, [1, 0], [1, 1]);
    await promoted(seed, "a");
    await publish(seed);
    const recorded = recordingD1();
    expect(await resumePageChanges({ db: drizzle(recorded.db), destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), now: () => Date.now() }, { budget: 300 })).toEqual({ done: 1, left: 0 });
    expect(recorded.statements.filter((s) => SUFFIX_CHECK.test(s.sql))).toEqual([]);
  });

  it("are rebuilt again when a page is placed just before the last call marks the change done", async () => {
    store.objects.clear();
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "9", "2"], requestIds: { 9: "sent-1" } });
    await entry("a", 0, [1, 0], [1, 1]);
    await promoted(seed, "a");
    await request(seed, "r-1", "p1", { kind: "insert", gap_after: 1, entry_id: "a", entry_seen: seen({ startPage: 1, startY: 0.5, endPage: 1, endY: 1 }), sent_request_id: "sent-1" });
    await publish(seed);
    let placed = false;
    const d1 = new Proxy(env.DB, {
      get(target, prop) {
        if (prop !== "prepare") return typeof (target as any)[prop] === "function" ? (target as any)[prop].bind(target) : (target as any)[prop];
        return (q: string) => {
          if (placed || !/UPDATE volume_page_changes SET state = 'done'/.test(q)) return target.prepare(q);
          placed = true;
          const place = async () =>
            expect(await placeInsertedPages({ db: drizzle(env.DB), now: () => 50, newId: () => crypto.randomUUID() }, { id: T }, { id: seed.userId }, { requestId: "r-1", entryId: "a", pagesRevision: 1, from: 2, through: 2 })).toEqual({ ok: true });
          return { bind: (...v: unknown[]) => ({ run: async () => { await place(); return target.prepare(q).bind(...v).run(); } }) };
        };
      },
    }) as unknown as D1Database;
    const racing = await resumePageChanges({ db: drizzle(d1), destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), now: () => Date.now() }, { budget: 300 });
    expect(placed).toBe(true);
    expect(racing).toEqual({ done: 0, left: 1 });
    expect(await resume(300)).toEqual({ done: 1, left: 0 });
    expect(canvasImages(store.objects.get("iiif/co-test-a/manifest.json"))).toHaveLength(2);
  });

  /** A change that stopped after its first descriptions, with a page of the first one still to be placed. */
  const underWay = async () => {
    store.objects.clear();
    const seed = await readyAgain({ before: Array.from({ length: 25 }, (_, i) => String(i + 1)), after: ["1", "99", ...Array.from({ length: 24 }, (_, i) => String(i + 2))], requestIds: { 99: "sent-1" } });
    for (let i = 1; i <= 25; i += 1) {
      const id = `e${String(i).padStart(2, "0")}`;
      await entry(id, i - 1, [i, 0], [i, 1]);
      await promoted(seed, id);
    }
    await request(seed, "r-1", "p1", { kind: "insert", gap_after: 1, entry_id: "e01", entry_seen: seen({ startPage: 1, startY: 0.5, endPage: 1, endY: 1 }), sent_request_id: "sent-1" });
    await publish(seed);
    expect(await resume(60)).toEqual({ done: 0, left: 1 });
    expect(await all("SELECT cursor FROM volume_page_changes")).toEqual([{ cursor: "d-e20" }]);
    return async () =>
      expect(await placeInsertedPages({ db: drizzle(env.DB), now: () => 50, newId: () => crypto.randomUUID() }, { id: T }, { id: seed.userId }, { requestId: "r-1", entryId: "e01", pagesRevision: 1, from: 2, through: 2 })).toEqual({ ok: true });
  };

  it.each([
    ["once the changes under way are read", /FROM volume_page_changes c\s+JOIN pipeline_publications/],
    ["once the volume's revision is read", /^SELECT (w\.)?pages_revision/],
  ])("start over when a page is placed %s", async (_, pattern) => {
    const place = await underWay();
    const race = racingAfter((q) => pattern.test(q), async () => { await place(); });
    await resumePageChanges({ db: drizzle(race.db), destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), now: () => Date.now() }, { budget: 100 });
    expect(race.fired()).toBe(true);
    let out = { done: 0, left: 1 };
    for (let i = 0; i < 20 && out.done === 0; i += 1) out = await resume(300);
    expect(out).toEqual({ done: 1, left: 0 });
    expect(canvasImages(store.objects.get("iiif/co-test-e01/manifest.json"))).toHaveLength(2);
  });

  it("leave the invocation within D1's limit when 400 are waiting and the sweep has spent 380 statements", async () => {
    store.objects.clear();
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await publish(seed);
    const body = JSON.stringify({ items: [{ id: "x" }] });
    const ids = Array.from({ length: 400 }, (_, i) => `e${String(i).padStart(3, "0")}`);
    const statements = ids.flatMap((id, i) => [
      env.DB.prepare("INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, iiif_manifest_url, manifest_pending, created_at, updated_at) VALUES (?, ?, ?, 'item', ?, 'x', ?, 1, 1, 1)")
        .bind(`d-${id}`, T, seed.repositoryId, `co-test-${id}`, `${DESCRIPTIONS.manifestBaseUrl}/iiif/co-test-${id}/manifest.json`),
      env.DB.prepare("INSERT INTO entries (id, tenant_id, volume_id, position, start_page, end_page, end_y, type, title, description_status, promoted_description_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, 1, 'item', 'x', 'promoted', ?, 1, 1)")
        .bind(id, T, VOLUME, i, `d-${id}`),
      env.DB.prepare("INSERT INTO pending_manifests (tenant_id, description_id, endpoint, bucket, key_prefix, base_url, object_key, body, attempt_seq, revision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'r', 1)")
        .bind(T, `d-${id}`, DESCRIPTIONS.endpoint, DESCRIPTIONS.bucket, DESCRIPTIONS.keyPrefix, DESCRIPTIONS.manifestBaseUrl, `iiif/co-test-${id}/manifest.json`, body),
    ]);
    for (let i = 0; i < statements.length; i += 80) await env.DB.batch(statements.slice(i, i + 80));
    await env.DB.prepare("UPDATE volume_page_changes SET cursor = 'd-e399'").run();

    const counter = countInvocationQueries(env.DB);
    for (let i = 0; i < 380; i += 1) counter.d1.prepare("SELECT 1");
    const out = await resumePageChanges(
      { db: drizzle(counter.d1), destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), now: () => Date.now() },
      { budget: Math.min(600, counter.left()) },
    );
    expect(out).toEqual({ done: 0, left: 1 });
    expect(store.objects.size).toBeGreaterThan(40);
    expect(counter.used()).toBeLessThanOrEqual(380 + 600);
    let last = out;
    for (let i = 0; i < 20 && last.done === 0; i += 1) last = await resume(600);
    expect(last).toEqual({ done: 1, left: 0 });
    expect(store.objects.size).toBe(400);
  }, 60_000);

  it("stay to be written while storage refuses them", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await entry("a", 0, [1, 0], [1, 1]);
    await promoted(seed, "a");
    await publish(seed);
    store.fail.on = true;
    expect(await resume(300)).toEqual({ done: 0, left: 1 });
    store.fail.on = false;
    expect(await resume(300)).toEqual({ done: 1, left: 0 });
  });
});

describe("a large volume", () => {
  it("of 1,200 pages, 400 entries with page text and 40 answered requests stays within D1's limits, its manifests included", async () => {
    store.objects.clear();
    const before = Array.from({ length: 1200 }, (_, i) => String(i + 1));
    // Twenty pages missing after every thirtieth page, and twenty retaken.
    const gaps = Array.from({ length: 20 }, (_, i) => (i + 1) * 30);
    const retaken = new Set(Array.from({ length: 20 }, (_, i) => (i + 1) * 30 - 10));
    const after = before.flatMap((p) => [retaken.has(Number(p)) ? `${p}#2` : p, ...(gaps.includes(Number(p)) ? [String(5000 + Number(p))] : [])]);
    const seed = await readyAgain({ before, after, ocr: true, requestIds: Object.fromEntries(gaps.map((g) => [5000 + g, `sent-${g}`])) });
    const batched = async (list: D1PreparedStatement[]) => { for (let i = 0; i < list.length; i += 80) await env.DB.batch(list.slice(i, i + 80)); };
    const ids = Array.from({ length: 400 }, (_, i) => `e${i}`);
    const url = (i: number) => `${DESCRIPTIONS.manifestBaseUrl}/iiif/co-test-e${i}/manifest.json`;
    await batched(ids.flatMap((id, i) => [
      env.DB.prepare("INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, iiif_manifest_url, created_at, updated_at) VALUES (?, ?, ?, 'item', ?, 'x', ?, 1, 1)")
        .bind(`d-${id}`, T, seed.repositoryId, `co-test-${id}`, url(i)),
      // Half of the entries have no end of their own.
      env.DB.prepare("INSERT INTO entries (id, tenant_id, volume_id, position, start_page, end_page, end_y, type, title, description_status, promoted_description_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'item', 'x', 'promoted', ?, 1, 1)")
        .bind(id, T, VOLUME, i, i * 3 + 1, i % 2 ? null : i * 3 + 3, i % 2 ? null : 1, `d-${id}`),
      env.DB.prepare("INSERT INTO ocr_pages (id, tenant_id, description_id, page_seq, text, run_id, created_at) VALUES (?, ?, ?, 1, 'old', 'an-earlier-run', 1)").bind(`o-${id}`, T, `d-${id}`),
    ]));
    for (const g of gaps) {
      const i = g / 3 - 1;
      await request(seed, `r-${g}`, `p${g}`, {
        kind: "insert", gap_after: g, entry_id: ids[i], sent_request_id: `sent-${g}`,
        entry_seen: seen({ startPage: i * 3 + 1, startY: 0, endPage: i % 2 ? null : i * 3 + 3, endY: i % 2 ? null : 1 }),
      });
    }
    for (const p of retaken) await request(seed, `r-${p}`, `p${p}`, { kind: "replace", sent_record_id: p });

    const prepared: string[] = [];
    let most = 0;
    let params = 0;
    const counted = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (q: string) => {
            prepared.push(q);
            const stmt = target.prepare(q);
            return new Proxy(stmt, {
              get(s, p) {
                if (p === "bind") return (...v: unknown[]) => { params = Math.max(params, v.length); return s.bind(...v); };
                const f = (s as any)[p];
                return typeof f === "function" ? f.bind(s) : f;
              },
            });
          };
        }
        if (prop === "batch") return (s: D1PreparedStatement[]) => { most = Math.max(most, s.length); return target.batch(s); };
        const f = (target as any)[prop];
        return typeof f === "function" ? f.bind(target) : f;
      },
    });
    await publishVolume(publishDeps({ db: drizzle(counted) as any }), { id: T }, { id: seed.userId }, { volumeId: seed.volumeId, runId: seed.runId });
    // The page text is staged a few rows a statement; everything else is a fixed number.
    expect(prepared.filter((q) => !/into "ocr_pages_staging"/.test(q)).length).toBeLessThan(80);
    expect(prepared.length).toBeLessThan(250);
    expect(most).toBeLessThan(60);
    expect(params).toBeLessThanOrEqual(100);
    expect(Math.max(...prepared.map((q) => q.length))).toBeLessThan(100_000);
    expect(await all("SELECT MAX(position) AS m, COUNT(DISTINCT position) AS n FROM volume_pages WHERE volume_id = ?", VOLUME)).toEqual([{ m: 1220, n: 1220 }]);
    expect(await all("SELECT state, COUNT(*) AS n FROM retake_requests GROUP BY state")).toEqual([{ state: "met", n: 40 }]);
    // The entry before the last gap took the page; the ones after it moved by twenty.
    expect(await range("e198")).toEqual([[595 + 19, 0], [597 + 19, 1]]);
    expect(await range("e199")).toEqual([[598 + 19, 0], null]);
    expect(await range("e200")).toEqual([[601 + 20, 0], [603 + 20, 1]]);
    expect(await all("SELECT COUNT(*) AS n FROM ocr_pages WHERE description_id = 'd-e199'")).toEqual([{ n: 4 }]);

    // The manifests, in as many calls as it takes, none past its budget.
    let calls = 0;
    let out = { done: 0, left: 1 };
    while (out.done === 0 && calls < 40) {
      prepared.length = 0;
      out = await resumePageChanges({ db: drizzle(counted), destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), now: () => Date.now() }, { budget: 600 });
      expect(prepared.length).toBeLessThanOrEqual(600);
      expect(Math.max(...prepared.map((q) => q.length))).toBeLessThan(100_000);
      calls += 1;
    }
    expect(out).toEqual({ done: 1, left: 0 });
    expect(store.objects.size).toBe(400);
    expect(params).toBeLessThanOrEqual(100);
    expect(canvasImages(store.objects.get("iiif/co-test-e199/manifest.json"))).toHaveLength(4);
  }, 60_000);
});

// @version v0.12.0
