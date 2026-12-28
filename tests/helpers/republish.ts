/**
 * Test helper — a processed volume ready to be published again
 *
 * This module deals with the world the page change suites share. A page
 * list is written as strings, `record[/role][#version]`: `"2"` is the
 * single page of opening 2, `"3/left"` one page of a spread, and a
 * version other than the one before stands for a retaken image.
 *
 *   - `readyAgain({ before, after })` seeds a volume ready to publish
 *     (`seedReadyVolume`) whose current delivery gives the list `after`,
 *     whose standing publication kept the list `before`, and which was
 *     reopened. Its cataloguing volume (id `cat`, revision 0) shows the
 *     canonical manifest, with pages `p1`, `p2`, … at an older image
 *     root. The run's page check accepted its pages. `requestIds` gives an opening of `after` the id of the
 *     request it answers.
 *   - `publishDeps(over)` is what `publishVolume` takes, on the test
 *     buckets.
 *   - `entry`, `promoted`, `request`, `query` and `pageText` write one
 *     record each; `promoted` makes the description of an entry, with a
 *     manifest under `DESCRIPTIONS.manifestBaseUrl`.
 *   - `manifestStore()` is an in-memory writer for description manifests.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../app/db/schema";
import { cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, seedFederations, seedTenants } from "./db";
import { createTestDescription } from "./descriptions";
import { acceptedCheck, insertRow, seedReadyVolume, TEST_KEY_PREFIX, TEST_MANIFEST_BASE, TEST_TILES_BUCKET, TEST_TILES_TARGET, type ReadyVolume } from "./media-pipeline";
import { TEST_TARGET } from "./promotion";
import { parseQueryPayload } from "../../app/lib/decisions/queries/schemas";
import { readTargets } from "../../app/lib/queries/targets.server";
import { prefixLocator, r2CanonicalManifestStore, type ManifestWriter } from "../../app/lib/pipeline/canonical.server";
import type { PublishDeps } from "../../app/lib/pipeline/publish.server";
import { getMediaObjectReader } from "../../app/lib/pipeline/store.server";

export const T = DEFAULT_TEST_TENANT_ID;
/** The cataloguing volume. */
export const VOLUME = "cat";
/** Where the volume's images were before. */
export const OLD_ROOT = "https://images.example.test/old-root";
/** Where descriptions' manifests go. */
export const DESCRIPTIONS = TEST_TARGET;

/** The digest of an image: a hex string of its opening, side and version. */
export const digestOf = (record: number, role: string, version: string) => `${record}${{ single: "a", left: "b", right: "c" }[role]}${version}`.padEnd(64, "0");

