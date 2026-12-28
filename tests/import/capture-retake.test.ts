/**
 * Tests — registering a retaken page from the command line
 *
 * This suite pins `fisqua capture retake` against an in-memory SQLite
 * database built from every migration file, with the storage fakes of the
 * other capture commands. A volume of four pages (a single, a spread and
 * a single) is registered with `fisqua capture register`, published, and
 * given a cataloguing volume and a request:
 *
 *   - `retakeDelivery` keeps every other record and image when one is
 *     replaced, and places an inserted opening after the page named;
 *   - a run without `--apply` writes its report and SQL file and changes
 *     no row; an apply reopens the volume, registers the delivery with
 *     the page changed, carries the other approvals over and marks the
 *     request sent; the same command run again writes nothing;
 *   - an excluded image with the page key of a published one is never the
 *     one replaced, nor the place an insertion follows;
 *   - a volume whose cataloguing volume shows another manifest is
 *     refused, with nothing written;
 *   - an object that is absent, of another size, under another prefix or
 *     already the volume's is refused, and so are a page the request is
 *     not on, a gap inside an opening, a missing or misplaced entry, a
 *     volume being processed again, one a scanner handed over, and a
 *     request no image can meet;
 *   - a second image for a missing page takes the place of the first, at
 *     the same gap only; a second missing page at a gap and a 41st
 *     request of a volume are refused;
 *   - two requests answered by two commands are both met once the volume
 *     is published again, the new page in the entry named;
 *   - a calibration shot that applied from a replaced image applies from
 *     the new one;
 *   - a manifest of the volume that drops a published opening, or moves
 *     one, is set aside;
 *   - the arguments: one of `--replaces` and `--after`, and no unknown
 *     flag.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/d1";
import { renderStatement } from "../../app/lib/capture/file-route.server";
import { readCaptureQcPending } from "../../app/lib/capture/hold.server";
import { buildDecisionStatements } from "../../app/lib/capture/qc.server";
import { retakeDelivery, type CurrentDelivery } from "../../app/lib/capture/retake-delivery";
import { pageChangeStatements, readPageChange } from "../../app/lib/pages/apply.server";
import { publishedPagesStatement } from "../../app/lib/pages/published-pages.server";
import { runCaptureRegister } from "../../scripts/lib/capture-cli/register";
import { runCaptureRetake, type CaptureRetakeOptions, type CaptureRetakeProviders } from "../../scripts/lib/capture-cli/retake";
import { parseRetakeArgs } from "../../scripts/lib/capture-cli/run";
import { d1Read } from "./d1-limits";
import { fakeWorld, FAKE_B2_S3, FAKE_R2_S3, FAKE_TENANT_ID } from "./tenant-storage-fakes";

const SLUG = "sbmal";
const T = FAKE_TENANT_ID;
const STEM = "co-test-001";
const EMAIL = "operator@example.test";
const NOW = 1_800_000_000_000;
const digest = (label: string) => createHash("sha256").update(label).digest("hex");
const DRIZZLE = fileURLToPath(new URL("../../drizzle/", import.meta.url));
const MIGRATIONS = readdirSync(DRIZZLE).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(`${DRIZZLE}${f}`, "utf8"));

const fileOf = (n: number) => `${STEM}-img_${String(n).padStart(4, "0")}_c0.jpg`;
const keyOf = (n: number) => `${SLUG}/${STEM}/captures/${fileOf(n)}`;
const pageKey = (n: number) => fileOf(n).replace(/\.jpg$/, "");
const image = (n: number, role: string) => ({
  captureId: `cap-${n}`, pairId: role === "single" ? null : "pair", filename: fileOf(n), role, objectKey: `${STEM}/captures/${fileOf(n)}`, sha256: digest(`capture ${n}`),
});
const MANIFEST = {
  contract: "fisqua-captua-exchange", version: "1.1", kind: "capture-manifest", id: "3f0c9a52-7d1e-4b8a-9c3e-5a6b7c8d9e0f",
  generatedAt: "2026-10-20T12:00:00Z", generatedBy: { system: "captua", instance: "rig-1", systemVersion: "0.1.0" }, inReplyTo: null,
  project: { captuaProjectId: 1, name: "Test project" }, transfer: { channel: "upload", root: `${SLUG}/` },
  volumes: [
    {
      externalId: STEM, captuaCollectionId: 7, stem: STEM, title: "Test volume",
      records: [
        { captuaRecordId: 11, sequence: 1, status: "approved", rejectionNote: null, images: [image(1, "single")] },
        { captuaRecordId: 12, sequence: 2, status: "approved", rejectionNote: null, images: [image(2, "left"), image(3, "right")] },
        { captuaRecordId: 14, sequence: 3, status: "approved", rejectionNote: null, images: [image(4, "single")] },
      ],
    },
  ],
};

function insert(db: DatabaseSync, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(Object.values(row) as any[]));
}

/** A published, catalogued volume of four pages, every opening approved, and the command's providers. */
async function world(manifest: typeof MANIFEST = MANIFEST) {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  db.exec("PRAGMA foreign_keys = OFF; DELETE FROM tenants WHERE slug = 'sbmal'; PRAGMA foreign_keys = ON");
  const federation = db.prepare("SELECT id FROM federations WHERE slug = 'ampl'").get() as { id: string };
  insert(db, "tenants", { id: T, slug: SLUG, name: "Test", federation_id: federation.id, descriptive_standard: "isadg", digitization_enabled: 1, created_at: 1, updated_at: 1 });
  insert(db, "users", { id: "op", tenant_id: T, email: EMAIL, name: "Operator", is_digitization_admin: 1, created_at: 1, updated_at: 1 });
  insert(db, "repositories", { id: "repo", tenant_id: T, code: "r", name: "R", created_at: 1, updated_at: 1 });
  insert(db, "descriptions", { id: "desc", tenant_id: T, repository_id: "repo", description_level: "volume", reference_code: STEM, title: "Test volume", created_at: 1, updated_at: 1 });

  const w = fakeWorld();
  Object.assign(w.world.d1.federations[0], {
    pipeline_delivery_endpoint: FAKE_B2_S3, pipeline_tiles_bucket: "acme-iiif-tiles", pipeline_masters_bucket: "acme-masters",
    pipeline_image_base_url: "https://iiif.acme.example.test", manifest_endpoint: FAKE_R2_S3, manifest_bucket: "acme-manifests",
    manifest_base_url: "https://manifests.acme.example.test", storage_secret_prefix: "FEDERATION_ACME",
  });
  w.world.b2.buckets.set("acme-masters", { bucketId: "masters", bucketName: "acme-masters", bucketType: "allPrivate", corsRules: [] });
  const objects = manifest.volumes[0].records.flatMap((r) => r.images.map((i) => ({ fileName: `${SLUG}/${i.objectKey}`, contentLength: 1000 })));
  w.world.b2.files.set("masters", objects);

  const files = new Map<string, string>();
  const clock = { now: NOW };
  let n = 0;
  const local = { sha256: digest("the new image"), bytes: 2000 };
  const providers: CaptureRetakeProviders = {
    d1: w.providers.d1,
    b2: w.providers.b2,
    rows: async (sql) => d1Read(db, sql),
    writeFile: (path, text) => void files.set(path, text),
    createFile: (path, text) => void files.set(path, text),
    readFile: (path) => files.get(path) ?? "",
    applyFile: (path) => {
      db.exec("BEGIN");
      try {
        db.exec(files.get(path) as string);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    now: () => clock.now,
    newId: () => `${(++n).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
    digestFile: async () => ({ ...local }),
  };
  await runCaptureRegister(
    { file: "m.json", raw: manifest },
    { target: "staging", tenant: SLUG, actorEmail: EMAIL, apply: true, confirmProduction: false, allowCaptured: false },
    providers,
    () => {},
  );
  const { id: pv } = db.prepare("SELECT id FROM pipeline_volumes").get() as { id: string };
  db.exec("PRAGMA foreign_keys = OFF");
  insert(db, "capture_qc_sets", {
    tenant_id: T, delivery_id: MANIFEST.id, pipeline_volume_id: pv, decisions_id: "d", decided_at: 1, revision: 1, opening_count: 3, decided_count: 3,
    approved_count: 3, rejected_count: 0, state: "approved", state_entered_at: 1, write_id: "w",
  });
  for (const id of [11, 12, 14]) {
    insert(db, "capture_qc_decisions", { tenant_id: T, delivery_id: MANIFEST.id, captua_record_id: id, decision: "approved", decided_by: "op", decided_by_name: "O", decided_at: 1, set_revision: 1 });
  }
  insert(db, "pipeline_publications", {
    id: "pub", tenant_id: T, pipeline_volume_id: pv, run_id: "run", run_volume_id: "rv", user_id: "op", status: "published", claim_id: "c",
    canonical_url: "https://m.example.test/x", canonical_key: "x", manifest_sha256: "0".repeat(64), canonical_expect: "{}", claimed_at: 1, published_at: 1,
  });
  const builder = drizzle({ prepare: () => ({}) } as unknown as D1Database);
  db.exec(renderStatement(publishedPagesStatement(builder, { tenantId: T, pipelineVolumeId: pv, publicationId: "pub" })));
  db.prepare("UPDATE pipeline_volumes SET state = 'published'").run();
  insert(db, "projects", { id: "proj", tenant_id: T, name: "P", created_by: "op", created_at: 1, updated_at: 1 });
  insert(db, "volumes", { id: "vol", tenant_id: T, project_id: "proj", name: "Test volume", reference_code: STEM, manifest_url: "https://m.example.test/x", page_count: 4, description_id: "desc", created_at: 1, updated_at: 1 });
  for (let p = 1; p <= 4; p += 1) {
    insert(db, "volume_pages", { id: `p${p}`, tenant_id: T, volume_id: "vol", position: p, image_url: `https://i.example.test/${p}`, width: 1, height: 1, created_at: 1 });
  }
  insert(db, "entries", { id: "e1", tenant_id: T, volume_id: "vol", position: 0, start_page: 1, start_y: 0, title: "First", created_at: 1, updated_at: 1 });
  insert(db, "entries", { id: "e2", tenant_id: T, volume_id: "vol", position: 1, start_page: 4, start_y: 0, title: "Second", created_at: 1, updated_at: 1 });
  insert(db, "retake_requests", { id: "blur", tenant_id: T, volume_id: "vol", page_id: "p3", problem: "blur", requested_by: "op", requested_at: 1 });
  insert(db, "retake_requests", { id: "missing", tenant_id: T, volume_id: "vol", page_id: "p4", problem: "missing", requested_by: "op", requested_at: 1 });
  insert(db, "retake_requests", { id: "blank", tenant_id: T, volume_id: "vol", page_id: "p4", problem: "blank", requested_by: "op", requested_at: 1 });
  db.exec("PRAGMA foreign_keys = ON");
  objects.push({ fileName: keyOf(9), contentLength: 2000 });

  const run = (over: Partial<CaptureRetakeOptions> = {}) =>
    runCaptureRetake(
      {
        target: "staging", tenant: SLUG, actorEmail: EMAIL, apply: false, confirmProduction: false, request: "blur", file: "new.jpg", key: keyOf(9),
        replaces: pageKey(3), after: null, entry: null, ...over,
      },
      providers,
      () => {},
    );
  const all = (query: string) => db.prepare(query).all() as Array<Record<string, any>>;
  /** Every row a run could change. */
  const snapshot = () =>
    JSON.stringify(["pipeline_volumes", "pipeline_volume_pages", "capture_deliveries", "capture_images", "capture_qc_sets", "retake_requests"].map((t) => all(`SELECT * FROM ${t}`)));
  return { db, pv, run, all, snapshot, files, clock, objects, local, providers };
}

/** The test database as Drizzle reads it. */
function reader(w: Awaited<ReturnType<typeof world>>) {
  return drizzle({
    prepare: (query: string) => ({
      bind: (...values: any[]) => {
        const read = () => w.db.prepare(query).all(...values) as Array<Record<string, unknown>>;
        return { all: async () => ({ results: read() }), raw: async () => read().map((r) => Object.values(r)) };
      },
    }),
  } as unknown as D1Database);
}

/** Approves the openings on the current delivery, as the Capture QC screen writes it. */
function approve(w: Awaited<ReturnType<typeof world>>, ids: number[]): void {
  const [d] = w.all("SELECT id, openings FROM capture_deliveries WHERE state = 'registered'");
  const statements = buildDecisionStatements(reader(w), {
    tenantId: T, volumeId: w.pv, deliveryId: d.id, openingCount: d.openings, userId: "op", userName: "O", decisionsId: "approved", writeId: "approved", now: w.clock.now,
    decisions: ids.map((captuaRecordId) => ({ captuaRecordId, decision: "approved" as const, reason: null, side: null, note: null, rotations: [] })),
  });
  // The last one reads the set back.
  for (const s of statements.slice(0, -1)) w.db.exec(renderStatement(s));
}

/** Publishes the delivery's page list as the publication's final batch does: the new publication, its list and the page change. */
async function publishAgain(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  const db = reader(w);
  const read = await readPageChange(db, { tenantId: T, pipelineVolumeId: w.pv, descriptionId: "desc", canonicalUrl: "https://m.example.test/x" });
  if (!read.ok || !read.found) throw new Error(`no change to apply: ${JSON.stringify(read)}`);
  const now = w.clock.now + 1000;
  let n = 0;
  const { guards, statements } = await pageChangeStatements(db, {
    ...read.found, tenantId: T, pipelineVolumeId: w.pv, publicationId: "pub-2", descriptionId: "desc", userId: "op", now, newId: () => `new-${++n}`,
    pages: read.found.after.map((_, i) => ({ position: i + 1, imageUrl: `https://i.example.test/again/${i + 1}`, width: 1, height: 1, label: `img ${i + 1}` })),
  });
  w.db.exec("PRAGMA foreign_keys = OFF; BEGIN");
  for (const s of guards) w.db.exec(renderStatement(s));
  w.db.exec(`UPDATE pipeline_publications SET superseded_at = ${now} WHERE id = 'pub'`);
  insert(w.db, "pipeline_publications", {
    id: "pub-2", tenant_id: T, pipeline_volume_id: w.pv, run_id: "run-2", run_volume_id: "rv-2", user_id: "op", status: "published", claim_id: "c2",
    canonical_url: "https://m.example.test/x", canonical_key: "x", manifest_sha256: "0".repeat(64), canonical_expect: "{}", claimed_at: now, published_at: now,
  });
  w.db.exec(renderStatement(publishedPagesStatement(db, { tenantId: T, pipelineVolumeId: w.pv, publicationId: "pub-2" })));
  for (const s of statements) w.db.exec(renderStatement(s));
  w.db.exec("COMMIT; PRAGMA foreign_keys = ON");
}

let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => {
  w = await world();
});
const pages = () => w.all("SELECT page_key FROM pipeline_volume_pages ORDER BY seq").map((r) => r.page_key);
const MISSING = { request: "missing", replaces: null, after: pageKey(3), entry: "e2" } as const;

describe("the delivery it makes", () => {
  const current = (): CurrentDelivery => ({
    referenceCode: STEM, title: "Test volume", stem: STEM, root: `${SLUG}/`, contractMinor: 1,
    records: MANIFEST.volumes[0].records.map(({ images: _i, ...r }) => r),
    images: MANIFEST.volumes[0].records.flatMap((r) =>
      r.images.map((i) => ({
        recordId: r.captuaRecordId, captureId: i.captureId, pairId: i.pairId, role: i.role as "left", pageKey: i.filename.replace(".jpg", ""),
        captureKey: `${SLUG}/${i.objectKey}`, captureSha256: i.sha256, previewKey: null, previewSha256: null, rotateDeg: null,
      })),
    ),
    calibration: [], calibrationStatus: null, skippedReason: null, published: [],
  });
  const envelope = { id: "3f0c9a52-7d1e-4b8a-9c3e-000000000000", generatedAt: "2026-12-21T00:00:00Z" };
  const NEW = { key: keyOf(9), sha256: digest("the new image") };

  it("keeps every other record and image when it replaces one", () => {
    const { records } = retakeDelivery(current(), { kind: "replace", recordId: 12, role: "right", image: NEW }, envelope).volumes[0];
    const expected = structuredClone(MANIFEST.volumes[0].records) as any[];
    expected[1].images[1] = { ...expected[1].images[1], captureId: `retake-${NEW.sha256.slice(0, 32)}`, filename: fileOf(9), objectKey: `${STEM}/captures/${fileOf(9)}`, sha256: NEW.sha256 };
    expect(records).toEqual(expected);
  });

  it("places an inserted opening after the page named, or first", () => {
    const at = (after: { recordId: number; role: "right" } | null) =>
      retakeDelivery(current(), { kind: "insert", after, images: [NEW], requestId: "q" }, envelope).volumes[0].records.map((r) => [r.captuaRecordId, r.sequence]);
    expect(at({ recordId: 12, role: "right" })).toEqual([[11, 1], [12, 2], [15, 3], [14, 4]]);
    expect(at(null)).toEqual([[15, 1], [11, 2], [12, 3], [14, 4]]);
  });

  it("carries a calibration shot that applied from the replaced image to the new one", () => {
    const from = (captureId: string, over: Partial<CurrentDelivery> = {}) => {
      const shot = {
        captureId: "cal", filename: "cal.jpg", camera: "left", capturedAt: "2026-10-20T12:00:00Z", settings: {}, appliesFromCaptureId: captureId,
        captureKey: `${SLUG}/${STEM}/calibration/cal.jpg`, captureSha256: digest("cal"), previewKey: null, previewSha256: null, rotateDeg: null,
      };
      return retakeDelivery({ ...current(), calibration: [shot], ...over }, { kind: "replace", recordId: 12, role: "right", image: NEW }, envelope).volumes[0]
        .calibration![0].appliesFromCaptureId;
    };
    expect(from("cap-3")).toBe(`retake-${NEW.sha256.slice(0, 32)}`);
    expect(from("cap-2")).toBe("cap-2");
    // Both images of a spread can carry one capture id: the image that stays keeps the anchor.
    expect(from("cap-2", { images: current().images.map((i) => (i.captureId === "cap-3" ? { ...i, captureId: "cap-2" } : i)) })).toBe("cap-2");
  });

  it("refuses a page the delivery lacks", () => {
    expect(() => retakeDelivery(current(), { kind: "replace", recordId: 11, role: "left", image: NEW }, envelope)).toThrow(/no left image of record 11/);
  });
});

describe("the command", () => {
  it("writes its report and SQL and changes no row without --apply", async () => {
    const before = w.snapshot();
    const report = await w.run();
    expect(report).toMatchObject({ kind: "replace", inventory: "checked", pages: 4, applied: false });
    expect([...w.files.keys()].filter((f) => f.includes("capture-retake")).map((f) => f.split(".").pop()).sort()).toEqual(["json", "sql"]);
    expect(w.snapshot()).toBe(before);
  });

  it("replaces a page, keeps the other approvals and marks the request sent", async () => {
    const report = await w.run({ apply: true });
    expect(pages()).toEqual([pageKey(1), pageKey(2), pageKey(9), pageKey(4)]);
    expect(w.all("SELECT state, reopened_at FROM pipeline_volumes")).toEqual([{ state: "received", reopened_at: NOW }]);
    expect(w.all(`SELECT captua_record_id FROM capture_qc_decisions WHERE delivery_id = '${report.deliveryId}' ORDER BY 1`).map((r) => r.captua_record_id)).toEqual([11, 14]);
    expect(w.all("SELECT * FROM retake_requests WHERE id = 'blur'")[0]).toMatchObject({
      state: "open", stage: "sent", kind: "replace", sent_by: "op", sent_at: NOW, sent_delivery_id: report.deliveryId, sent_record_id: 12, sent_request_id: null,
    });
  });

  it("changes nothing the second time", async () => {
    await w.run({ apply: true });
    const before = w.snapshot();
    w.clock.now += 5000;
    expect(await w.run({ apply: true })).toMatchObject({ alreadyRecorded: true, applied: false });
    expect(w.snapshot()).toBe(before);
  });

  it("refuses another page for the very image already registered", async () => {
    await w.run({ apply: true });
    w.clock.now += 1000;
    const before = w.snapshot();
    await expect(w.run({ replaces: pageKey(1), apply: true })).rejects.toThrow(/not the page the request is on \(page 3\)/);
    expect(await w.run({ apply: true })).toMatchObject({ alreadyRecorded: true });
    expect(w.snapshot()).toBe(before);
  });

  describe("on a volume with an excluded test shot that has a page's key", () => {
    // The same file name as page 3 with another extension: a page key is unique among the pages only.
    const shot = { ...image(3, "single"), captureId: "cap-test", filename: fileOf(3).replace(".jpg", ".png"), objectKey: `${STEM}/captures/${fileOf(3).replace(".jpg", ".png")}`, sha256: digest("test shot") };
    beforeEach(async () => {
      const [first] = MANIFEST.volumes;
      const records = [{ captuaRecordId: 9, sequence: 1, status: "excluded", rejectionNote: null, images: [shot] }, ...first.records.map((r) => ({ ...r, sequence: r.sequence + 1 }))];
      w = await world({ ...MANIFEST, version: "1.6", volumes: [{ ...first, records }] });
      expect(w.all("SELECT captua_record_id FROM capture_images ORDER BY rowid LIMIT 1")).toEqual([{ captua_record_id: 9 }]);
    });
    const shotNow = (deliveryId: string) => w.all(`SELECT capture_key FROM capture_images WHERE delivery_id = '${deliveryId}' AND captua_record_id = 9`);

    it("replaces the published page", async () => {
      const { deliveryId } = await w.run({ apply: true });
      expect(pages()).toEqual([1, 2, 9, 4].map(pageKey));
      expect(shotNow(deliveryId)).toEqual([{ capture_key: `${SLUG}/${shot.objectKey}` }]);
    });

    it("puts a missing page after the published page, and a better image of it in its place", async () => {
      await w.run({ ...MISSING, apply: true });
      expect(pages()).toEqual([1, 2, 3, 9, 4].map(pageKey));
      w.objects.push({ fileName: keyOf(10), contentLength: 2000 });
      w.local.sha256 = digest("a better image");
      w.clock.now += 1000;
      const { deliveryId } = await w.run({ ...MISSING, key: keyOf(10), apply: true });
      expect(pages()).toEqual([1, 2, 3, 10, 4].map(pageKey));
      expect(shotNow(deliveryId)).toEqual([{ capture_key: `${SLUG}/${shot.objectKey}` }]);
    });
  });

  it("refuses a volume whose cataloguing volume shows another manifest, and takes one stored with a fragment", async () => {
    w.db.exec("UPDATE volumes SET manifest_url = 'https://elsewhere.example.test/x'");
    const before = w.snapshot();
    const files = w.files.size;
    await expect(w.run({ apply: true })).rejects.toThrow(/cataloguing_volume_differs/);
    expect(w.snapshot()).toBe(before);
    expect(w.files.size).toBe(files);
    w.db.exec("UPDATE volumes SET manifest_url = 'https://m.example.test/x#page=1'");
    expect((await w.run({ apply: true })).applied).toBe(true);
  });

  it("stops, and does not call the manifest another, when the volume is published between its reads", async () => {
    w.db.exec("UPDATE pipeline_publications SET superseded_at = 1");
    const rows = w.providers.rows;
    w.providers.rows = async (query) => {
      const out = await rows(query);
      if (query.includes("AS canonical_url")) w.db.exec("UPDATE pipeline_publications SET superseded_at = NULL");
      return out;
    };
    await expect(w.run({ apply: true })).rejects.toThrow(/published while it was being read/);
  });

  it("inserts a missing page as an opening of its own, for the entry named", async () => {
    const report = await w.run({ ...MISSING, apply: true });
    expect(pages()).toEqual([1, 2, 3, 9, 4].map(pageKey));
    const row = w.all("SELECT * FROM retake_requests WHERE id = 'missing'")[0];
    expect(row).toMatchObject({ stage: "sent", kind: "insert", gap_after: 3, entry_id: "e2", sent_record_id: 15, sent_request_id: "missing" });
    expect(JSON.parse(row.entry_seen)).toEqual({ startPage: 4, startY: 0, endPage: null, endY: null, lastPage: 4, lastY: 1 });
    expect(w.all(`SELECT role FROM capture_images WHERE delivery_id = '${report.deliveryId}' AND captua_record_id = 15`)).toEqual([{ role: "single" }]);
  });

  it("puts a second image for a missing page in the place of the first", async () => {
    await w.run({ ...MISSING, apply: true });
    w.objects.push({ fileName: keyOf(10), contentLength: 2000 });
    w.local.sha256 = digest("a better image");
    w.clock.now += 1000;
    await w.run({ ...MISSING, key: keyOf(10), apply: true });
    expect(pages()).toEqual([1, 2, 3, 10, 4].map(pageKey));
  });

  it("refuses another gap for an image already registered, naming the gap it has", async () => {
    await w.run({ ...MISSING, apply: true });
    w.objects.push({ fileName: keyOf(10), contentLength: 2000 });
    w.local.sha256 = digest("a better image");
    w.clock.now += 1000;
    const before = w.snapshot();
    await expect(w.run({ ...MISSING, key: keyOf(10), after: pageKey(1), entry: "e1", apply: true })).rejects.toThrow(/already has a new page after page 3 \(co-test-001-img_0003_c0\)/);
    await expect(w.run({ ...MISSING, key: keyOf(10), after: "start", entry: null, apply: true })).rejects.toThrow(/after page 3/);
    expect(w.snapshot()).toBe(before);
  });

  it("refuses another gap for the very image already registered", async () => {
    await w.run({ ...MISSING, apply: true });
    w.clock.now += 1000;
    const before = w.snapshot();
    await expect(w.run({ ...MISSING, after: pageKey(1), entry: "e1", apply: true })).rejects.toThrow(/already has a new page after page 3 \(co-test-001-img_0003_c0\)/);
    await expect(w.run({ ...MISSING, after: "start", entry: null, apply: true })).rejects.toThrow(/after page 3/);
    expect(await w.run({ ...MISSING, apply: true })).toMatchObject({ alreadyRecorded: true });
    expect(w.snapshot()).toBe(before);
  });

  it("refuses the gap of a missing page whose request was withdrawn, and counts it, until the volume is published", async () => {
    await w.run({ ...MISSING, apply: true });
    w.db.exec("UPDATE retake_requests SET state = 'withdrawn', closed_at = 1, closed_by = 'op' WHERE id = 'missing'");
    w.db.exec("PRAGMA foreign_keys = OFF");
    insert(w.db, "retake_requests", { id: "missing-2", tenant_id: T, volume_id: "vol", page_id: "p4", problem: "missing", requested_by: "op", requested_at: 1 });
    w.objects.push({ fileName: keyOf(10), contentLength: 2000 });
    w.local.sha256 = digest("another missing page");
    w.clock.now += 1000;
    const second = { ...MISSING, request: "missing-2", key: keyOf(10), apply: true };
    const before = w.snapshot();
    await expect(w.run(second)).rejects.toThrow(/Another missing page is already registered after page 3/);
    expect(w.snapshot()).toBe(before);
    for (let i = 0; i < 39; i += 1) {
      insert(w.db, "retake_requests", {
        id: `sent-${i}`, tenant_id: T, volume_id: "vol", page_id: "p1", problem: "blur", kind: "replace", stage: "sent", sent_at: 1, requested_by: "op", requested_at: 1,
      });
    }
    await expect(w.run({ ...second, after: pageKey(1), entry: "e1" })).rejects.toThrow(/already has 40 requests/);
    w.db.exec("DELETE FROM retake_requests WHERE id = 'sent-0'");
    expect((await w.run({ ...second, after: pageKey(1), entry: "e1" })).applied).toBe(true);
  });

  it("refuses a second missing page at a gap, and a 41st request of the volume", async () => {
    await w.run({ ...MISSING, apply: true });
    w.db.exec("PRAGMA foreign_keys = OFF");
    insert(w.db, "retake_requests", { id: "missing-2", tenant_id: T, volume_id: "vol", page_id: "p4", problem: "missing", requested_by: "op", requested_at: 1 });
    w.objects.push({ fileName: keyOf(10), contentLength: 2000 });
    w.local.sha256 = digest("another missing page");
    w.clock.now += 1000;
    const second = { ...MISSING, request: "missing-2", key: keyOf(10), apply: true };
    await expect(w.run(second)).rejects.toThrow(/Another missing page is already registered after page 3/);
    for (let i = 0; i < 39; i += 1) {
      insert(w.db, "retake_requests", {
        id: `sent-${i}`, tenant_id: T, volume_id: "vol", page_id: "p1", problem: "blur", kind: "replace", stage: "sent", sent_at: 1, requested_by: "op", requested_at: 1,
      });
    }
    await expect(w.run({ key: keyOf(10), apply: true })).rejects.toThrow(/already has 40 requests/);
    // The one registered already takes a better image.
    expect((await w.run({ ...MISSING, key: keyOf(10), apply: true })).applied).toBe(true);
  });

  it("meets two requests with one volume, one command after the other, once it is published again", async () => {
    await w.run({ apply: true });
    w.objects.push({ fileName: keyOf(10), contentLength: 2000 });
    w.local.sha256 = digest("a missing page");
    w.clock.now += 1000;
    await w.run({ ...MISSING, key: keyOf(10), apply: true });
    expect(pages()).toEqual([1, 2, 9, 10, 4].map(pageKey));

    // Dispatch is held until the two new images are approved; the openings that were not retaken keep their decisions.
    expect(await readCaptureQcPending(reader(w), T, [w.pv])).toEqual([w.pv]);
    const undecided = w.all(`SELECT DISTINCT captua_record_id AS id FROM capture_images i JOIN capture_deliveries d ON d.id = i.delivery_id AND d.state = 'registered'
      WHERE NOT EXISTS (SELECT 1 FROM capture_qc_decisions q WHERE q.delivery_id = d.id AND q.captua_record_id = i.captua_record_id) ORDER BY id`).map((r) => r.id);
    expect(undecided).toHaveLength(2);
    expect(undecided).toContain(12);
    approve(w, undecided.slice(0, 1));
    expect(await readCaptureQcPending(reader(w), T, [w.pv])).toEqual([w.pv]);
    approve(w, undecided.slice(1));
    expect(await readCaptureQcPending(reader(w), T, [w.pv])).toEqual([]);

    await publishAgain(w);
    const requests = w.all("SELECT id, state, stage, entry_id, inserted_page_ids FROM retake_requests ORDER BY id");
    const [added] = w.all("SELECT id FROM volume_pages WHERE position = 4");
    expect(requests).toEqual([
      expect.objectContaining({ id: "blank", state: "open", stage: "waiting" }),
      expect.objectContaining({ id: "blur", state: "met" }),
      expect.objectContaining({ id: "missing", state: "met", entry_id: "e2", inserted_page_ids: JSON.stringify([added.id]) }),
    ]);
    expect(w.all("SELECT id, position FROM volume_pages ORDER BY position").filter((r) => r.id !== added.id)).toEqual([
      { id: "p1", position: 1 }, { id: "p2", position: 2 }, { id: "p3", position: 3 }, { id: "p4", position: 5 },
    ]);
    expect(w.all("SELECT image_url FROM volume_pages WHERE position = 3")).toEqual([{ image_url: "https://i.example.test/again/3" }]);
    expect(w.all("SELECT id, start_page FROM entries ORDER BY position")).toEqual([{ id: "e1", start_page: 1 }, { id: "e2", start_page: 4 }]);
  });

  it("refuses an object that is absent, of another size, elsewhere or already the volume's", async () => {
    await expect(w.run({ key: keyOf(8) })).rejects.toThrow(/no object/);
    w.local.bytes = 1999;
    await expect(w.run()).rejects.toThrow(/has 2000 bytes and the file new.jpg has 1999/);
    await expect(w.run({ key: `${SLUG}/another/captures/${fileOf(9)}` })).rejects.toThrow(/not under the volume's prefix/);
    await expect(w.run({ key: keyOf(3) })).rejects.toThrow(/already an object of the volume/);
  });

  it("refuses an apply without the operator's B2 credentials, and says the bucket is unchecked without one", async () => {
    w.providers.b2 = null;
    expect((await w.run()).inventory).toBe("unchecked");
    await expect(w.run({ apply: true })).rejects.toThrow(/B2 credentials/);
  });

  it("refuses the wrong page, a gap inside an opening, and a missing or misplaced entry", async () => {
    await expect(w.run({ replaces: pageKey(1) })).rejects.toThrow(/not the page the request is on/);
    await expect(w.run({ replaces: "none" })).rejects.toThrow(/no page none/);
    await expect(w.run({ ...MISSING, after: pageKey(2) })).rejects.toThrow(/between the two pages of one opening/);
    await expect(w.run({ ...MISSING, entry: null })).rejects.toThrow(/Name with --entry/);
    await expect(w.run({ ...MISSING, after: pageKey(1) })).rejects.toThrow(/Name with --entry/);
  });

  it("refuses a request no image can meet, and one given the other kind's page", async () => {
    await expect(w.run({ request: "blank" })).rejects.toThrow(/cannot fix this problem/);
    await expect(w.run({ replaces: null, after: pageKey(3) })).rejects.toThrow(/--replaces/);
    await expect(w.run({ ...MISSING, after: null, replaces: pageKey(3) })).rejects.toThrow(/--after/);
    await expect(w.run({ request: "none" })).rejects.toThrow(/no open retake request/);
  });

  it("refuses a volume being processed again, one a scanner handed over, and one without a page list", async () => {
    await w.run({ apply: true });
    w.db.exec("PRAGMA foreign_keys = OFF");
    insert(w.db, "pipeline_run_volumes", {
      id: "rv2", run_id: "run2", tenant_id: T, pipeline_volume_id: w.pv, declaration_id: "d", job_index: 0, chunk_index: 0, reference_code: STEM,
      tile_root: STEM, expected_count: 4, resolved_recipe: "{}", created_at: NOW + 1,
    });
    await expect(w.run(MISSING)).rejects.toThrow(/being processed again/);
    w.db.exec("UPDATE capture_deliveries SET route = 'link', scanner_id = 's'");
    await expect(w.run(MISSING)).rejects.toThrow(/handed over by a scanner/);
    w.db.exec("DELETE FROM pipeline_published_pages");
    await expect(w.run(MISSING)).rejects.toThrow(/did not process this volume/);
  });
});

describe("a volume whose next delivery waits for a page", () => {
  /** Registers a manifest whose spread has its left page only, and asks for a new image of it. */
  async function halfRejected(): Promise<void> {
    w.db.exec(`UPDATE pipeline_volumes SET state = 'received', reopened_at = ${NOW}`);
    const raw = structuredClone(MANIFEST) as any;
    raw.id = "3f0c9a52-7d1e-4b8a-9c3e-222222222222";
    Object.assign(raw.volumes[0].records[1], { status: "rejected", rejectionNote: "The right page is blurred", images: [image(2, "left")] });
    w.clock.now += 1000;
    const { volumes } = await runCaptureRegister(
      { file: "m2.json", raw },
      { target: "staging", tenant: SLUG, actorEmail: EMAIL, apply: true, confirmProduction: false, allowCaptured: false },
      w.providers,
      () => {},
    );
    expect(volumes[0].action).toBe("replace");
    insert(w.db, "retake_requests", { id: "left", tenant_id: T, volume_id: "vol", page_id: "p2", problem: "blur", requested_by: "op", requested_at: 1 });
    w.clock.now += 1000;
  }
  const LEFT = { request: "left", replaces: pageKey(2), apply: true } as const;

  it("keeps an opening rejected when one of its pages is replaced and the other is still to come", async () => {
    await halfRejected();
    const { deliveryId } = await w.run(LEFT);
    const [row] = w.all(`SELECT records FROM capture_deliveries WHERE id = '${deliveryId}'`);
    expect((JSON.parse(row.records) as any[]).find((r) => r.captuaRecordId === 12)).toMatchObject({ status: "rejected", rejectionNote: "The right page is blurred" });
    expect(w.all(`SELECT role, capture_key FROM capture_images WHERE delivery_id = '${deliveryId}' AND captua_record_id = 12`)).toEqual([{ role: "left", capture_key: keyOf(9) }]);
    expect(w.all("SELECT stage FROM retake_requests WHERE id = 'left'")).toEqual([{ stage: "sent" }]);
  });

  it("is refused a delivery that would lack a published page of an opening up for review", async () => {
    await halfRejected();
    w.db.exec("UPDATE capture_deliveries SET records = replace(records, 'rejected', 'in_review') WHERE state = 'registered'");
    const before = w.snapshot();
    const err = await w.run(LEFT).then(() => null, (e) => e);
    expect(err?.message).toMatch(/refused/);
    expect(err.problems).toEqual([expect.stringMatching(/published with pages this handover lacks: record 12$/)]);
    expect(w.snapshot()).toBe(before);
  });
});

describe("a later manifest of the volume, registered from its file", () => {
  const register = (change: (records: any[]) => any[]) => {
    const raw = structuredClone(MANIFEST) as any;
    raw.id = "3f0c9a52-7d1e-4b8a-9c3e-111111111111";
    raw.volumes[0].records = change(raw.volumes[0].records).map((r, i) => ({ ...r, sequence: i + 1 }));
    return runCaptureRegister(
      { file: "m2.json", raw },
      { target: "staging", tenant: SLUG, actorEmail: EMAIL, apply: false, confirmProduction: false, allowCaptured: false },
      w.providers,
      () => {},
    );
  };

  it("is set aside when it lacks a published opening or has two in another order", async () => {
    w.db.exec(`UPDATE pipeline_volumes SET state = 'received', reopened_at = ${NOW}`);
    expect((await register((r) => r.slice(1))).volumes[0]).toMatchObject({ action: "skip", reason: "published_opening_missing", detail: [expect.stringMatching(/record 11$/)] });
    expect((await register(([a, b, c]) => [b, a, c])).volumes[0]).toMatchObject({ action: "skip", reason: "published_order_changed", detail: [expect.stringMatching(/record 11$/)] });
    expect((await register((r) => r)).volumes[0].action).toBe("replace");
  });

  it("names the published openings it lacks beside what else is wrong with it", async () => {
    w.db.exec(`UPDATE pipeline_volumes SET state = 'received', reopened_at = ${NOW}`);
    const [v] = (await register((r) => r.map((x) => ({ ...x, status: "excluded" })))).volumes;
    expect(v).toMatchObject({ action: "skip", reason: "rejected" });
    expect(v.detail).toEqual([expect.stringMatching(/has an image/), expect.stringMatching(/records 11, 12, 14$/)]);
  });
});

describe("its arguments", () => {
  const base = "capture retake --target staging --tenant sbmal --actor-email a@b.test --request q --file f.jpg --key k".split(" ");
  it("takes one of --replaces and --after, and refuses what it does not know", () => {
    expect(parseRetakeArgs([...base, "--after", "start", "--entry", "e"])).toMatchObject({ after: "start", replaces: null, entry: "e", apply: false });
    expect(parseRetakeArgs([...base, "--replaces", "p", "--apply"])).toMatchObject({ replaces: "p", apply: true });
    expect(() => parseRetakeArgs(base)).toThrow(/--replaces or --after/);
    expect(() => parseRetakeArgs([...base, "--replaces", "p", "--after", "q"])).toThrow(/not both/);
    expect(() => parseRetakeArgs([...base, "--replaces", "p", "--force"])).toThrow(/Unknown argument/);
  });
});

// @version v0.12.0
