/**
 * Tests — publishing a reopened volume again
 *
 * This suite pins the second publication of a volume, after a retake: it
 * keeps its own page list, names its own delivery and supersedes the first; it is refused when
 * an opening published before is gone or out of order, or when the
 * cataloguing volume is not the one the volume was published to; a
 * publication stopped after the manifest was put, before its final
 * batch, is finished by the sweep with the page change included, or held
 * for a person when the change can no longer be applied; and the sweep
 * then rebuilds the descriptions' manifests and sends the retake
 * requests that waited. The volume's page text changes only in that
 * final batch, from staged rows the sweep also uses, and follows its
 * pages when the run made none; an entry edited while the batch is
 * prepared keeps its edit; and an opening published with one page takes
 * its other page. The change itself is pinned in
 * `tests/volumes/page-apply.test.ts`.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../app/db/schema";
import { applyMigrations } from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { insertRow, wrapD1 } from "../helpers/media-pipeline";
import { all, DESCRIPTIONS, digestOf, entry, manifestStore, pageText, promoted, publishDeps, readyAgain, request, T, VOLUME, type Again } from "../helpers/republish";
import { r2CanonicalManifestStore } from "../../app/lib/pipeline/canonical.server";
import { PUBLICATION_QUERIES, PUBLISH_CLAIM_TTL_MS, publishVolume, publishVolumeAction, PublishRefusal, resolveStalledPublication, resolveStalledPublications, type PublishDeps } from "../../app/lib/pipeline/publish.server";
import { discardStagedPages, stageOcrPages } from "../../app/lib/ocr/ingest.server";
import { countInvocationQueries } from "../../app/lib/invocation-queries.server";
import { runPipelineSweep } from "../../app/lib/pipeline/sweep.server";

const publish = (seed: Again, d: PublishDeps = publishDeps()) =>
  publishVolume(d, { id: seed.tenantId }, { id: seed.userId }, { volumeId: seed.volumeId, runId: seed.runId });

async function refusal(p: Promise<unknown>): Promise<[string, number, unknown]> {
  const e = await p.then(() => null, (err) => err);
  if (!(e instanceof PublishRefusal)) throw e ?? new Error("expected a refusal");
  return [e.code, e.status, e.detail];
}

const store = manifestStore();
const sweep = (now: number, db = drizzle(env.DB)) =>
  runPipelineSweep({
    db,
    reader: { getText: async () => null },
    now,
    workingBucket: "test-working",
    canonicalFor: async () => r2CanonicalManifestStore((env as any).MANIFESTS_BUCKET),
    pageChanges: { destinationFor: async () => ({ ...DESCRIPTIONS, writer: store.writer }), budget: () => 400 },
  });
const standing = () => all("SELECT status, superseded_at IS NULL AS stands, needs_person, error FROM pipeline_publications ORDER BY claimed_at");

beforeAll(async () => {
  await applyMigrations();
});

/** Publishes with a D1 binding that fails the final batch, once the manifest is put. */
async function stopBeforeFinalBatch(seed: Again): Promise<void> {
  let put = false;
  const inner = r2CanonicalManifestStore((env as any).MANIFESTS_BUCKET);
  const d1 = wrapD1(env.DB, {
    batch: () => {
      if (put) throw new Error("connection lost");
    },
  });
  const canonical = { ...inner, head: inner.head.bind(inner), get: inner.get.bind(inner), put: async (...a: Parameters<typeof inner.put>) => { const r = await inner.put(...a); put = true; return r; } };
  expect(await refusal(publish(seed, publishDeps({ db: drizzle(d1, { schema }) as any, canonical })))).toEqual(["publish_incomplete", 503, {}]);
}

/** Saves a newer version of the settings the volume was processed with. */
async function newerSettings(seed: Again): Promise<void> {
  const [old] = await all("SELECT d.* FROM pipeline_recipe_declarations d JOIN pipeline_run_volumes r ON r.declaration_id = d.id WHERE r.id = ?", seed.runVolumeId);
  await insertRow("pipeline_recipe_declarations", { ...old, id: crypto.randomUUID(), version: old.version + 1 });
}