const parse = (page: string) => {
  const [, record, role = "single", version = "1"] = /^(\d+)(?:\/(\w+))?(?:#(\w+))?$/.exec(page)!;
  return { record: Number(record), role, sha256: digestOf(Number(record), role, version) };
};

const batched = async (statements: D1PreparedStatement[]) => {
  for (let i = 0; i < statements.length; i += 80) await env.DB.batch(statements.slice(i, i + 80));
};

export interface Again extends ReadyVolume {
  projectId: string;
  repositoryId: string;
  deliveryId: string;
}

export async function readyAgain(args: { before: string[]; after: string[]; ocr?: boolean; requestIds?: Record<number, string>; catalogued?: boolean }): Promise<Again> {
  await cleanDatabase();
  await seedTenants();
  await seedFederations();
  const seed = await seedReadyVolume({ pages: args.after.length, ocr: args.ocr ?? false, withPreviousCanonical: "{}" });
  const run = (q: string, ...binds: unknown[]) => env.DB.prepare(q).bind(...binds);

  // The list before, with the standing publication.
  const publicationId = crypto.randomUUID();
  await insertRow("pipeline_publications", {
    id: publicationId, tenant_id: T, pipeline_volume_id: seed.volumeId, run_id: seed.runId, run_volume_id: seed.runVolumeId, user_id: seed.userId,
    status: "published", claim_id: crypto.randomUUID(), canonical_url: seed.canonicalUrl, canonical_key: seed.canonicalKey,
    manifest_sha256: "0".repeat(64), canonical_expect: "{}", claimed_at: 1, published_at: 1, finished_at: 1,
  });
  await batched(
    args.before.map(parse).map((p, i) =>
      run(
        "INSERT INTO pipeline_published_pages (tenant_id, pipeline_volume_id, publication_id, seq, page_key, captua_record_id, role, image_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        T, seed.volumeId, publicationId, i + 1, `old-${i + 1}`, p.record, p.role, p.sha256,
      ),
    ),
  );
  await run("UPDATE pipeline_volumes SET reopened_at = 5 WHERE id = ?", seed.volumeId).run();

  // The list after, from the current delivery.
  const deliveryId = crypto.randomUUID();
  const after = args.after.map(parse);
  await insertRow("capture_deliveries", {
    id: deliveryId, tenant_id: T, route: "file", body_sha256: "0".repeat(64), state: "registered", answer_status: 200, answer_body: "{}",
    pipeline_volume_id: seed.volumeId, openings: new Set(after.map((p) => p.record)).size, received_at: 6, seq: 1,
    records: JSON.stringify(
      [...new Set(after.map((p) => p.record))].map((r, i) => ({
        captuaRecordId: r, sequence: i + 1, status: "approved", ...(args.requestIds?.[r] ? { requestId: args.requestIds[r] } : {}),
      })),
    ),
  });
  await batched([
    run("UPDATE pipeline_volume_pages SET sha256 = NULL WHERE pipeline_volume_id = ?", seed.volumeId),
    ...after.map((p, i) =>
      run(
        "INSERT INTO capture_images (id, tenant_id, delivery_id, captua_record_id, capture_id, role, page_key, capture_key, capture_sha256, record_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved')",
        crypto.randomUUID(), T, deliveryId, p.record, `cap-${p.record}-${p.role}`, p.role, seed.pageKeys[i], `masters/${seed.referenceCode}/${seed.pageKeys[i]}.tif`, p.sha256,
      ),
    ),
  ]);

  // Its processed pages were checked and accepted.
  await acceptedCheck(seed);

  const { repository_id: repositoryId } = (await run("SELECT repository_id FROM descriptions WHERE id = ?", seed.descriptionId).first<{ repository_id: string }>())!;
  const projectId = crypto.randomUUID();
  await insertRow("projects", { id: projectId, tenant_id: T, name: "Test project", created_by: seed.userId, created_at: 1, updated_at: 1 });
  if (args.catalogued !== false) {
    await insertRow("volumes", {
      id: VOLUME, tenant_id: T, project_id: projectId, name: "Test volume", reference_code: seed.referenceCode, manifest_url: seed.canonicalUrl,
      page_count: args.before.length, description_id: seed.descriptionId, created_at: 1, updated_at: 1,
    });
    await batched(
      args.before.map((_, i) =>
        run(
          "INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, label, created_at) VALUES (?, ?, ?, ?, ?, 10, 20, ?, 1)",
          `p${i + 1}`, T, VOLUME, i + 1, `${OLD_ROOT}/old-${i + 1}`, `img ${i + 1}`,
        ),
      ),
    );
  }
  return { ...seed, projectId, repositoryId, deliveryId };
}

export function publishDeps(over: Partial<PublishDeps> = {}): PublishDeps {
  const E = env as any;
  return {
    db: drizzle(env.DB, { schema }),
    reader: getMediaObjectReader(E, fetch, TEST_TILES_TARGET),
    canonical: r2CanonicalManifestStore(E.MANIFESTS_BUCKET),
    locator: prefixLocator(TEST_MANIFEST_BASE, TEST_KEY_PREFIX),
    specBucket: E.SPEC_BUCKET,
    workingBucket: E.PIPELINE_WORKING_BUCKET,
    tilesBucket: TEST_TILES_BUCKET,
    publishEnabled: true,
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    ...over,
  };
}

/** An entry from `[start, startY]` to `[end, endY]`, or with no end. */
export async function entry(id: string, position: number, start: [number, number], end: [number, number] | null, parentId: string | null = null): Promise<void> {
  await insertRow("entries", {
    id, tenant_id: T, volume_id: VOLUME, parent_id: parentId, position, start_page: start[0], start_y: start[1],
    end_page: end?.[0] ?? null, end_y: end?.[1] ?? null, type: "item", title: `Entry ${id}`, created_at: 1, updated_at: 1,
  });
}

/** The description made from an entry, id `d-<entry>`, code `co-test-<entry>`; returns its manifest's address. */
export async function promoted(seed: Again, entryId: string): Promise<string> {
  const code = `co-test-${entryId}`;
  const url = `${DESCRIPTIONS.manifestBaseUrl}/iiif/${code}/manifest.json`;
  await createTestDescription({ id: `d-${entryId}`, tenantId: T, repositoryId: seed.repositoryId, descriptionLevel: "item", referenceCode: code, title: `Entry ${entryId}` });
  await env.DB.batch([
    env.DB.prepare("UPDATE descriptions SET iiif_manifest_url = ?, manifest_pending = 0 WHERE id = ?").bind(url, `d-${entryId}`),
    env.DB.prepare("UPDATE entries SET promoted_description_id = ?, description_status = 'promoted' WHERE id = ?").bind(`d-${entryId}`, entryId),
  ]);
  return url;
}

export async function pageText(descriptionId: string, texts: string[], runId: string | null): Promise<void> {
  for (const [i, text] of texts.entries()) {
    await insertRow("ocr_pages", { id: crypto.randomUUID(), tenant_id: T, description_id: descriptionId, page_seq: i + 1, text, run_id: runId, created_at: 1 });
  }
}

/** A retake request on a page, at stage `sent` unless `over` says otherwise. */
export async function request(seed: Again, id: string, pageId: string, over: Record<string, unknown>): Promise<void> {
  await insertRow("retake_requests", {
    id, tenant_id: T, volume_id: VOLUME, page_id: pageId, problem: over.kind === "insert" ? "missing" : "blur", requested_by: seed.userId, requested_at: 1,
    stage: "sent", sent_at: 2, sent_by: seed.userId, ...over,
  });
}

/** What the test queries ask about: the title of a description. */
export const QUERY_TARGET = { recordType: "description" as const, id: "d-asked", referenceCode: "co-test-asked", field: "title", currentValue: "Asked" };

/** Creates the description `QUERY_TARGET` names, which a test that files a query needs. */
export async function askedAbout(seed: Again): Promise<void> {
  const { id, referenceCode, currentValue: title } = QUERY_TARGET;
  await createTestDescription({ id, tenantId: T, repositoryId: seed.repositoryId, descriptionLevel: "item", referenceCode, title });
}

/** A query task citing `evidence`, id `id`, in the state given. A payload the filing would refuse throws. */
export async function query(seed: Again, id: string, evidence: Record<string, unknown>, state = "backlog"): Promise<void> {
  await insertRow("tasks", {
    id, tenant_id: T, project_id: seed.projectId, kind: "records.reading", subject_type: "query", subject_id: id, origin_kind: "person", origin_user_id: seed.userId,
    state, write_id: crypto.randomUUID(), created_at: 1, updated_at: 1, ...(state === "withdrawn" ? { closed_at: 1 } : {}),
  });
  const payload = parseQueryPayload("reading", { targets: [QUERY_TARGET], evidence });
  if (!payload.ok) throw new Error(`not a query: ${payload.problems.join("; ")}`);
  const [target] = await readTargets(drizzle(env.DB), { id: T, federationId: DEFAULT_TEST_FEDERATION_ID }, payload.value.targets, { check: true });
  if (!target.ok) throw new Error(`not a query: ${target.problem}`);
  await insertRow("query_tasks", { task_id: id, tenant_id: T, query_kind: "reading", area: "records", payload: JSON.stringify(payload.value), created_at: 1 });
}

export function manifestStore(): { writer: ManifestWriter; objects: Map<string, any>; fail: { on: boolean } } {
  const objects = new Map<string, any>();
  const fail = { on: false };
  return {
    objects,
    fail,
    writer: {
      async put(key: string, body: string) {
        if (fail.on) throw Object.assign(new Error("refused"), { status: 403 });
        objects.set(key, JSON.parse(body));
        return null;
      },
    } as unknown as ManifestWriter,
  };
}

export const all = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).all()).results as Array<Record<string, any>>;

// @version v0.12.0
