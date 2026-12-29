/**
 * Tests — listing and deleting replaced image sets
 *
 * This suite pins `fisqua capture old-tiles` against an in-memory SQLite
 * database built from every migration file, with fakes for B2, R2 and
 * the public addresses. One volume was published three times: its sets
 * `X` and `X--r2` were replaced, and `X--r3` is the current one.
 *
 *   - The list gives date, files and size, deletes nothing and writes
 *     nothing to the database.
 *   - A set is kept while its date is recent or unknown, while a
 *     publication, run, page check or rebuild concerns it, when it is
 *     another volume's or outside the workspace's prefix, when the bucket
 *     is not the target's, and when something could not be checked.
 *   - An address in any table searched keeps it, and so does one in a
 *     manifest or an export file; `X--r2` never keeps `X`.
 *   - A deletion needs the list as written, the phrase typed and the
 *     confirmation of production. It deletes every version of the set's
 *     two folders that the list has and nothing else, records who did it, stops at the
 *     first set that differs, and can be finished after a failure.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { carryKey } from "../../app/lib/export/json-array-upload.server";
import { databaseReferences, NOT_SEARCHED, referenceTables, rootsOfFile, ROWS_PER_STATEMENT, WRITTEN_WHILE_RUNNING } from "../../scripts/lib/capture-cli/image-references";
import { BOUND_MANIFEST_BUCKETS, CLOUDFLARE_ACCOUNT, EXPORT_BUCKETS, runCaptureOldTiles, type OldTilesOptions, type OldTilesProviders } from "../../scripts/lib/capture-cli/old-tiles";
import { parseOldTilesArgs } from "../../scripts/lib/capture-cli/run";
import { isReadOnlySql } from "../../scripts/lib/d1-cli";
import { r2ObjectsFromEnv } from "../../scripts/lib/r2-objects";
import { b2Client } from "../../scripts/lib/tenant-storage";
import { d1Read } from "./d1-limits";
import { fakeWorld, FAKE_B2_S3, FAKE_R2_S3, FAKE_TENANT_ID, type FakeB2File } from "./tenant-storage-fakes";

const SLUG = "sbmal";
const T = FAKE_TENANT_ID;
const X = "co-test-001";
const EMAIL = "admin@example.test";
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const IMAGES = `https://iiif.acme.example.test/${SLUG}`;
const MANIFESTS = "https://manifests.acme.example.test";
const DRIZZLE = fileURLToPath(new URL("../../drizzle/", import.meta.url));
const MIGRATIONS = readdirSync(DRIZZLE).filter((f) => f.endsWith(".sql")).sort().map((f) => readFileSync(`${DRIZZLE}${f}`, "utf8"));
const md5 = (text: string | Uint8Array) => createHash("md5").update(text).digest("hex");

function insert(db: DatabaseSync, table: string, row: Record<string, unknown>): void {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(Object.values(row) as any[]));
}

// The migrations run once; each test opens a copy of the database they give.
const FOLDER = mkdtempSync(join(tmpdir(), "old-tiles-"));
const MIGRATED = join(FOLDER, "migrated.db");
{
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  db.exec(`VACUUM INTO '${MIGRATED}'`);
  db.close();
}
afterAll(() => rmSync(FOLDER, { recursive: true }));

function world() {
  const file = join(FOLDER, "test.db");
  copyFileSync(MIGRATED, file);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY");
  // Rows here stand alone: the parents a test does not need are left out.
  db.exec("PRAGMA foreign_keys = OFF; DELETE FROM tenants WHERE slug = 'sbmal'");
  db.exec("UPDATE federations SET manifest_endpoint = NULL, manifest_bucket = NULL, manifest_base_url = NULL");
  const federation = db.prepare("SELECT id FROM federations WHERE slug = 'ampl'").get() as { id: string };
  insert(db, "tenants", { id: T, slug: SLUG, name: "Test", federation_id: federation.id, descriptive_standard: "isadg", digitization_enabled: 1, created_at: 1, updated_at: 1 });
  insert(db, "users", { id: "admin", tenant_id: T, email: EMAIL, name: "Admin", is_admin: 1, created_at: 1, updated_at: 1 });
  const volume = (id: string, code: string, root: string) =>
    insert(db, "pipeline_volumes", {
      id, tenant_id: T, description_id: `desc-${id}`, reference_code: code, kind: "volume_run", state: "published", masters_backend: "b2",
      masters_endpoint: FAKE_B2_S3, masters_bucket: "acme-masters", masters_prefix: `${SLUG}/${code}/`, expected_count: 1,
      recipe_scope_description_id: "scope", current_tile_root: root, created_at: 1, updated_at: 1,
    });
  const run = (n: number, volumeId: string, root: string) => {
    insert(db, "pipeline_runs", {
      id: `run-${n}`, tenant_id: T, kind: "volume_run", purpose: "wave", status: "completed", user_id: "admin", runner_image: `runner@sha256:${"0".repeat(64)}`,
      script_version: "v1", arch: "x64", max_review_frac: 0.1, spec_key: `k${n}`, spec_sha256: "0".repeat(64), spec_url_expires_at: 5,
      callback_token_hash: String(n).repeat(64), token_expires_at: 10, token_revoked_at: 9, chunk_count: 1, volume_count: 1, created_at: 1,
    });
    insert(db, "pipeline_run_volumes", {
      id: `rv-${n}`, run_id: `run-${n}`, tenant_id: T, pipeline_volume_id: volumeId, declaration_id: "d", job_index: 0, chunk_index: 0,
      reference_code: X, tile_root: root, expected_count: 1, resolved_recipe: "{}", created_at: 1,
    });
  };
  const publication = (n: number, volumeId: string, at: number | null, previous: string[] | null, over: Record<string, unknown> = {}) =>
    insert(db, "pipeline_publications", {
      id: `pub-${n}`, tenant_id: T, pipeline_volume_id: volumeId, run_id: `run-${n}`, run_volume_id: `rv-${n}`, user_id: "admin", status: "published",
      claim_id: `c${n}`, canonical_url: `${MANIFESTS}/${SLUG}/iiif/${X}/manifest.json`, canonical_key: `${SLUG}/iiif/${X}/manifest.json`,
      manifest_sha256: "0".repeat(64), canonical_expect: "{}", claimed_at: 1, published_at: at,
      previous_image_roots: previous && JSON.stringify(previous), ...over,
    });
  volume("pv", X, `${X}--r3`);
  run(1, "pv", X);
  run(2, "pv", `${X}--r2`);
  run(3, "pv", `${X}--r3`);
  publication(1, "pv", NOW - 400 * DAY, null, { superseded_at: NOW - 200 * DAY });
  publication(2, "pv", NOW - 200 * DAY, [`${IMAGES}/${X}`], { superseded_at: NOW - 100 * DAY });
  publication(3, "pv", NOW - 100 * DAY, [`${IMAGES}/${X}--r2`]);

  const w = fakeWorld();
  w.world.d1.federations[0] = {
    ...w.world.d1.federations[0],
    pipeline_delivery_endpoint: FAKE_B2_S3, pipeline_tiles_bucket: "acme-iiif-tiles", pipeline_masters_bucket: "acme-masters",
    pipeline_image_base_url: "https://iiif.acme.example.test", manifest_endpoint: FAKE_R2_S3, manifest_bucket: "acme-manifests",
    manifest_base_url: MANIFESTS, storage_secret_prefix: "FEDERATION_ACME",
  };
  const tag = (env: string) => ({ "fisqua-role": "tiles", "fisqua-env": env, "fisqua-federation": "acme" });
  const bucket = { bucketId: "tiles", bucketName: "acme-iiif-tiles", bucketType: "allPublic", corsRules: [], bucketInfo: tag("staging") };
  w.world.b2.buckets.set("acme-iiif-tiles", bucket);
  const stored: FakeB2File[] = [];
  for (const root of [X, `${X}--r2`, `${X}--r3`]) {
    stored.push(
      { fileName: `${SLUG}/${root}/p1/info.json`, contentLength: 100, fileId: `${root}-old` },
      { fileName: `${SLUG}/${root}/p1/info.json`, contentLength: 100, fileId: `${root}-new` },
      { fileName: `${SLUG}/${root}/p1/0.jpg`, contentLength: 1000 },
      { fileName: `${SLUG}/${root}/p1/gone.jpg`, contentLength: 0, action: "hide" },
      { fileName: `${SLUG}/ocr/${root}/p1.txt`, contentLength: 10 },
    );
  }
  stored.push({ fileName: `other/${X}/p1/0.jpg`, contentLength: 1 });
  w.world.b2.files.set("tiles", stored);

  const objects = new Map<string, string | Uint8Array>([
    [`acme-manifests/${SLUG}/iiif/${X}/manifest.json`, `{"id":"${IMAGES}/${X}--r3/p1"}`],
    [`${EXPORT_BUCKETS.staging}/${SLUG}/descriptions-${X}.json`, `[{"iiif_manifest_url":"${MANIFESTS}/${SLUG}/iiif/${X}/manifest.json"}]`],
    [`${EXPORT_BUCKETS.staging}/${SLUG}/children/${X}.json`, "[]"],
  ]);
  const reads: string[] = [];
  /** Addresses that answer with something other than the stored bytes. */
  const stale = new Map<string, string>();
  const files = new Map<string, string>();
  const statements: string[] = [];
  const state = { typed: "", asked: [] as string[], beforeAsk: () => {} };
  let n = 0;
  const providers: OldTilesProviders = {
    d1: w.providers.d1,
    b2: w.providers.b2,
    cloudflareAccount: "fakeaccount",
    write: async (sql) => {
      if (Buffer.byteLength(sql) > 100_000) throw new Error("statement too long");
      statements.push(sql);
      db.exec(sql);
    },
    r2: {
      account: "fakeaccount",
      list: async (b, prefix) =>
        [...objects].filter(([k]) => k.startsWith(`${b}/${prefix}`)).map(([k, body]) => ({ key: k.slice(b.length + 1), etag: md5(body) })),
      read: async (b, key) => {
        reads.push(`${b}/${key}`);
        const body = objects.get(`${b}/${key}`);
        return body === undefined ? null : (async function* () {
          yield Buffer.from(body as string);
        })();
      },
    },
    fetchPublic: async (url) => {
      const key = url.slice(MANIFESTS.length + 1).split("?")[0];
      reads.push(`public/${key}`);
      const body = stale.get(key) ?? objects.get(`acme-manifests/${key}`);
      return body === undefined ? null : Buffer.from(body as string);
    },
    ask: async (question) => {
      state.asked.push(question);
      state.beforeAsk();
      return state.typed;
    },
    sleep: async () => {},
    rows: async (sql) => {
      if (Buffer.byteLength(sql) > 100_000) throw new Error("statement too long");
      statements.push(sql);
      return d1Read(db, sql);
    },
    writeFile: (path, text) => void files.set(path, text),
    createFile: (path, text) => void files.set(path, text),
    readFile: (path) => files.get(path) ?? "",
    now: () => NOW,
    newId: () => `${(++n).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
  };
  const lines: string[] = [];
  const exec = (over: Partial<OldTilesOptions> = {}) =>
    runCaptureOldTiles({ target: "staging", tenant: SLUG, list: null, actorEmail: EMAIL, confirmProduction: false, ...over }, providers, (l) => void lines.push(l));
  const list = async () => {
    const before = new Set(files.keys());
    await exec();
    return [...files.keys()].find((f) => !before.has(f) && !f.includes("-contents-")) as string;
  };
  const sets = async () => new Map((await exec()).list.sets.map((s) => [s.root ?? s.address, s]));
  const names = () => (w.world.b2.files.get("tiles") as FakeB2File[]).map((f) => f.fileName);
  const deletions = () => db.prepare("SELECT * FROM pipeline_image_set_deletions ORDER BY image_root").all() as Array<Record<string, any>>;
  return { db, w, volume, run, publication, objects, stale, reads, files, statements, state, providers, lines, exec, list, sets, names, deletions, bucket, tag };
}

let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world();
});
afterEach(() => w.db.close());
const reasons = async (root = X) => (await w.sets()).get(root)?.reasons.join("; ");
const otherFederation = (values: Record<string, unknown>) =>
  insert(w.db, "federations", { id: "f2", slug: "beta", name: "Beta", lead_tenant_id: T, created_at: 1, ...values });
const refusal = (p: Promise<unknown>) => p.then(() => "", (e: Error & { problems?: string[] }) => [e.message, ...(e.problems ?? [])].join("\n"));

describe("the list", () => {
  it("gives each replaced set with its date, files and size, and changes nothing", async () => {
    const before = w.names();
    const sets = await w.sets();
    expect([...sets.keys()].sort()).toEqual([X, `${X}--r2`]);
    expect(sets.get(X)).toMatchObject({
      referenceCode: X, publicationId: "pub-2", replacedAt: NOW - 200 * DAY, deletable: true, reasons: [], stored: { files: 4, versions: 5, bytes: 1210 },
    });
    expect(sets.get(`${X}--r2`)).toMatchObject({ publicationId: "pub-3", replacedAt: NOW - 100 * DAY, deletable: true });
    expect(w.names()).toEqual(before);
    expect(w.deletions()).toEqual([]);
    expect(w.statements.every(isReadOnlySql)).toBe(true);
    expect(w.lines.join("\n")).toContain("2 replaced image sets, 2 can be deleted (2.4 kB)");
  });

  it("keeps a set replaced 90 days ago or less, or on an unknown date", async () => {
    w.db.exec(`UPDATE pipeline_publications SET published_at = ${NOW - 90 * DAY} WHERE id = 'pub-2'`);
    expect(await reasons()).toBe("it was replaced less than 90 days ago");
    w.db.exec("PRAGMA ignore_check_constraints = ON; UPDATE pipeline_publications SET published_at = NULL WHERE id = 'pub-2'");
    expect(await reasons()).toBe("the date it was replaced is not recorded");
  });

  it("searches the rows and the files only for a set old enough to delete", async () => {
    const searched = async () => {
      w.statements.length = 0;
      w.reads.length = 0;
      await w.sets();
      return [w.statements.some((s) => s.includes('FROM "comments"')), w.reads.length > 0];
    };
    w.objects.set("acme-manifests/doc.json", "{}");
    expect(await searched()).toEqual([true, true]);
    w.db.exec(`UPDATE pipeline_publications SET published_at = ${NOW - DAY}`);
    expect(await searched()).toEqual([false, false]);
  });

  it("waits after a heavy statement of the search", async () => {
    const waits: number[] = [];
    let at = NOW;
    const { rows } = w.providers;
    w.providers.now = () => at;
    w.providers.sleep = async (ms) => void waits.push(ms);
    w.providers.rows = async (sql) => {
      at += sql.includes('FROM "comments"') ? 1_500 : 900;
      return rows(sql);
    };
    await w.sets();
    expect(new Set(waits)).toEqual(new Set([2_000]));
  });

  it("does not take a failed publication as a replacement", async () => {
    w.db.exec("UPDATE pipeline_publications SET status = 'failed', published_at = NULL WHERE id = 'pub-2'");
    expect((await w.sets()).has(X)).toBe(false);
  });

  it("keeps a set the pipeline still concerns", async () => {
    const cases: Array<[string, string, RegExp]> = [
      [`UPDATE pipeline_volumes SET current_tile_root = '${X}'`, `UPDATE pipeline_volumes SET current_tile_root = '${X}--r3'`, /current set of a volume/],
      ["UPDATE pipeline_run_volumes SET pipeline_volume_id = 'pv2' WHERE id = 'rv-1'", "UPDATE pipeline_run_volumes SET pipeline_volume_id = 'pv' WHERE id = 'rv-1'", /no run of the volume made it; it belongs to another volume/],
      [`UPDATE pipeline_runs SET status = 'halted', token_revoked_at = NULL, token_expires_at = ${NOW + 1} WHERE id = 'run-1'`, "UPDATE pipeline_runs SET status = 'completed', token_revoked_at = 9 WHERE id = 'run-1'", /can still write/],
      ["UPDATE pipeline_publications SET run_volume_id = 'rv-1' WHERE id = 'pub-3'", "UPDATE pipeline_publications SET run_volume_id = 'rv-3' WHERE id = 'pub-3'", /publication that stands/],
      ["INSERT INTO volume_page_changes (id, tenant_id, volume_id, publication_id, page_map, state, created_at) VALUES ('c', '" + T + "', 'v', 'pub-3', '{}', 'manifests', 1)", "DELETE FROM volume_page_changes", /being rebuilt/],
      ["INSERT INTO pipeline_page_checks (id, tenant_id, pipeline_volume_id, run_id, created_at) VALUES ('k', '" + T + "', 'pv', 'run-1', 1)", "DELETE FROM pipeline_page_checks", /page check/],
    ];
    for (const [change, undo, expected] of cases) {
      w.db.exec(change);
      expect(await reasons()).toMatch(expected);
      w.db.exec(undo);
      expect(await reasons()).toBe("");
    }
    w.db.exec("INSERT INTO pipeline_page_checks (id, tenant_id, pipeline_volume_id, run_id, origin, created_at) VALUES ('k', '" + T + "', 'pv', 'run-1', 'change', 1)");
    expect(await reasons(), "changes marked on the published volume and not sent").toBe("");
    w.publication(4, "pv", null, null, { status: "claimed", run_volume_id: "rv-3" });
    expect(await reasons()).toBe("the volume is being published");
  });

  it("keeps an address outside the workspace's prefix", async () => {
    const outside = [`https://old.example.test/${X}`, `${IMAGES}/a/b`, `https://iiif.acme.example.test/other/${X}`];
    w.db.prepare("UPDATE pipeline_publications SET previous_image_roots = ? WHERE id = 'pub-2'").run(JSON.stringify(outside));
    const sets = await w.sets();
    for (const address of outside) expect(sets.get(address)).toMatchObject({ root: null, deletable: false });
  });

  it("stops in a workspace with a volume or a set in the folder of the page text", async () => {
    const changes = [
      "UPDATE pipeline_volumes SET reference_code = 'ocr'",
      "UPDATE pipeline_volumes SET current_tile_root = 'ocr'",
      "UPDATE pipeline_run_volumes SET tile_root = 'ocr' WHERE id = 'rv-1'",
      `UPDATE pipeline_publications SET previous_image_roots = '["${IMAGES}/ocr"]' WHERE id = 'pub-2'`,
      `UPDATE pipeline_publications SET previous_image_roots = '["${IMAGES}/ocr/${X}"]' WHERE id = 'pub-2'`,
    ];
    for (const change of changes) {
      w = world();
      w.db.exec(change);
      expect(await refusal(w.exec())).toMatch(/images in the folder ocr/);
    }
  });

  it("stops when the credentials are of another account, before anything is listed", async () => {
    const r2 = w.providers.r2!;
    const b2 = w.providers.b2!;
    let listings = 0;
    const list = async () => { listings += 1; return []; };
    w.providers.r2 = { ...r2, list, account: "another" };
    expect(await refusal(w.exec())).toMatch(/CLOUDFLARE_ACCOUNT_ID is not the account/);
    w.providers.r2 = { ...r2, list };
    otherFederation({ manifest_bucket: "beta-manifests", manifest_endpoint: "https://another.r2.cloudflarestorage.com" });
    expect(await refusal(w.exec())).toMatch(/federation beta are at https:\/\/another/);
    w.db.exec("DELETE FROM federations WHERE id = 'f2'");
    w.providers.b2 = { ...b2, account: async () => ({ s3ApiUrl: "https://s3.other.example.test", downloadUrl: "" }) };
    expect(await refusal(w.exec())).toMatch(/B2 credentials are for/);
    expect(listings).toBe(0);
  });

  it("keeps every set when the bucket is not tagged as the target's", async () => {
    w.bucket.bucketInfo = w.tag("production");
    expect(await reasons()).toMatch(/not tagged as the staging tiles bucket/);
  });

  it("says what it could not check without credentials, and keeps every set", async () => {
    w.providers.b2 = null;
    w.providers.r2 = null;
    expect(await reasons()).toBe("the manifest and export files were not checked (no Cloudflare credentials); its files were not counted (no B2 credentials)");
  });
});