describe("a captured volume", () => {
  /** Lets `change` happen between the checks and the claim. */
  const beforeClaim = (change: () => Promise<unknown>) => {
    let done = false;
    return publishDeps({
      newId: () => crypto.randomUUID(),
      db: drizzle(wrapD1(env.DB, {
        before: async (text) => {
          if (done || !/capture_images|pipeline_published_pages/.test(text)) return;
          done = true;
          await change();
        },
      }), { schema }) as any,
    });
  };

  it("is refused without an accepted check of its last run, whichever moment the check is missing", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    const refusedWithout = async (change: string) => {
      await env.DB.prepare(change).run();
      expect(await refusal(publish(seed))).toEqual(["pages_not_checked", 409, {}]);
    };
    await refusedWithout("UPDATE pipeline_page_checks SET outcome = 'process_again'");
    await refusedWithout("UPDATE pipeline_page_checks SET outcome = NULL, finished_at = NULL, confirmed_by = NULL, confirmed_at = NULL");
    await env.DB.prepare("UPDATE pipeline_page_checks SET outcome = 'accepted', finished_at = 8").run();
    expect(await refusal(publish(seed, beforeClaim(() => env.DB.prepare("DELETE FROM pipeline_page_checks").run())))).toEqual(["pages_not_checked", 409, {}]);
    expect(await standing()).toHaveLength(1);
    await refusedWithout("DELETE FROM pipeline_page_checks");
  });

  it("is refused once its settings changed, before the checks or between them and the claim", async () => {
    let seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    expect(await refusal(publish(seed, beforeClaim(() => newerSettings(seed))))).toEqual(["settings_changed", 409, {}]);
    expect(await refusal(publish(seed))).toEqual(["settings_changed", 409, {}]);
    expect(await standing()).toHaveLength(1);
    seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await publish(seed);
    expect(await standing()).toHaveLength(2);
  });

  it("whose copy was found late is held for a person when its settings have changed since", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await stopBeforeFinalBatch(seed);
    // The copy was judged not made, and settings were saved before it was found.
    await env.DB.prepare("UPDATE pipeline_publications SET status = 'failed', finished_at = 9, error = '{\"class\":\"copy_not_made\"}' WHERE status = 'copying'").run();
    await newerSettings(seed);
    expect(await sweep(Date.now() + PUBLISH_CLAIM_TTL_MS + 1000)).toMatchObject({ publicationsResolved: 0 });
    expect((await standing())[1]).toMatchObject({ status: "failed", needs_person: 1, error: JSON.stringify({ class: "settings_changed_after_copy" }) });
    expect(await all("SELECT state FROM pipeline_volumes WHERE id = ?", seed.volumeId)).toEqual([{ state: "ready" }]);
  });
});

describe("a captured volume whose settings change while it is published", () => {
  it("is not copied to its public address, and can be published once they are as they were", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    let changed = false;
    const puts: string[] = [];
    const inner = r2CanonicalManifestStore((env as any).MANIFESTS_BUCKET);
    const canonical = { head: inner.head.bind(inner), get: inner.get.bind(inner), put: async (...a: Parameters<typeof inner.put>) => { puts.push(a[0]); return inner.put(...a); } };
    const db = drizzle(wrapD1(env.DB, {
      before: async (text) => {
        if (changed || !/"copying_at" = \?/.test(text)) return;
        changed = true;
        await newerSettings(seed);
      },
    }), { schema }) as any;
    expect(await refusal(publish(seed, publishDeps({ newId: () => crypto.randomUUID(), db, canonical })))).toEqual(["settings_changed", 409, {}]);
    expect([changed, puts]).toEqual([true, []]);
    expect((await standing())[1]).toMatchObject({ status: "failed", needs_person: 0, error: JSON.stringify({ class: "settings_changed" }) });
    expect(await all("SELECT state FROM pipeline_volumes WHERE id = ?", seed.volumeId)).toEqual([{ state: "ready" }]);
    await env.DB.prepare("DELETE FROM pipeline_recipe_declarations WHERE version > 1").run();
    await publish(seed);
    expect(await all("SELECT state FROM pipeline_volumes WHERE id = ?", seed.volumeId)).toEqual([{ state: "published" }]);
  });

  it("is held for a person when that, or its check, changes as a late copy is finished", async () => {
    for (const [change, held] of [
      [newerSettings, "settings_changed_after_copy"],
      [() => env.DB.prepare("DELETE FROM pipeline_page_checks").run(), "pages_not_checked_after_copy"],
    ] as const) {
      const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
      await stopBeforeFinalBatch(seed);
      await env.DB.prepare("UPDATE pipeline_publications SET status = 'failed', finished_at = 9, error = '{\"class\":\"copy_not_made\"}' WHERE status = 'copying'").run();
      let changed = false;
      const db = drizzle(wrapD1(env.DB, {
        before: async (text) => {
          if (changed || !/^select "description_id" from "pipeline_volumes"/.test(text)) return;
          changed = true;
          await change(seed);
        },
      }));
      expect(await sweep(Date.now() + PUBLISH_CLAIM_TTL_MS + 1000, db)).toMatchObject({ publicationsResolved: 0 });
      expect(changed).toBe(true);
      expect((await standing())[1]).toMatchObject({ status: "failed", needs_person: 1, error: JSON.stringify({ class: held }) });
      expect((await all("SELECT state FROM pipeline_volumes WHERE id = ?", seed.volumeId))[0].state).not.toBe("published");
    }
  });
});

