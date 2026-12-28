/**
 * Tests — where an entry ends
 *
 * This suite pins the last page an entry reaches when its row has no end
 * (`app/lib/pages/entry-ends.ts`), and that every reader of it agrees:
 * the rule in SQL, the manifests planned and rebuilt when descriptions
 * are created, the manifests and page text rebuilt after a page change,
 * the description screen, the segmentation screen and the Create
 * descriptions page.
 *
 * The outline used throughout is three top-level entries at pages 1, 4
 * and 9 of 12, the last one starting halfway down its page, so they
 * reach pages 1 to 3, 4 to 9 and 9 to 12.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedProject } from "../helpers/project-volumes";
import { codesFor, seedPromotionVolume, TEST_TARGET, type PromotionVolume } from "../helpers/promotion";
import { all, DESCRIPTIONS, entry, manifestStore, pageText, promoted, publishDeps, readyAgain, T, VOLUME } from "../helpers/republish";
import { isBatchGuardError } from "../../app/lib/batch-guard.server";
import { loadDescriptionEntry } from "../../app/lib/description.server";
import { END_OF_VOLUME, lastPages, outlineEnds, type OutlineEntry } from "../../app/lib/pages/entry-ends";
import { entryEndsSql, readEntryEnds } from "../../app/lib/pages/entry-ends.server";
import { resumePageChanges } from "../../app/lib/pages/apply.server";
import { publishVolume } from "../../app/lib/pipeline/publish.server";
import { composeDescriptionCreation, ENTRIES_CHANGED, entryFingerprint, planDescriptionCreation, writePendingManifests } from "../../app/lib/promote/promote.server";
import { entries as entriesTable } from "../../app/db/schema";
import { eq, sql } from "drizzle-orm";
import { computePageRanges } from "../../app/components/outline/outline-panel";
import { boundaryReducer, createInitialState } from "../../app/lib/boundary-reducer";
import type { Entry } from "../../app/lib/boundary-types";

const db = () => drizzle(env.DB);
const e = (id: string, position: number, startPage: number, startY = 0, endPage: number | null = null, parentId: string | null = null): OutlineEntry => ({
  id, parentId, position, startPage, startY, endPage,
});

beforeAll(applyMigrations);

describe("the last page of an entry", () => {
  it("is the page before the next entry, or that entry's own page when it starts part of the way down", () => {
    expect([...lastPages([e("a", 0, 1), e("b", 1, 4), e("c", 2, 9, 0.5)], 12)]).toEqual([["a", 3], ["b", 9], ["c", 12]]);
  });

  it("is the end of the parent for a last child without one", () => {
    const rows = [e("a", 0, 1), e("a1", 0, 1, 0, null, "a"), e("a2", 1, 2, 0, null, "a"), e("b", 1, 5, 0, 8), e("b1", 0, 6, 0, null, "b"), e("c", 2, 9)];
    expect(Object.fromEntries(lastPages(rows, 12))).toEqual({ a: 4, a1: 1, a2: 4, b: 8, b1: 8, c: 12 });
  });

  it("is never before the entry's own start", () => {
    expect(lastPages([e("a", 0, 4, 0.2), e("b", 1, 4)], 9).get("a")).toBe(4);
  });

  it("is reached down to where the next entry starts, or to its bottom, and an entry's own end keeps its height", () => {
    const rows = [
      e("a", 0, 1), e("a1", 0, 1, 0, null, "a"), e("a2", 1, 2, 0.5, null, "a"),
      { ...e("b", 1, 4, 0.25, 6), endY: 0.4 }, e("b1", 0, 5, 0, null, "b"), e("c", 2, 7, 0, 8), e("d", 3, 9),
    ];
    expect(Object.fromEntries(outlineEnds(rows, 12).map(({ row, end, endY }) => [row.id, [end, endY]]))).toEqual({
      a: [4, 0.25], a1: [2, 0.5], a2: [4, 0.25], b: [6, 0.4], b1: [6, 0.4], c: [8, 1], d: [12, 1],
    });
  });

  it("is the same in SQL, for outlines of every kind", async () => {
    await readyAgain({ before: ["1"], after: ["1"] });
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 6; round += 1) {
      await env.DB.prepare("DELETE FROM entries").run();
      const ids: string[] = [];
      for (let i = 0; i < 24; i += 1) {
        const start = 1 + pick(40);
        const id = `n${String(pick(1000)).padStart(3, "0")}-${i}`;
        await entry(id, pick(8), [start, pick(2) / 2], pick(3) === 0 ? [start + pick(5), 1] : null, ids.length > 3 && pick(2) ? ids[pick(ids.length)] : null);
        ids.push(id);
      }
      const inSql = await db().all<{ id: string; end_page: number }>(sql`SELECT * FROM ${entryEndsSql(T, VOLUME)}`);
      expect(inSql).toHaveLength(ids.length);
      expect(Object.fromEntries(inSql.map((r) => [r.id, Number(r.end_page)]))).toEqual(Object.fromEntries(await readEntryEnds(db(), T, VOLUME)));
    }
  });
});

describe("descriptions created from entries without an end", () => {
  let v: PromotionVolume;
  let userId: string;
  const ids = ["e1", "e2", "e3"];
  const plan = (chosen: Parameters<typeof planDescriptionCreation>[1]["entries"] = codesFor(ids)) =>
    planDescriptionCreation(db(), { tenantId: DEFAULT_TEST_TENANT_ID, volumeId: v.volumeId, entries: chosen, standard: "isadg", destination: TEST_TARGET, userId });
  const canvases = (m: any): number[] => m.items.map((c: any) => Number(c.items[0].items[0].body.service[0].id.split("/").pop()));

  beforeEach(async () => {
    await cleanDatabase();
    userId = (await createTestUser()).id;
    // Twelve pages.
    v = await seedPromotionVolume({ projectId: await seedProject(userId), count: 11 });
    await env.DB.batch(
      [[1, 0], [4, 0], [9, 0.5]].map(([page, y], i) =>
        env.DB.prepare("UPDATE entries SET id = ?, start_page = ?, start_y = ?, end_page = NULL WHERE id = ?").bind(ids[i], page, y, v.entryIds[i]),
      ),
    );
    await env.DB.prepare("DELETE FROM entries WHERE id NOT IN ('e1', 'e2', 'e3')").run();
    await env.DB.prepare("UPDATE volumes SET page_count = 12").run();
  });

  it("show every page of the entry, as planned and as rebuilt", async () => {
    const p = await plan();
    const wanted = [[1, 2, 3], [4, 5, 6, 7, 8, 9], [9, 10, 11, 12]];
    expect(p.errors).toEqual([]);
    expect(p.rows.map((r) => canvases(r.manifest))).toEqual(wanted);
    await db().batch(composeDescriptionCreation(db(), p, { userId }) as any);
    // A description under another code has its manifest rebuilt from the stored rows.
    await env.DB.prepare("UPDATE descriptions SET reference_code = reference_code || '-x' WHERE parent_id = ?").bind(v.parentId).run();
    const store = manifestStore();
    await writePendingManifests(db(), { tenantId: DEFAULT_TEST_TENANT_ID, writer: store.writer, destination: TEST_TARGET, descriptionIds: p.rows.map((r) => r.descriptionId), userId });
    expect(p.rows.map((r) => canvases(store.objects.get(`iiif/${r.referenceCode}-x/manifest.json`)))).toEqual(wanted);
  });

  it("are refused as an edited entry is when the next entry's start moved since they were submitted", async () => {
    const [row] = await db().select().from(entriesTable).where(eq(entriesTable.id, "e1"));
    const fingerprint = await entryFingerprint(row, 3);
    const one = [{ ...codesFor(["e1"])[0], updatedAt: row.updatedAt, fingerprint }];
    expect((await plan(one)).errors).toEqual([]);
    await env.DB.prepare("UPDATE entries SET start_page = 6 WHERE id = 'e2'").run();
    expect((await plan(one)).errors).toEqual([{ entryId: "e1", problem: "changed" }]);
  });

  it("are not written when the next entry's start moved after the plan read it", async () => {
    const p = await plan(codesFor(["e1"]));
    await env.DB.prepare("UPDATE entries SET start_page = 6 WHERE id = 'e2'").run();
    const err = await db().batch(composeDescriptionCreation(db(), p, { userId }) as any).catch((x) => x);
    expect(isBatchGuardError(err, ENTRIES_CHANGED)).toBe(true);
  });

  it("have the same pages on the description screen", async () => {
    expect(await Promise.all(ids.map(async (id) => (await loadDescriptionEntry(db(), id)).lastPage))).toEqual([3, 9, 12]);
  });

  it("run to the end of the volume when no entry follows", async () => {
    expect((await readEntryEnds(db(), DEFAULT_TEST_TENANT_ID, v.volumeId)).get("e3")).toBe(END_OF_VOLUME);
  });
});

describe("the segmentation screen", () => {
  const outline = (rows: OutlineEntry[]) => rows as unknown as Entry[];
  const rows = [e("a", 0, 1), e("b", 1, 4), e("c", 2, 9, 0.5)];
  const nbsp = "\u00A0";

  it("shows the pages the entries reach", () => {
    const shown = Object.fromEntries(computePageRanges(outline([...rows, e("b1", 0, 4, 0.2, null, "b"), e("b2", 1, 6, 0.5, null, "b"), e("d", 3, 9, 0.7)]), 12));
    expect(shown).toEqual({
      a: `img${nbsp}1\u20133`, b: `img${nbsp}4\u20139`, b1: `img${nbsp}4\u20136`, b2: `img${nbsp}6\u20139`, c: `img${nbsp}9`, d: `img${nbsp}9\u201312`,
    });
  });

  it("moves an entry inside another as far as the other reaches, above the next one", () => {
    const state = createInitialState(outline([...rows, e("b1", 0, 4, 0.2, null, "b"), e("b11", 0, 5, 0, null, "b1")]));
    const startOf = (entryId: string, startPage: number, toY: number) => {
      const row = boundaryReducer(state, { type: "MOVE_BOUNDARY", entryId, startPage, toY }).entries.find((x) => x.id === entryId)!;
      return [row.startPage, row.startY];
    };
    expect(startOf("b1", 9, 0.2)).toEqual([9, 0.2]);
    expect(startOf("b1", 9, 0.8)).toEqual([4, 0.2]);
    expect(startOf("b1", 10, 0)).toEqual([4, 0.2]);
    // One further in ends with its parents.
    expect(startOf("b11", 9, 0.2)).toEqual([9, 0.2]);
    expect(startOf("b11", 9, 0.8)).toEqual([5, 0]);
    expect(startOf("b11", 12, 0)).toEqual([5, 0]);
  });
});

describe("a page change on entries without an end", () => {
  it("copies the text and rebuilds the manifest of every page they reach", async () => {
    const before = Array.from({ length: 12 }, (_, i) => String(i + 1));
    const seed = await readyAgain({ before, after: before.map((p) => (p === "2" ? "2#2" : p)), ocr: true });
    await entry("a", 0, [1, 0], null);
    await entry("b", 1, [4, 0], null);
    await entry("c", 2, [9, 0.5], null);
    for (const id of ["a", "b", "c"]) {
      await promoted(seed, id);
      await pageText(`d-${id}`, ["old"], "an-earlier-run");
    }
    await publishVolume(publishDeps(), { id: T }, { id: seed.userId }, { volumeId: seed.volumeId, runId: seed.runId });
    const keys = (from: number, to: number) => seed.pageKeys.slice(from - 1, to);
    const wanted: Array<[string, string[]]> = [["a", keys(1, 3)], ["b", keys(4, 9)], ["c", keys(9, 12)]];
    for (const [id, pages] of wanted) {
      expect((await all("SELECT page_seq, text FROM ocr_pages WHERE description_id = ? ORDER BY page_seq", `d-${id}`)).map((r) => [r.page_seq, r.text])).toEqual(
        pages.map((k, i) => [i + 1, `Page text ${k}`]),
      );
    }
    const store = manifestStore();
    await resumePageChanges({ db: db(), destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), now: () => Date.now() }, { budget: 500 });
    for (const [id, pages] of wanted) {
      expect(store.objects.get(`iiif/co-test-${id}/manifest.json`).items.map((c: any) => c.items[0].items[0].body.service[0].id.split("/").pop())).toEqual(pages);
    }
  });
});

// @version v0.12.0