describe("what refers to a set", () => {
  const address = `${IMAGES}/${X}/p1/full/max/0/default.jpg`;
  const LATER = `${IMAGES}/${X}--r2/p1/full/max/0/default.jpg`;
  const rows: Array<[string, (url: string) => Record<string, unknown>]> = [
    ["volume_pages", (u) => ({ id: "p", tenant_id: "another", volume_id: "v", position: 1, image_url: u, width: 1, height: 1, created_at: 1 })],
    ["volumes", (u) => ({ id: "v", tenant_id: T, project_id: "p", name: "V", reference_code: "x", manifest_url: u, page_count: 1, created_at: 1, updated_at: 1 })],
    ["pending_manifests", (u) => ({ tenant_id: T, description_id: "d", endpoint: "e", bucket: "b", key_prefix: "k", base_url: "u", object_key: "o", body: JSON.stringify({ id: u }), created_at: 1 })],
    ["query_tasks", (u) => ({ task_id: "t", tenant_id: T, query_kind: "reading", area: "records", payload: JSON.stringify({ crops: [{ canvasId: u }] }), created_at: 1 })],
    ["tasks", (u) => ({ id: "t", tenant_id: T, project_id: "p", kind: "records.reading", subject_type: "description", subject_id: "d", origin_kind: "program", origin_label: "Fisqua", state: "backlog", result: JSON.stringify({ u }), write_id: "w", created_at: 1, updated_at: 1 })],
    ["drafts", (u) => ({ id: "d", tenant_id: T, record_id: "r", record_type: "description", user_id: "admin", snapshot: JSON.stringify({ notes: `see "${u}"` }), updated_at: 1 })],
    ["entries", (u) => ({ id: "e", tenant_id: T, volume_id: "v", position: 0, start_page: 1, internal_notes: u, created_at: 1, updated_at: 1 })],
    ["changelog", (u) => ({ id: "c", record_id: "r", record_type: "description", user_id: "admin", diff: JSON.stringify({ notes: { old: u, new: "" } }), created_at: 1 })],
    ["ocr_pages", (u) => ({ id: "o", tenant_id: T, description_id: "d", page_seq: 1, text: "", alto_key: u.replace("https://iiif.acme.example.test/sbmal/", "sbmal/ocr/"), created_at: 1 })],
  ];

  it.each(rows)("finds an address in %s, and not that of a later set", async (table, row) => {
    insert(w.db, table, row(LATER));
    expect(await reasons()).toBe("");
    expect(await reasons(`${X}--r2`)).toBe(`named in the table ${table} (1 row)`);
    w = world();
    insert(w.db, table, row(address));
    expect(await reasons()).toBe(`named in the table ${table} (1 row)`);
  });

  // `X--r2` is in none of these as it stands.
  const inJson = (text: string) => JSON.stringify(text).replaceAll("/", "\\/");
  const later = `${IMAGES}/${X}--r2/p1`;
  const encoded: Array<[string, string]> = [
    ["percent escapes", encodeURIComponent(later)],
    ["percent escapes twice", encodeURIComponent(encodeURIComponent(later))],
    ["a percent escape inside the name", later.replaceAll("-", "%2D")],
    ["Unicode escapes", later.replaceAll("/", "\\u002f").replaceAll("-", "\\u002D")],
    ["escaped slashes", inJson(later)],
    ["JSON inside JSON", inJson(inJson(later))],
    ["JSON with Unicode escapes inside JSON", JSON.stringify(JSON.stringify({ u: later }).replaceAll("/", "\\u002f"))],
    ["percent escapes inside Unicode escapes", later.replaceAll("/", "\\u00252F")],
    ["the slug escaped", later.replace(`${SLUG}/`, "%73bmal/")],
    ["a dot segment", later.replace(`${SLUG}/`, `${SLUG}/./`)],
    ["a dot segment in escaped slashes", inJson(later.replace(`${SLUG}/`, `${SLUG}/./`))],
  ];
  it.each(encoded)("finds an address with %s, in a row and in a file", async (_, text) => {
    insert(w.db, "volume_pages", rows[0][1](text));
    expect(await reasons()).toBe("");
    expect(await reasons(`${X}--r2`)).toBe("named in the table volume_pages (1 row)");
    w.db.exec("DELETE FROM volume_pages");
    w.objects.set("acme-manifests/doc.json", `{"id":"${text}"}`);
    expect(await reasons()).toBe("");
    expect(await reasons(`${X}--r2`)).toBe("named in the manifest file doc.json");
  });

  // Every one is an address of the same tile for a browser, as `new URL()` gives it.
  const PATH = `/${SLUG}/${X}--r2/p1`;
  const found = [
    `/${SLUG}/./${X}--r2/p1`,
    `/${SLUG}/%2e/${X}--r2/p1`,
    `/${SLUG}\\${X}--r2/p1`,
    `\\${SLUG}\\${X}--r2\\p1`,
    `/${SLUG}/.\\${X}--r2/p1`,
  ];
  const kept = [
    `/${SLUG}/other/../${X}--r2/p1`,
    `/${SLUG}/old%20scan/../${X}--r2/p1`,
    `/${SLUG}/old scan/../${X}--r2/p1`,
    `/${SLUG}/old%2Fscan/../${X}--r2/p1`,
    `/${SLUG}/old%2Fscan/%2E%2e/${X}--r2/p1`,
    `/${SLUG}/old%5Cscan/.%2e/${X}--r2/p1`,
    `/${SLUG}/a%2Fb/c%2Fd/../%2e/../${X}--r2/p1`,
    `/../../${SLUG}/a%2Fb/../${X}--r2/p1`,
    `/${SLUG}\\old%2Fscan\\..\\${X}--r2/p1`,
    `/${SLUG}/other/..\\${X}--r2/p1`,
    `/${SLUG}/old%2Fscan\\../${X}--r2/p1`,
    `/${SLUG}/old\\\\../../${X}--r2/p1`,
    `/${SLUG}/old "scan"/../${X}--r2/p1`,
    `/%${SLUG.charCodeAt(0).toString(16)}${SLUG.slice(1)}\\u0061/../${X}--r2/p1`,
  ];
  const written = (path: string) => {
    const url = `https://iiif.acme.example.test${path}`;
    expect(decodeURIComponent(new URL(url).pathname)).toBe(PATH);
    return [url, JSON.stringify(url), JSON.stringify(JSON.stringify({ url })), JSON.stringify(url).replaceAll("/", "\\u002f")];
  };
  it.each(found)("finds the address %s, in a row and in a file, also inside JSON", async (path) => {
    for (const [i, text] of written(path).entries()) {
      insert(w.db, "volume_pages", rows[0][1](text));
      const answer = await databaseReferences(w.providers.rows, SLUG, [X, `${X}--r2`]);
      expect([[...answer.found.keys()], answer.unread], `row ${i}`).toEqual([[`${X}--r2`], []]);
      w.db.exec("DELETE FROM volume_pages");
      const file = await rootsOfFile(SLUG, [Buffer.from(text)]);
      expect([file!.has(X), file!.has(`${X}--r2`)], `file ${i}`).toEqual([false, true]);
    }
  });

  it.each(kept)("keeps every set for the address %s, in a row or in a file, also inside JSON", async (path) => {
    for (const [i, text] of written(path).entries()) {
      insert(w.db, "volume_pages", rows[0][1](text));
      const { unread } = await databaseReferences(w.providers.rows, SLUG, [X]);
      expect(unread, `row ${i}`).toEqual(["row 1 of volume_pages"]);
      w.db.exec("DELETE FROM volume_pages");
      expect(await rootsOfFile(SLUG, [Buffer.from(text)]), `file ${i}`).toBeNull();
    }
  });

  it("finds a set followed by a backslash that could also begin an escape", async () => {
    const url = `${IMAGES}/${X}\\u0061/p1`;
    for (const text of [url, JSON.stringify(url), JSON.stringify(JSON.stringify({ url })), JSON.stringify(url).replaceAll("/", "\\u002f")]) {
      insert(w.db, "volume_pages", rows[0][1](text));
      expect([...(await databaseReferences(w.providers.rows, SLUG, [X])).found.keys()], text).toEqual([X]);
      w.db.exec("DELETE FROM volume_pages");
      expect((await rootsOfFile(SLUG, [Buffer.from(text)]))!.has(X), text).toBe(true);
    }
  });

  it("keeps every set for a step up in a later piece of a file than the slug", async () => {
    const filler = `"${"z".repeat(1_100_000)}"`;
    expect(await rootsOfFile(SLUG, [Buffer.from(`"${SLUG}/a`), Buffer.from(filler), Buffer.from(`/../${X}"`)])).toBeNull();
  });

  it("names the row and the file that keep every set, and keeps nothing for a step up without the slug", async () => {
    insert(w.db, "volume_pages", rows[0][1]("https://elsewhere.example.test/a/../b/p1"));
    w.objects.set("acme-manifests/doc.json", '{"id":"https://elsewhere.example.test/a/%2e%2e/b/p1"}');
    expect(await reasons()).toBe("");
    w.db.exec(`UPDATE volume_pages SET image_url = '${IMAGES}/a/../b'`);
    w.objects.set("acme-manifests/doc.json", `{"id":"${IMAGES}/a/%2e%2e/b"}`);
    expect(await reasons()).toBe("may be named where it cannot be read: row 1 of volume_pages, the file acme-manifests/doc.json");
  });

  it("leaves out the pieces of an unfinished export, and no other file", async () => {
    const half = Buffer.from("é").subarray(1);
    const at = `${EXPORT_BUCKETS.staging}/${SLUG}/`;
    const piece = carryKey("entity_links.json", crypto.randomUUID(), 12);
    w.objects.set(`${at}${piece}`, half);
    expect(await reasons()).toBe("");
    for (const other of ["entity_links.json", "entity_links.json.carry-1-1", `${piece}.json`]) {
      w.objects.set(`${at}${other}`, half);
      expect(await reasons()).toBe(`may be named where it cannot be read: the file ${at}${other}`);
      w.objects.delete(`${at}${other}`);
    }
  });

  it("finds a name that begins inside another", async () => {
    // The host ends with the slug, and so does the folder itself.
    const file = await rootsOfFile("org", [Buffer.from(`https://iiif.example.org/org/${X}/p1`)]);
    expect([...file!]).toContain(X);
    const page = rows[0][1];
    insert(w.db, "volume_pages", page(`https://iiif.example.org/org/${X}%2Fp1`));
    insert(w.db, "volume_pages", { ...page("https://iiif.example.test/org/x-org/x-orgb"), id: "q" });
    const { found } = await databaseReferences(w.providers.rows, "org", [X, "x-org"]);
    expect(found.get(X)?.get("volume_pages")).toBe(1);
    expect(found.get("x-org")?.get("volume_pages")).toBe(1);
  });

  it("finds an address after a NUL", async () => {
    const page = { id: "o", tenant_id: T, description_id: "d", page_seq: 1, text: "a\u0000b", alto_key: `${SLUG}/ocr/${X}--r2/p1.xml`, created_at: 1 };
    insert(w.db, "ocr_pages", page);
    expect(await reasons()).toBe("");
    expect(await reasons(`${X}--r2`)).toBe("named in the table ocr_pages (1 row)");
  });

  it("finds a row whose rowid is zero or less", async () => {
    insert(w.db, "volume_pages", rows[0][1](address));
    for (const rowid of [0, -5]) {
      w.db.exec(`UPDATE volume_pages SET rowid = ${rowid}`);
      expect(await reasons()).toBe("named in the table volume_pages (1 row)");
    }
  });

  it("stops when D1 leaves out a row or an answer, instead of taking it as nothing found", async () => {
    insert(w.db, "volume_pages", rows[0][1](encodeURIComponent(address)));
    const read = w.providers.rows;
    // Each: the reads it changes, and what the changed read gives.
    const cases: Array<[string, RegExp, (answer: Record<string, unknown>[]) => Record<string, unknown>[], RegExp]> = [
      ["an empty reread", /WHERE rowid IN/, () => [], /could not be read again/],
      ["a reread without its text", /WHERE rowid IN/, (a) => a.map((r) => ({ id: r.id })), /could not be read again/],
      ["no publications", /previous_image_roots\) j/, () => [], /incomplete answer/],
      ["one publication fewer", /previous_image_roots\) j/, (a) => a.slice(1), /incomplete answer/],
      ["no deletions", /FROM pipeline_image_set_deletions/, () => [], /incomplete answer/],
      ["no federations", /FROM federations WHERE id <>/, () => [], /incomplete answer/],
      ["a state without its counts", /AS under_way/, () => [{ own: 1 }], /state of .* could not be read/],
      ["no table size", /MAX\(rowid\)/, () => [{}], /size of .* could not be read/],
    ];
    for (const [name, which, change, expected] of cases) {
      w.providers.rows = async (sql) => (which.test(sql) ? change(await read(sql)) : read(sql));
      expect(await refusal(w.exec()), name).toMatch(expected);
    }
  });

  it("keeps every set while a federation has a manifest address and no bucket", async () => {
    otherFederation({ manifest_base_url: "https://manifests.beta.example.test" });
    expect(await reasons()).toBe("the federation beta has a manifest address and no recorded bucket, so its manifests were not checked");
  });

  it("finds an address at the end of a field, of a sentence and before any other character", async () => {
    for (const end of ["", ".", ". Then", "”", "*", "=", "É"]) {
      insert(w.db, "volume_pages", rows[0][1](`${IMAGES}/${X}${end}`));
      expect(await reasons()).toMatch(/volume_pages/);
      w.db.exec("DELETE FROM volume_pages");
    }
  });

  it("takes a row or a file whose escapes cannot be undone as naming every set", async () => {
    const deep = `%${"25".repeat(30)}2F`;
    insert(w.db, "volume_pages", rows[0][1](deep));
    expect(await reasons()).toBe("may be named where it cannot be read: row 1 of volume_pages");
    w.db.exec("DELETE FROM volume_pages");
    w.objects.set("acme-manifests/doc.json", deep);
    expect(await reasons()).toBe("may be named where it cannot be read: the file acme-manifests/doc.json");
  });

  it("searches every table of the schema but those left out by name", () => {
    const searched = referenceTables();
    const existing = new Set((w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name));
    for (const name of Object.keys(NOT_SEARCHED)) expect(existing).toContain(name);
    const of = (table: string) => searched.find((t) => t.table === table)?.columns;
    expect(of("comments")).toEqual(expect.arrayContaining(["text", "quote", "note"]));
    expect(of("proposal_tasks")).toContain("payload");
    expect(of("task_events")).toContain("result");
    expect(of("volume_page_changes")).toContain("page_map");
    expect(of("repositories")).toContain("hero_image_url");
    // The database has every table and column the search names.
    for (const { table, columns } of searched) w.db.prepare(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM ${table}`);
  });

  it("reads a large table in ranges, the last one open", async () => {
    const page = rows[0][1];
    insert(w.db, "volume_pages", page(address));
    insert(w.db, "volume_pages", { ...page(address), id: "q" });
    w.db.exec(`UPDATE volume_pages SET rowid = ${ROWS_PER_STATEMENT * 2 + 5} WHERE id = 'q'`);
    w.statements.length = 0;
    const { found } = await databaseReferences(w.providers.rows, SLUG, [X]);
    expect(found.get(X)?.get("volume_pages")).toBe(2);
    const read = w.statements.join("\n");
    expect(read).toContain(`WHERE rowid <= ${ROWS_PER_STATEMENT})`);
    expect(read).toMatch(new RegExp(`rowid > ${ROWS_PER_STATEMENT * 2}\\) `));
    for (const s of w.statements) expect(s.length).toBeLessThan(100_000);
  });

  it("keeps each statement under D1's limit with thousands of sets, and finds the last", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => `co-a-long-reference-code-${String(i).padStart(5, "0")}`);
    insert(w.db, "volume_pages", rows[0][1](`${IMAGES}/${many[4999]}/p1`));
    insert(w.db, "volume_pages", { ...rows[0][1](encodeURIComponent(`${IMAGES}/${many[4998]}/p1`)), id: "q" });
    const { found } = await databaseReferences(w.providers.rows, SLUG, many);
    expect([...found.keys()].sort()).toEqual([many[4998], many[4999]]);
    expect(found.get(many[4998])?.get("volume_pages")).toBe(1);
  });

  it("finds a manifest or an export file that names it", async () => {
    w.objects.set("acme-manifests/other/iiif/doc/manifest.json", `{"id":"${address}"}`);
    expect(await reasons()).toBe("named in the manifest file other/iiif/doc/manifest.json");
    w.objects.delete("acme-manifests/other/iiif/doc/manifest.json");
    w.objects.set(`${EXPORT_BUCKETS.staging}/${SLUG}/repositories.json`, `[{"hero_image_url":"${address}"}]`);
    expect(await reasons()).toBe(`named in the export file ${SLUG}/repositories.json`);
    w.objects.delete(`${EXPORT_BUCKETS.staging}/${SLUG}/repositories.json`);
    for (const key of [`${SLUG}/children/${X}.json`, "another/notes.json", "root.json"]) {
      w.objects.set(`${EXPORT_BUCKETS.staging}/${key}`, `["${address}"]`);
      expect(await reasons()).toBe(`named in the export file ${key}`);
      w.objects.delete(`${EXPORT_BUCKETS.staging}/${key}`);
    }
  });

  it("searches the manifest bucket of every federation, and the one the Worker is bound to", async () => {
    otherFederation({ manifest_bucket: "beta-manifests", manifest_endpoint: FAKE_R2_S3, manifest_base_url: "https://manifests.beta.example.test" });
    for (const bucket of ["beta-manifests", BOUND_MANIFEST_BUCKETS.staging]) {
      w.objects.set(`${bucket}/doc.json`, `{"id":"${address}"}`);
      expect(await reasons()).toBe("named in the manifest file doc.json");
      w.objects.delete(`${bucket}/doc.json`);
    }
  });

  it("reads a gzip file, and keeps every set for a file it cannot read", async () => {
    const key = "acme-manifests/doc.json";
    w.objects.set(key, gzipSync(`{"id":"${address}"}`));
    expect(await reasons()).toBe("named in the manifest file doc.json");
    const text = `{"id":"${address}"}`;
    for (const body of [brotliCompressSync(text), deflateSync(text), Buffer.from(text, "utf16le"), gzipSync(text).subarray(0, 40)]) {
      w.objects.set(key, body);
      expect(await reasons()).toBe("may be named where it cannot be read: the file acme-manifests/doc.json");
    }
  });

  it("does not trust a public answer that is not the stored manifest", async () => {
    const key = `${SLUG}/iiif/${X}/manifest.json`;
    w.stale.set(key, "{}");
    w.objects.set(`acme-manifests/${key}`, `{"id":"${address}"}`);
    expect(await reasons()).toBe(`named in the manifest file ${key}`);
  });

  it("finds a folder split between two pieces of a file, and does not take a cut name for a whole one", async () => {
    const text = Buffer.from(`${"é ".repeat(3000)}${IMAGES}/${X}%2D%2Dr2/p1 ${"y".repeat(3000)}`);
    const at = text.indexOf(SLUG);
    for (let cut = at; cut < at + 40; cut += 1) {
      expect([...(await rootsOfFile(SLUG, [text.subarray(0, cut), text.subarray(cut)]))!]).toEqual([`${X}--r2`]);
    }
    const long = Buffer.from(`"${"z".repeat(1_500_000)}"`);
    expect([...(await rootsOfFile(SLUG, [long, text, long]))!]).toEqual([`${X}--r2`]);
  });
});

describe("the deletion", () => {
  const PHRASE = `delete 2 sets of ${SLUG}`;
  const kept = () => w.names().filter((f) => f.includes("--r3") || f.startsWith("other/"));

  it("deletes every version of the sets listed and nothing else, and records it", async () => {
    const list = await w.list();
    const expected = kept();
    w.state.typed = PHRASE;
    expect((await w.exec({ list })).deleted.sort()).toEqual([X, `${X}--r2`]);
    expect(w.names()).toEqual(expected);
    expect(w.deletions()).toMatchObject([
      { image_root: X, publication_id: "pub-2", replaced_at: NOW - 200 * DAY, files: 4, versions: 5, bytes: 1210, started_by: "admin", finished_by: "admin", finished_at: NOW, list_sha256: JSON.parse(w.files.get(list) as string).digest },
      { image_root: `${X}--r2`, publication_id: "pub-3" },
    ]);
    expect((await w.sets()).size).toBe(0);
    // The same list again finds both deleted.
    expect((await w.exec({ list })).deleted).toEqual([]);
  });

  /** The list written again with a change and a digest that fits it. */
  const rewritten = (list: string, change: (sets: any[]) => void) => {
    const body = JSON.parse(w.files.get(list) as string);
    change(body.sets);
    body.digest = createHash("sha256").update(JSON.stringify([body.target, body.tenant, body.listedAt, body.sets])).digest("hex");
    w.files.set("rewritten.json", JSON.stringify(body));
    return "rewritten.json";
  };

  it("deletes only the folder it derives itself: a list with another root or address is refused", async () => {
    const list = await w.list();
    const before = w.names();
    w.state.typed = PHRASE;
    const root = rewritten(list, (sets) => (sets.find((s) => s.root === X).root = `${X}--r2`));
    expect(await refusal(w.exec({ list: root }))).toMatch(/the list gives it as co-test-001--r2/);
    const address = rewritten(list, (sets) => (sets.find((s) => s.root === X).address = `${IMAGES}/${X}--r2`));
    expect(await refusal(w.exec({ list: address }))).toMatch(/Stopped at co-test-001,/);
    expect(w.names()).toEqual(before);
    expect(w.deletions()).toEqual([]);
  });

  it("stops at a version the list does not have, a finished or a resumed run alike", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    const files = w.w.world.b2.files.get("tiles") as FakeB2File[];
    // The same names, count and size: only the id tells it.
    const replaced = files.find((f) => f.fileId === `${X}-new`)!;
    replaced.fileId = `${X}-other`;
    expect(await refusal(w.exec({ list }))).toMatch(/storage holds 1 version that the list does not have/);
    replaced.fileId = `${X}-new`;
    const b2 = w.providers.b2!;
    let left = 2;
    w.providers.b2 = { ...b2, deleteFileVersion: async (name, id) => {
      if (left-- <= 0) throw Object.assign(new Error("access denied"), { status: 401 });
      await b2.deleteFileVersion(name, id);
    } };
    await refusal(w.exec({ list }));
    w.providers.b2 = b2;
    (w.w.world.b2.files.get("tiles") as FakeB2File[]).push({ fileName: `${SLUG}/${X}/late.jpg`, contentLength: 1 });
    expect(await refusal(w.exec({ list }))).toMatch(/the first of sbmal\/co-test-001\/late\.jpg/);
    expect(w.names()).toContain(`${SLUG}/${X}/late.jpg`);
  });

  it("does not delete a version written after its last check, and says so", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    const b2 = w.providers.b2!;
    let first = true;
    w.providers.b2 = { ...b2, deleteFileVersion: async (name, id) => {
      if (first) (w.w.world.b2.files.get("tiles") as FakeB2File[]).push({ fileName: `${SLUG}/${X}/late.jpg`, contentLength: 1 });
      first = false;
      await b2.deleteFileVersion(name, id);
    } };
    expect(await refusal(w.exec({ list }))).toMatch(/1 version written during the deletion/);
    expect(w.names()).toContain(`${SLUG}/${X}/late.jpg`);
  });

  it("refuses contents that are not the ones listed", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    const { contents } = JSON.parse(w.files.get(list) as string).sets.find((s: any) => s.root === X);
    w.files.set(contents.file, "[]");
    expect(await refusal(w.exec({ list }))).toMatch(/does not hold the contents listed/);
  });

  it("sees a reference written after the full check", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    const before = w.names();
    const b2 = w.providers.b2!;
    // The versions are listed after the search of the database.
    w.providers.b2 = { ...b2, listFileVersions: async (id, prefix) => {
      if (prefix === `${SLUG}/${X}/`) insert(w.db, "comments", { id: `c${Math.random()}`, tenant_id: T, volume_id: "v", entry_id: "e", author_id: "admin", author_role: "lead", text: `see ${IMAGES}/${X}/p1`, created_at: 1, updated_at: 1 });
      return b2.listFileVersions(id, prefix);
    } };
    expect(await refusal(w.exec({ list }))).toMatch(/Stopped at co-test-001, [^]*named in the table comments/);
    expect(w.names()).toEqual(before);
    expect(w.deletions()).toEqual([]);
    const searched = referenceTables().map((t) => t.table);
    for (const table of WRITTEN_WHILE_RUNNING) expect(searched).toContain(table);
  });

  it("records a deletion with single statements, and not when the state changed since the check", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    w.providers.write = async () => { throw new Error("malformed JSON"); };
    const before = w.names();
    expect(await refusal(w.exec({ list }))).toMatch(/could not be recorded, so nothing of it was deleted/);
    expect(w.names()).toEqual(before);
    w.providers.write = async (sql) => {
      w.db.exec("UPDATE pipeline_runs SET status = 'halted', token_revoked_at = NULL, token_expires_at = 9000000000000 WHERE id = 'run-1'");
      w.db.exec(sql);
    };
    expect(await refusal(w.exec({ list }))).toMatch(/could not be recorded/);
    expect(w.names()).toEqual(before);
    expect(w.deletions()).toEqual([]);
  });

  it("deletes one set and leaves the one whose name begins with it", async () => {
    w.db.exec(`UPDATE pipeline_publications SET published_at = ${NOW - DAY} WHERE id = 'pub-3'`);
    const list = await w.list();
    w.state.typed = `delete 1 set of ${SLUG}`;
    await w.exec({ list });
    expect(w.names().filter((f) => f.includes(`${X}--r2/`))).toHaveLength(5);
    expect(w.names().filter((f) => f.startsWith(`${SLUG}/${X}/`) || f.startsWith(`${SLUG}/ocr/${X}/`))).toEqual([]);
  });

  it("deletes nothing without the phrase, with an edited list, for another workspace or without the production flag", async () => {
    const list = await w.list();
    const before = w.names();
    w.state.typed = "yes";
    expect(await refusal(w.exec({ list }))).toMatch(/Not confirmed/);
    w.state.typed = PHRASE;
    const body = JSON.parse(w.files.get(list) as string);
    w.files.set("edited.json", JSON.stringify({ ...body, sets: body.sets.slice(1) }));
    expect(await refusal(w.exec({ list: "edited.json" }))).toMatch(/is not a list as this command wrote it/);
    expect(await refusal(w.exec({ list, target: "production" }))).toMatch(/--confirm-production/);
    expect(await refusal(w.exec({ list, target: "production", confirmProduction: true }))).toMatch(/on staging/);
    expect(w.names()).toEqual(before);
    expect(w.deletions()).toEqual([]);
  });

  it("refuses a person who may not act in the workspace", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    w.db.exec("UPDATE users SET is_admin = 0 WHERE id = 'admin'");
    expect(await refusal(w.exec({ list }))).toMatch(/without digitization admin rights/);
    expect(w.state.asked).toEqual([]);
  });

  it("stops at the first set that is no longer as listed", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    const before = w.names();
    w.state.beforeAsk = () =>
      insert(w.db, "volume_pages", { id: "p", tenant_id: T, volume_id: "v", position: 1, image_url: `${IMAGES}/${X}/p1`, width: 1, height: 1, created_at: 1 });
    expect(await refusal(w.exec({ list }))).toMatch(new RegExp(`Stopped at ${X}, .*0 sets deleted before it:\\s+named in the table volume_pages`));
    w.db.exec("DELETE FROM volume_pages");
    w.state.beforeAsk = () => void (w.w.world.b2.files.get("tiles") as FakeB2File[]).push({ fileName: `${SLUG}/${X}/new.jpg`, contentLength: 5 });
    expect(await refusal(w.exec({ list }))).toMatch(/storage holds 1 version that the list does not have/);
    expect(w.names()).toEqual([...before, `${SLUG}/${X}/new.jpg`]);
    expect(w.deletions()).toEqual([]);
  });

  it("finishes a deletion that stopped partway, from the same list or a new one", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    const b2 = w.providers.b2!;
    let left = 2;
    w.providers.b2 = { ...b2, deleteFileVersion: async (name, id) => {
      if (left-- <= 0) throw Object.assign(new Error("access denied"), { status: 401 });
      await b2.deleteFileVersion(name, id);
    } };
    expect(await refusal(w.exec({ list }))).toMatch(/stopped after 2 of 5 files \(access denied\)/);
    expect(w.deletions()).toMatchObject([{ image_root: X, finished_at: null }]);
    w.providers.b2 = b2;
    expect((await w.sets()).get(X)).toMatchObject({ unfinished: true, deletable: true, stored: { versions: 3 } });
    expect((await w.exec({ list })).deleted).toEqual([X, `${X}--r2`]);
    expect(w.names()).toEqual(kept());
    expect(w.deletions().every((d) => d.finished_at === NOW)).toBe(true);
    expect(w.deletions()[0].versions).toBe(5);
  });

  it("tries a delete again after a passing failure", async () => {
    const list = await w.list();
    w.state.typed = PHRASE;
    const b2 = w.providers.b2!;
    let calls = 0;
    w.providers.b2 = { ...b2, deleteFileVersion: async (name, id) => {
      if (calls++ === 0) throw Object.assign(new Error("busy"), { status: 503 });
      await b2.deleteFileVersion(name, id);
    } };
    expect((await w.exec({ list })).deleted).toHaveLength(2);
  });
});

describe("the clients and arguments", () => {
  it("deletes one version by its id, and takes one already gone as deleted", async () => {
    const sent: Array<[string, unknown]> = [];
    let code = "";
    const client = b2Client("id", "key", (async (url: string, init?: RequestInit) => {
      if (url.includes("authorize")) return Response.json({ accountId: "a", apiUrl: "https://api.example.test", authorizationToken: "t" });
      sent.push([url, JSON.parse(String(init?.body))]);
      return code ? Response.json({ code }, { status: 400 }) : Response.json({});
    }) as typeof fetch);
    await client.deleteFileVersion("a/b", "v1");
    expect(sent).toEqual([["https://api.example.test/b2api/v2/b2_delete_file_version", { fileName: "a/b", fileId: "v1" }]]);
    code = "file_not_present";
    await client.deleteFileVersion("a/b", "v1");
    code = "bad_request";
    await expect(client.deleteFileVersion("a/b", "v1")).rejects.toThrow(/bad_request/);
    code = "";
    await expect(client.listFileVersions("bucket", "a/")).rejects.toThrow(/gave no list/);
  });

  it("lists every page of an R2 bucket, waits out a refusal, and refuses a listing cut short", async () => {
    const answers = [
      Response.json({}, { status: 429 }),
      Response.json({ result: [{ key: "a", etag: "1" }], result_info: { cursor: "next", is_truncated: true } }),
      Response.json({ result: [{ key: "b", etag: "2" }], result_info: { is_truncated: false } }),
      Response.json({ result: [], result_info: { is_truncated: true } }),
    ];
    const asked: string[] = [];
    const r2 = r2ObjectsFromEnv({ CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "acc" } as unknown as NodeJS.ProcessEnv, (async (url: string) => {
      asked.push(url);
      return answers.shift();
    }) as unknown as typeof fetch, async () => {})!;
    expect(await r2.list("bucket", "x/")).toEqual([{ key: "a", etag: "1" }, { key: "b", etag: "2" }]);
    expect(asked.at(-1)).toContain("prefix=x%2F&cursor=next");
    await expect(r2.list("bucket", "")).rejects.toThrow(/incomplete/);
    answers.push(Response.json({ result: Array.from({ length: 1000 }, (_, i) => ({ key: `k${i}`, etag: "1" })) }));
    await expect(r2.list("bucket", "")).rejects.toThrow(/incomplete/);
    expect(r2ObjectsFromEnv({} as NodeJS.ProcessEnv, fetch, async () => {})).toBeNull();
  });

  it("names the buckets and the account of wrangler.jsonc", () => {
    const config = readFileSync(fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url)), "utf8");
    const named = (binding: string) => [...config.matchAll(new RegExp(`"binding": "${binding}",\\s*"bucket_name": "([^"]+)"`, "g"))].map((m) => m[1]);
    expect(named("EXPORT_BUCKET")).toEqual([EXPORT_BUCKETS.production, EXPORT_BUCKETS.staging]);
    expect(named("MANIFESTS_BUCKET")).toEqual([BOUND_MANIFEST_BUCKETS.production, BOUND_MANIFEST_BUCKETS.staging]);
    expect([...config.matchAll(/"account_id": "([^"]+)"/g)].map((m) => m[1])).toEqual([CLOUDFLARE_ACCOUNT]);
  });

  it("reads its arguments", () => {
    const args = ["capture", "old-tiles", "--target", "staging", "--tenant", SLUG];
    expect(parseOldTilesArgs(args)).toEqual({ target: "staging", tenant: SLUG, list: null, actorEmail: null, confirmProduction: false });
    expect(() => parseOldTilesArgs([...args, "--delete", "l.json"])).toThrow(/--actor-email/);
    expect(() => parseOldTilesArgs([...args, "--force"])).toThrow(/Unknown argument/);
  });
});

// @version v0.12.0