describe("a second publication", () => {
  it("keeps its own page list and supersedes the first", async () => {
    const seed = await readyAgain({ before: ["1", "2/left", "2/right"], after: ["1", "2/left#2", "2/right#2"] });
    const out = await publish(seed);
    expect((await standing()).map((r) => [r.status, r.stands])).toEqual([["published", 0], ["published", 1]]);
    expect(await all("SELECT delivery_id FROM pipeline_publications ORDER BY claimed_at")).toEqual([{ delivery_id: null }, { delivery_id: seed.deliveryId }]);
    expect(await all("SELECT seq, captua_record_id AS r, role, image_sha256 AS h FROM pipeline_published_pages WHERE publication_id = ? ORDER BY seq", out.publicationId)).toEqual([
      { seq: 1, r: 1, role: "single", h: digestOf(1, "single", "1") },
      { seq: 2, r: 2, role: "left", h: digestOf(2, "left", "2") },
      { seq: 3, r: 2, role: "right", h: digestOf(2, "right", "2") },
    ]);
    expect(await all("SELECT state, reopened_at FROM pipeline_volumes WHERE id = ?", seed.volumeId)).toEqual([{ state: "published", reopened_at: null }]);
  });

  it("is refused, naming the opening, when one published before is gone or out of order", async () => {
    let seed = await readyAgain({ before: ["1", "2", "3"], after: ["1", "3"] });
    expect(await refusal(publish(seed))).toEqual(["pages_removed", 409, { record_ids: [2] }]);
    expect(await all("SELECT COUNT(*) AS n FROM volume_pages WHERE volume_id = ?", VOLUME)).toEqual([{ n: 3 }]);
    expect(await standing()).toHaveLength(1);
    seed = await readyAgain({ before: ["1", "2", "3"], after: ["1", "3", "2"], catalogued: false });
    expect((await refusal(publish(seed))).slice(0, 2)).toEqual(["pages_reordered", 409]);
  });

  it("is refused when the cataloguing volume shows another manifest or another number of pages", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await env.DB.prepare("UPDATE volumes SET manifest_url = 'https://elsewhere.example.test/m.json'").run();
    expect(await refusal(publish(seed))).toEqual(["cataloguing_volume_differs", 409, { volume_id: VOLUME }]);
    await env.DB.prepare("UPDATE volumes SET manifest_url = ?").bind(seed.canonicalUrl).run();
    await env.DB.prepare("DELETE FROM volume_pages WHERE id = 'p2'").run();
    expect(await refusal(publish(seed))).toEqual(["cataloguing_volume_differs", 409, { volume_id: VOLUME }]);
  });
});

describe("a publication stopped before its final batch", () => {
  it("is finished by the sweep with the page change, and the manifests rebuilt", async () => {
    store.objects.clear();
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "9", "2"], requestIds: { 9: "sent-1" } });
    await entry("a", 0, [2, 0], [2, 1]);
    await promoted(seed, "a");
    await request(seed, "r-1", "p1", { kind: "insert", gap_after: 1, sent_request_id: "sent-1", entry_id: "a", entry_seen: JSON.stringify({ startPage: 2, startY: 0, endPage: 2, endY: 1 }) });
    await stopBeforeFinalBatch(seed);
    expect((await standing()).map((r) => r.status)).toEqual(["published", "copying"]);
    expect(await all("SELECT pages_revision FROM volumes")).toEqual([{ pages_revision: 0 }]);

    const counts = await sweep(Date.now() + PUBLISH_CLAIM_TTL_MS + 1000);
    expect(counts).toMatchObject({ publicationsResolved: 1, publicationsUnresolved: 0, pageChangesDone: 1, pageChangesLeft: 0 });
    expect(await all("SELECT delivery_id FROM pipeline_publications WHERE superseded_at IS NULL")).toEqual([{ delivery_id: seed.deliveryId }]);
    expect((await all("SELECT id, image_url FROM volume_pages ORDER BY position")).map((p) => p.image_url.split("/").pop())).toEqual(seed.pageKeys);
    expect(await all("SELECT start_page, end_page FROM entries")).toEqual([{ start_page: 2, end_page: 3 }]);
    expect(await all("SELECT state FROM retake_requests")).toEqual([{ state: "met" }]);
    expect(store.objects.get("iiif/co-test-a/manifest.json").items).toHaveLength(2);
  });

  it("has its page change finished at the time of the write, not of the tick", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await stopBeforeFinalBatch(seed);
    const tick = Date.now() + PUBLISH_CLAIM_TTL_MS + 1000;
    const written = tick + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(written);
    try {
      expect(await sweep(tick)).toMatchObject({ pageChangesDone: 1 });
    } finally {
      vi.restoreAllMocks();
    }
    expect(await all("SELECT finished_at FROM volume_page_changes")).toEqual([{ finished_at: written }]);
  });

  it("waits for the next sweep when the invocation has too few queries left, with no attempt counted", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await stopBeforeFinalBatch(seed);
    const later = Date.now() + PUBLISH_CLAIM_TTL_MS + 1000;
    const stores = async () => r2CanonicalManifestStore((env as any).MANIFESTS_BUCKET);
    const resolve = (left: number) => resolveStalledPublications({ db: drizzle(env.DB), canonicalFor: stores, queriesLeft: () => left }, later);
    expect(await resolve(PUBLICATION_QUERIES - 1)).toEqual({ resolved: 0, unresolved: 0 });
    expect(await all("SELECT status, resolve_attempts FROM pipeline_publications WHERE superseded_at IS NULL AND status = 'copying'")).toEqual([{ status: "copying", resolve_attempts: 0 }]);
    const counter = countInvocationQueries(env.DB);
    expect(await resolveStalledPublications({ db: drizzle(counter.d1), canonicalFor: stores, queriesLeft: () => PUBLICATION_QUERIES }, later)).toEqual({ resolved: 1, unresolved: 0 });
    // Worked out twice, it still fits what is kept for it.
    expect(counter.used() * 2).toBeLessThan(PUBLICATION_QUERIES);
  });

  it("is held for a person when the cataloguing volume was changed meanwhile", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await stopBeforeFinalBatch(seed);
    await env.DB.prepare("DELETE FROM volume_pages WHERE id = 'p2'").run();
    expect(await sweep(Date.now() + PUBLISH_CLAIM_TTL_MS + 1000)).toMatchObject({ publicationsResolved: 0, publicationsUnresolved: 1 });
    expect((await standing())[1]).toMatchObject({ status: "copying", needs_person: 1, error: JSON.stringify({ class: "cataloguing_volume_differs" }) });
  });
});

describe("an opening published with one page and complete now", () => {
  it("gets its other page on its own side of it, in no entry when none spans the place", async () => {
    const seed = await readyAgain({ before: ["1", "2/right", "3"], after: ["1", "2/left", "2/right", "3"] });
    await entry("a", 0, [1, 0], [1, 1]);
    await entry("b", 1, [2, 0], [3, 1]);
    await publish(seed);
    expect(await all("SELECT role FROM pipeline_published_pages l JOIN pipeline_publications b ON b.id = l.publication_id WHERE b.superseded_at IS NULL ORDER BY seq")).toEqual(
      ["single", "left", "right", "single"].map((role) => ({ role })),
    );
    const pages = await all("SELECT id, position FROM volume_pages ORDER BY position");
    expect(pages.map((p) => [p.position, String(p.id).length < 4 ? p.id : "new"])).toEqual([[1, "p1"], [2, "new"], [3, "p2"], [4, "p3"]]);
    expect(await all("SELECT id, start_page, end_page FROM entries ORDER BY position")).toEqual([
      { id: "a", start_page: 1, end_page: 1 },
      { id: "b", start_page: 3, end_page: 4 },
    ]);
  });

  it("gives that page to the entry that spans the place", async () => {
    const seed = await readyAgain({ before: ["1", "2/right", "3"], after: ["1", "2/left", "2/right", "3"] });
    await entry("a", 0, [1, 0], [3, 1]);
    await publish(seed);
    expect(await all("SELECT start_page, end_page FROM entries")).toEqual([{ start_page: 1, end_page: 4 }]);
  });
});

describe("the volume's page text", () => {
  const texts = async (id: string) => (await all("SELECT page_seq, text FROM ocr_pages WHERE description_id = ? ORDER BY page_seq", id)).map((r) => [r.page_seq, r.text]);
  const old = [[1, "one"], [2, "two"], [3, "three"]];
  const staged = async () => (await all("SELECT COUNT(*) AS n FROM ocr_pages_staging"))[0].n;
  const ofTheRun = (seed: Again) => seed.pageKeys.map((k, i) => [i + 1, `Page text ${k}`]);

  it("stays as it was when the manifest is refused, and when keeping the earlier one fails", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["1", "9", "2", "3"], ocr: true });
    await pageText(seed.descriptionId, ["one", "two", "three"], "an-earlier-run");
    const inner = r2CanonicalManifestStore((env as any).MANIFESTS_BUCKET);
    const refusing = { head: inner.head.bind(inner), get: inner.get.bind(inner), put: async () => null };
    expect((await refusal(publish(seed, publishDeps({ canonical: refusing as any }))))[0]).toBe("canonical_conflict");
    expect(await texts(seed.descriptionId)).toEqual(old);
    expect(await staged()).toBe(0);

    const spec = (env as any).SPEC_BUCKET;
    const failing = { get: spec.get.bind(spec), put: async () => { throw new Error("storage is away"); } };
    expect((await refusal(publish(seed, publishDeps({ specBucket: failing as any }))))[0]).toBe("publish_failed");
    expect(await texts(seed.descriptionId)).toEqual(old);
    expect(await staged()).toBe(0);

    await publish(seed);
    expect(await texts(seed.descriptionId)).toEqual(ofTheRun(seed));
    expect(await staged()).toBe(0);
  });

  it("is staged and then put in place for a volume reopened before it was ever published", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"], ocr: true, catalogued: false });
    await env.DB.prepare("DELETE FROM pipeline_published_pages").run();
    await env.DB.prepare("DELETE FROM pipeline_publications").run();
    await pageText(seed.descriptionId, ["one"], "an-earlier-run");
    await stopBeforeFinalBatch(seed);
    expect(await texts(seed.descriptionId)).toEqual([[1, "one"]]);
    expect(await staged()).toBe(1);
    expect(await sweep(Date.now() + PUBLISH_CLAIM_TTL_MS + 1000)).toMatchObject({ publicationsResolved: 1 });
    expect(await texts(seed.descriptionId)).toEqual(ofTheRun(seed));
    expect((await standing()).map((r) => [r.status, r.stands])).toEqual([["published", 1]]);
    expect(await all("SELECT state, reopened_at FROM pipeline_volumes WHERE id = ?", seed.volumeId)).toEqual([{ state: "published", reopened_at: null }]);
  });

  it("is put in place by the sweep from the staged rows, however late", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["1", "9", "2", "3"], ocr: true });
    await entry("a", 0, [3, 0], [3, 1]);
    await promoted(seed, "a");
    await pageText("d-a", ["three"], "an-earlier-run");
    await pageText(seed.descriptionId, ["one", "two", "three"], "an-earlier-run");
    await stopBeforeFinalBatch(seed);
    expect(await texts(seed.descriptionId)).toEqual(old);
    expect(await staged()).toBe(4);
    await env.DB.prepare("UPDATE ocr_pages_staging SET created_at = 1").run();
    // Another ingest of the description clears old rows, and leaves these.
    const reader = { getText: async () => "text" };
    await stageOcrPages(drizzle(env.DB, { schema }), reader, {
      tenantId: T, descriptionId: seed.descriptionId, runId: seed.runId, bucket: "b", attemptId: "another", pages: [{ seq: 1, textKey: "k", altoKey: null }],
    });
    await discardStagedPages(drizzle(env.DB, { schema }), T, "another");
    expect(await staged()).toBe(4);

    expect(await sweep(Date.now() + PUBLISH_CLAIM_TTL_MS + 1000)).toMatchObject({ publicationsResolved: 1 });
    expect(await texts(seed.descriptionId)).toEqual(ofTheRun(seed));
    expect(await texts("d-a")).toEqual([[1, `Page text ${seed.pageKeys[3]}`]]);
    expect(await staged()).toBe(0);
  });

  it("is kept for a publisher that went on to the copy while the sweep was giving its claim up", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"], ocr: true });
    await pageText(seed.descriptionId, ["one"], "an-earlier-run");
    const inner = r2CanonicalManifestStore((env as any).MANIFESTS_BUCKET);
    let swept: unknown;
    const canonical = {
      head: inner.head.bind(inner),
      get: inner.get.bind(inner),
      // The sweep read the row while it was a claim; the publisher has since written `copying`.
      put: async (...a: Parameters<typeof inner.put>) => {
        const [row] = await drizzle(env.DB, { schema }).select().from(schema.pipelinePublications).where(eq(schema.pipelinePublications.status, "copying"));
        const deps = { db: drizzle(env.DB, { schema }) as any, canonical: inner };
        swept = await resolveStalledPublication(deps, { ...row, status: "claimed" }, Date.now() + PUBLISH_CLAIM_TTL_MS + 1000);
        return inner.put(...a);
      },
    };
    await publish(seed, publishDeps({ canonical: canonical as any }));
    expect(await texts(seed.descriptionId)).toEqual(ofTheRun(seed));
    expect((await standing()).map((r) => r.status)).toEqual(["published", "published"]);
    expect(swept).toBe("not_stale");
  });

  it.each(["claimed", "copying"])("is kept for a publication still %s when a publisher that lost it fails", async (status) => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"], ocr: true });
    await pageText(seed.descriptionId, ["one"], "an-earlier-run");
    const other = () => env.DB.prepare("UPDATE pipeline_publications SET claim_id = 'another' WHERE status IN ('claimed', 'copying')").run();
    const inner = r2CanonicalManifestStore((env as any).MANIFESTS_BUCKET);
    const canonical = { head: inner.head.bind(inner), get: inner.get.bind(inner), put: async () => (await other(), null) };
    const spec = (env as any).SPEC_BUCKET;
    const specBucket = { get: spec.get.bind(spec), put: async () => { await other(); throw new Error("storage is away"); } };
    await refusal(publish(seed, publishDeps(status === "claimed" ? { specBucket: specBucket as any } : { canonical: canonical as any })));
    expect((await standing())[1]).toMatchObject({ status });
    expect(await staged()).toBe(1);
  });

  it("holds the publication for a person when the staged rows are gone", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"], ocr: true });
    await pageText(seed.descriptionId, ["one"], "an-earlier-run");
    await stopBeforeFinalBatch(seed);
    await env.DB.prepare("DELETE FROM ocr_pages_staging").run();
    expect(await sweep(Date.now() + PUBLISH_CLAIM_TTL_MS + 1000)).toMatchObject({ publicationsResolved: 0, publicationsUnresolved: 1 });
    expect((await standing())[1]).toMatchObject({ status: "copying", needs_person: 1 });
    expect(await texts(seed.descriptionId)).toEqual([[1, "one"]]);
  });

  it("follows its pages when the run made none, and is empty on a page replaced or inserted", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["1#2", "9", "2", "3"] });
    await entry("a", 0, [1, 0], [3, 1]);
    await promoted(seed, "a");
    for (const d of [seed.descriptionId, "d-a"]) await pageText(d, ["one", "two", "three"], "an-earlier-run");
    await publish(seed);
    const now = [[1, ""], [2, ""], [3, "two"], [4, "three"]];
    expect(await texts(seed.descriptionId)).toEqual(now);
    expect(await texts("d-a")).toEqual(now);
    expect(await staged()).toBe(0);
  });

  it("is left alone when it is a transcript with no run, or there is none", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await pageText(seed.descriptionId, ["the whole volume"], null);
    await publish(seed);
    expect(await texts(seed.descriptionId)).toEqual([[1, "the whole volume"]]);
    const bare = await readyAgain({ before: ["1"], after: ["1#2"] });
    await publish(bare);
    expect(await texts(bare.descriptionId)).toEqual([]);
  });
});

describe("a change made while the final batch is prepared", () => {
  it("is read again, so an entry edited at that moment keeps its edit", async () => {
    const seed = await readyAgain({ before: ["1", "2", "3"], after: ["9", "1", "2", "3"] });
    await entry("a", 0, [2, 0], [2, 1]);
    let edited = false;
    const d1 = new Proxy(env.DB, {
      get(target, prop) {
        const f = (target as any)[prop];
        if (prop !== "batch") return typeof f === "function" ? f.bind(target) : f;
        return async (statements: D1PreparedStatement[]) => {
          if (!edited && statements.length > 8) {
            edited = true;
            await target.prepare("UPDATE entries SET end_page = 3").run();
          }
          return target.batch(statements);
        };
      },
    }) as unknown as D1Database;
    await publish(seed, publishDeps({ db: drizzle(d1, { schema }) as any }));
    expect(edited).toBe(true);
    expect(await all("SELECT start_page, end_page FROM entries")).toEqual([{ start_page: 3, end_page: 4 }]);
  });
});

describe("what waited for the publication", () => {
  it("is sent by the sweep: a retake request queued meanwhile goes to the scanner", async () => {
    const seed = await readyAgain({ before: ["1", "2"], after: ["1", "2#2"] });
    await insertRow("capture_scanners", { id: "s-1", tenant_id: T, name: "rig", token_sha256: "0".repeat(64), token_created_at: 1, created_at: 1, updated_at: 1 });
    await env.DB.prepare("UPDATE capture_deliveries SET route = 'link', scanner_id = 's-1', contract_minor = 9").run();
    await request(seed, "r-1", "p1", { kind: "replace", stage: "queued", sent_at: null });
    expect(await sweep(Date.now())).toMatchObject({ retakesSent: 0 });
    await publish(seed);
    expect(await sweep(Date.now())).toMatchObject({ retakesSent: 1 });
    expect(await all("SELECT stage, sent_record_id FROM retake_requests")).toEqual([{ stage: "sent", sent_record_id: 1 }]);
    expect(await all("SELECT state FROM pipeline_volumes WHERE id = ?", seed.volumeId)).toEqual([{ state: "received" }]);
  });

  it("does not change the publish request's answer when it fails", async () => {
    const seed = await readyAgain({ before: ["1"], after: ["1#2"] });
    await env.DB.prepare("UPDATE tenants SET digitization_enabled = 1 WHERE id = ?").bind(T).run();
    const seen: unknown[] = [];
    const deps = publishDeps({
      afterPublish: async (p) => {
        seen.push(p);
        throw new Error("storage is away");
      },
    });
    const res = await publishVolumeAction(
      deps,
      new Request("https://fisqua.test/x", { method: "POST", body: JSON.stringify({ run_id: seed.runId }) }),
      seed.volumeId,
      makeTenantContext({ id: T, slug: "neogranadina", mediaPipelineEnabled: true } as any),
      makeUserContext({ id: seed.userId, isAdmin: true }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { publication_id: string };
    expect(seen).toEqual([{ publicationId: body.publication_id, pipelineVolumeId: seed.volumeId }]);
  });
});

// @version v0.12.0
