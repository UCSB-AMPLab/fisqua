/**
 * Scripts — running `fisqua capture old-tiles`
 *
 * This module lists the image sets of a workspace that a later
 * publication replaced, and deletes the ones an operator confirms. Each
 * time a published volume is processed again, its tiles and page text go
 * to a new folder of the tiles bucket, and the publication records the
 * folders it replaced (`previous_image_roots`). Fisqua keeps them until
 * this command deletes them.
 *
 * Without `--delete` the command only reads. For each replaced set it
 * gives the volume, when it was replaced, its files and size, and whether
 * it can be deleted or what prevents it, and it writes the list to a file.
 * With `--delete <list>` it takes that file, asks the operator to type a
 * confirmation, and deletes the sets the list gives as deletable.
 *
 * A set can be deleted when all of this holds:
 *
 *   - Its address is `{image address}/{slug}/{root}`, one folder under the
 *     workspace's own prefix, and a run of the volume made it, and no
 *     run of another volume.
 *   - It was replaced more than `KEEP_DAYS` days ago. The date is the
 *     `published_at` of the publication that recorded it, the latest one
 *     if there are several. Only a row in state `published` counts: a
 *     publication that failed also records the set it was going to
 *     replace. Without a date the set is kept.
 *   - It is not the current set of any volume, nor the set of a
 *     publication that stands or is under way; no publication of the volume is
 *     under way; the manifests of the volume's documents are not being
 *     rebuilt; no page check of the run that made it is unfinished; and
 *     that run's token has expired or was revoked, so the runner cannot
 *     write there.
 *   - Nothing names it: no row of the database (`image-references.ts`),
 *     no file of any manifest bucket the target's federations name, or
 *     of the one the Worker is bound to, and no file of the target's
 *     export bucket. Image and PDF files are not read, nor are the
 *     pieces of an unfinished export (`isCarryKey`); any other file
 *     that cannot be read as text keeps every set, as does a row or
 *     file with a path that may name any (`image-references.ts`); the
 *     list names them, so that they can be corrected. So does a
 *     federation with a manifest address and no recorded bucket, whose
 *     manifests cannot be listed.
 *   - The tiles bucket is tagged as the target's own. A database copied
 *     from production names production's bucket.
 *
 * Staging can import production's manifests, but it holds test data, so
 * what staging refers to is left out on purpose when production's sets
 * are checked.
 *
 * The rows and files are searched only for the sets replaced more than
 * `KEEP_DAYS` days ago: the search is heavy for the database, and its
 * date alone keeps a later one.
 *
 * What could not be checked prevents a deletion too: without the
 * operator's B2 or Cloudflare credentials the list says so of every set.
 *
 * The folder `ocr` holds the page text of every volume. A volume whose
 * own folder is `ocr` would mix its tiles with it, so the command stops
 * in a workspace that has one. Dispatch refuses such a volume.
 *
 * Accounts. The command stops unless the Cloudflare credentials are of
 * the account of the target's D1 and of every manifest bucket, and the B2
 * credentials are of the account that holds the tiles bucket: a bucket's
 * name is used once in all of B2, so finding it in the account's own list
 * identifies the account. Its S3 endpoint is compared with the record's.
 *
 * A manifest is read at its public address, with the etag in the query so
 * that no cache answers with an earlier one, and its MD5 is compared with
 * the etag; one that differs is read through the API. Within a run, an
 * object is read again only when its etag has changed.
 *
 * Deleting. The list's digest is checked, so an edited list is refused.
 * With each set that can be deleted, the list has the name and digest of
 * a file with the name and id of every version stored of it, and only
 * those versions are deleted. Just before each set is deleted, every
 * check above is made again and the set is compared with the list; the
 * command stops at the first one that differs, or whose folders hold a
 * version that is not in the list. It then records the deletion in
 * `pipeline_image_set_deletions`, deletes the versions and records the
 * end. A set whose deletion stopped partway is taken up again from the
 * same list or a new one, with every check made again; the versions
 * already gone are no difference.
 *
 * What stays open. The application does not know that a set is being
 * deleted, and a new reference can be written at any moment. After the
 * full check, the tables where the application writes them
 * (`WRITTEN_WHILE_RUNNING`) are searched once more. A reference written
 * after its table was read in that last search is not seen, nor is a
 * manifest or export file written after the full check read the buckets,
 * unless its row is in one of those tables. Such a reference names images
 * that no published manifest gives any more.
 *
 * B2 keeps every version of a file. Hiding a file, which is what deleting
 * over the S3 API does, frees no space. The command lists every version
 * under the set's two folders, hide markers and unfinished large files
 * included, and deletes each one by its id, which cannot be undone. The
 * folders are listed with their closing slash, so `X` never takes in
 * `X--r2`. The key needs `listBuckets`, `listFiles` and `deleteFiles`.
 *
 * @version v0.12.0
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { isCarryKey } from "../../../app/lib/export/json-array-upload.server";
import { TILE_ROOT_PATTERN } from "../../../app/lib/pipeline/run-spec";
import { captureAccessGuards } from "../cli/access-guards";
import { guard } from "../cli/guard";
import { assertProductionConfirmed, runNameOf, type RunProviders, type Target } from "../cli/run-file";
import { RegistrationStop } from "../capture-registration";
import { readCaptureAccess, render } from "../qc-decisions";
import { withRetries, type R2Objects, type Sleep } from "../r2-objects";
import { resolveTenantStorage, tagMismatch, type B2Api, type B2FileVersion, type D1Api } from "../tenant-storage";
import { databaseReferences, foldersOf, referenceTables, rootsOfFile, WRITTEN_WHILE_RUNNING } from "./image-references";

/** How long a replaced set is kept. */
export const KEEP_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The buckets the `EXPORT_BUCKET` and `MANIFESTS_BUCKET` bindings name on each target (`wrangler.jsonc`). */
export const EXPORT_BUCKETS: Record<Target, string> = { staging: "zasqua-export-staging", production: "zasqua-export" };
export const BOUND_MANIFEST_BUCKETS: Record<Target, string> = { staging: "zasqua-manifests-staging", production: "zasqua-manifests" };
/** The Cloudflare account of both targets' Worker, D1 and R2, as `wrangler.jsonc` pins it. */
export const CLOUDFLARE_ACCOUNT = "492ecadf9e992aecb0553ec14ebf90c7";
/** The folder of every volume's page text. */
const TEXT_FOLDER = "ocr";

const READS_AT_ONCE = 16;
const DELETES_AT_ONCE = 10;
const B2_WAITS_MS = [1_000, 5_000, 20_000, 60_000];

export interface OldTilesOptions {
  target: Target;
  tenant: string;
  /** The list to delete from; null to list. */
  list: string | null;
  /** Who deletes; not needed to list. */
  actorEmail: string | null;
  confirmProduction: boolean;
}

export interface OldTilesProviders extends Omit<RunProviders, "applyFile"> {
  /** Runs one writing statement, once. */
  write: (sql: string) => Promise<unknown>;
  /** The Cloudflare account of the target's D1. */
  cloudflareAccount: string;
  d1: D1Api;
  /** Null without the operator's B2 credentials. */
  b2: B2Api | null;
  /** Null without the operator's Cloudflare credentials. */
  r2: R2Objects | null;
  /** The bytes at a public address, or null when it gives none. */
  fetchPublic: (url: string) => Promise<Uint8Array | null>;
  /** Asks the operator and returns what they typed. */
  ask: (question: string) => Promise<string>;
  sleep: Sleep;
}

export interface OldSet {
  /** The address as the publication recorded it. */
  address: string;
  /** The set's folder; null for an address outside the workspace's prefix. */
  root: string | null;
  volumeId: string;
  referenceCode: string;
  /** The publication that replaced it. */
  publicationId: string;
  replacedAt: number | null;
  /** What storage holds of it; null when it was not counted. */
  stored: { files: number; versions: number; bytes: number } | null;
  /** The file with the name and id of each version, and its SHA-256; null for a set that cannot be deleted. */
  contents: { file: string; sha256: string } | null;
  /** A deletion of it was started and not finished. */
  unfinished: boolean;
  deletable: boolean;
  /** What prevents its deletion. */
  reasons: string[];
}

export interface OldTilesList {
  target: Target;
  tenant: string;
  listedAt: number;
  sets: OldSet[];
  /** SHA-256 of the rest. */
  digest: string;
}

export interface OldTilesReport {
  list: OldTilesList;
  /** The folders deleted by this run. */
  deleted: string[];
}

const stop = (message: string, problems: string[] = []) => new RegistrationStop(message, problems);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const digestOf = (list: Omit<OldTilesList, "digest">) =>
  sha256(JSON.stringify([list.target, list.tenant, list.listedAt, list.sets]));
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function sizeOf(bytes: number): string {
  const units = ["bytes", "kB", "MB", "GB", "TB"];
  let i = 0;
  let n = bytes;
  for (; n >= 1000 && i < units.length - 1; i += 1) n /= 1000;
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

/** Runs `work` over the items, at most `width` at once; the first failure stops the rest. */
async function each<T>(items: T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length && !failed) {
        try {
          await work(items[next++]);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }),
  );
}

/** What every step of a run needs. */
interface Run {
  options: OldTilesOptions;
  providers: OldTilesProviders;
  tenantId: string;
  slug: string;
  /** `{image address}/{slug}/`. */
  imageBase: string;
  /** Every manifest bucket of the target, with its public address when it has one. */
  manifests: Array<{ bucket: string; base: string | null }>;
  /** The federations with a manifest address and no bucket. */
  unlisted: string[];
  tilesBucket: string;
  federationSlug: string;
  /** The folders each object read in this run names, or null for one that is not text, by bucket and key, with the etag it was read at. */
  seen: Map<string, { etag: string; roots: Set<string> | null }>;
}

const IMAGE_FILE = /\.(jpe?g|png|webp|gif|tiff?|ico|pdf)$/i;

/** What Wrangler takes for a statement that does almost nothing, and the wait after a longer one, in times what it took beyond that. */
const WRANGLER_MS = 1_000;
const WAIT_TIMES = 4;

/**
 * The reader with a wait after each heavy statement. D1 limits what a
 * database does within ten seconds: without it the search uses that up,
 * and the requests of people working in Fisqua are refused.
 */
function unhurried({ rows, now, sleep }: OldTilesProviders): OldTilesProviders["rows"] {
  return async (sql) => {
    const start = now();
    const answer = await rows(sql);
    const heavy = now() - start - WRANGLER_MS;
    if (heavy > 0) await sleep(heavy * WAIT_TIMES);
    return answer;
  };
}

/** For each root, the files of the manifest and export buckets that name it; and the files that could not be read as text. */
async function storedReferences(run: Run, r2: R2Objects): Promise<{ found: Map<string, string[]>; unread: string[] }> {
  const { providers } = run;
  const objects: Array<{ bucket: string; key: string; etag: string; what: string; address: string | null }> = [];
  for (const { bucket, base } of run.manifests) {
    for (const o of await r2.list(bucket, "")) {
      objects.push({ ...o, bucket, what: "the manifest file", address: base && `${base}/${o.key.split("/").map(encodeURIComponent).join("/")}` });
    }
  }
  const exported = EXPORT_BUCKETS[run.options.target];
  for (const o of await r2.list(exported, "")) if (!isCarryKey(o.key)) objects.push({ ...o, bucket: exported, what: "the export file", address: null });
  const found = new Map<string, string[]>();
  const unread: string[] = [];
  await each(objects, READS_AT_ONCE, async (o) => {
    if (IMAGE_FILE.test(o.key)) return;
    const id = `${o.bucket}/${o.key}`;
    let known = run.seen.get(id);
    if (!known || known.etag !== o.etag) {
      const bytes = o.address === null ? null : await providers.fetchPublic(`${o.address}?etag=${encodeURIComponent(o.etag)}`);
      const whole = bytes !== null && createHash("md5").update(bytes).digest("hex") === o.etag;
      const body = whole ? [bytes] : await r2.read(o.bucket, o.key);
      if (body === null) throw stop(`${id} was deleted while it was being read; run the command again`);
      known = { etag: o.etag, roots: await rootsOfFile(run.slug, body) };
      run.seen.set(id, known);
    }
    if (known.roots === null) unread.push(`the file ${id}`);
    else for (const root of known.roots) found.set(root, [...(found.get(root) ?? []), `${o.what} ${o.key}`]);
  });
  return { found, unread };
}

interface StateRow {
  own: number;
  others: number;
  current: number;
  published: number;
  under_way: number;
  rebuilding: number;
  checking: number;
  running: number;
}

/** The rows of a query, with their number in the same answer; a missing or short answer stops the run instead of reading as fewer rows. */
async function allRows(rows: OldTilesProviders["rows"], query: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> {
  const answer = await rows(render(sql`SELECT c.of_rows, q.* FROM (SELECT COUNT(*) AS of_rows FROM (${query})) c LEFT JOIN (${query}) q ON 1`));
  const total = answer[0]?.of_rows;
  if (typeof total !== "number" || answer.length !== Math.max(total, 1)) throw stop("D1 gave an incomplete answer; run the command again");
  return total === 0 ? [] : answer;
}

/** Why every set is kept: the rows and files that may name any, the first of them by name. */
const unreadReason = (unread: string[]) =>
  `may be named where it cannot be read: ${unread.slice(0, 10).join(", ")}${unread.length > 10 ? ` and ${unread.length - 10} more` : ""}`;

/** What the pipeline's own tables say of a volume's set. */
function stateSql(t: string, root: string, volumeId: string, now: number) {
  const runs = sql`FROM pipeline_run_volumes rv WHERE rv.tenant_id = ${t} AND rv.tile_root = ${root}`;
  return sql`SELECT
    (SELECT COUNT(*) ${runs} AND rv.pipeline_volume_id = ${volumeId}) AS own,
    (SELECT COUNT(*) ${runs} AND rv.pipeline_volume_id <> ${volumeId})
      + (SELECT COUNT(*) FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.reference_code = ${root} AND v.id <> ${volumeId}) AS others,
    (SELECT COUNT(*) FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.current_tile_root = ${root}) AS current,
    (SELECT COUNT(*) FROM pipeline_publications p JOIN pipeline_run_volumes rv ON rv.id = p.run_volume_id
      WHERE p.tenant_id = ${t} AND rv.tile_root = ${root}
        AND (p.status IN ('claimed', 'copying') OR (p.status = 'published' AND p.superseded_at IS NULL))) AS published,
    (SELECT COUNT(*) FROM pipeline_publications p WHERE p.tenant_id = ${t} AND p.pipeline_volume_id = ${volumeId}
      AND p.status IN ('claimed', 'copying')) AS under_way,
    (SELECT COUNT(*) FROM volume_page_changes c JOIN pipeline_publications p ON p.id = c.publication_id
      WHERE c.tenant_id = ${t} AND p.pipeline_volume_id = ${volumeId} AND c.state <> 'done') AS rebuilding,
    (SELECT COUNT(*) FROM pipeline_page_checks k JOIN pipeline_run_volumes rv ON rv.run_id = k.run_id AND rv.pipeline_volume_id = k.pipeline_volume_id
      WHERE k.tenant_id = ${t} AND rv.tile_root = ${root} AND k.origin = 'run' AND k.finished_at IS NULL AND k.superseded_at IS NULL) AS checking,
    (SELECT COUNT(*) FROM pipeline_run_volumes rv JOIN pipeline_runs r ON r.id = rv.run_id
      WHERE rv.tenant_id = ${t} AND rv.tile_root = ${root} AND r.token_revoked_at IS NULL AND r.token_expires_at > ${now}) AS running`;
}

const STATE_COUNTS = ["own", "others", "current", "published", "under_way", "rebuilding", "checking", "running"] as const satisfies ReadonlyArray<keyof StateRow>;

function stateReasons(s: StateRow): string[] {
  const of = (n: number, reason: string) => (Number(n) > 0 ? [reason] : []);
  return [
    ...(Number(s.own) > 0 ? [] : ["no run of the volume made it"]),
    ...of(s.others, "it belongs to another volume"),
    ...of(s.current, "it is the current set of a volume"),
    ...of(s.published, "it is the set of a publication that stands or is under way"),
    ...of(s.under_way, "the volume is being published"),
    ...of(s.rebuilding, "the manifests of the volume's documents are being rebuilt"),
    ...of(s.checking, "a page check of it is not finished"),
    ...of(s.running, "the run that made it can still write to it"),
  ];
}

/** The sets the workspace's publications replaced, each with its latest replacement, without those already deleted. */
async function replacedSets(run: Run): Promise<OldSet[]> {
  const { rows } = run.providers;
  const inTextFolder = () => stop(`A volume of ${run.slug} has its images in the folder ${TEXT_FOLDER}, with the page text of every volume; nothing can be deleted in this workspace`);
  const [mixed] = await rows(render(sql`SELECT EXISTS (SELECT 1 FROM pipeline_volumes WHERE tenant_id = ${run.tenantId} AND ${TEXT_FOLDER} IN (reference_code, current_tile_root))
    OR EXISTS (SELECT 1 FROM pipeline_run_volumes WHERE tenant_id = ${run.tenantId} AND tile_root = ${TEXT_FOLDER}) AS mixed`));
  if (Number(mixed?.mixed) !== 0) throw inTextFolder();
  const recorded = await allRows(rows, sql`SELECT p.id, p.pipeline_volume_id AS volume_id, v.reference_code, p.published_at, j.value AS address
    FROM pipeline_publications p JOIN pipeline_volumes v ON v.id = p.pipeline_volume_id AND v.tenant_id = p.tenant_id
      JOIN json_each(p.previous_image_roots) j
    WHERE p.tenant_id = ${run.tenantId} AND p.status = 'published' AND p.previous_image_roots IS NOT NULL`);
  const text = (r: Record<string, unknown>) => `${r.reference_code}\n${r.address}`;
  recorded.sort((a, b) => (text(a) < text(b) ? -1 : text(a) > text(b) ? 1 : Number(a.published_at) - Number(b.published_at)));
  const deletions = new Map(
    (await allRows(rows, sql`SELECT image_root, IFNULL(finished_at, 0) AS finished_at FROM pipeline_image_set_deletions WHERE tenant_id = ${run.tenantId}`))
      .map((d) => [String(d.image_root), Number(d.finished_at) > 0]),
  );
  const sets = new Map<string, OldSet>();
  for (const r of recorded) {
    const address = String(r.address);
    const folder = address.startsWith(run.imageBase) ? address.slice(run.imageBase.length) : "";
    if (folder.split("/")[0] === TEXT_FOLDER) throw inTextFolder();
    const root = TILE_ROOT_PATTERN.test(folder) ? folder : null;
    if (root !== null && deletions.get(root) === true) continue;
    // Wrangler gives a NULL of the local database as the string "null".
    const at = r.published_at === null || r.published_at === "null" ? null : Number(r.published_at);
    const known = sets.get(address);
    const undated = at === null || (known !== undefined && known.replacedAt === null);
    sets.set(address, {
      address, root, volumeId: String(r.volume_id), referenceCode: String(r.reference_code), publicationId: String(r.id),
      replacedAt: undated ? null : Math.max(at, known?.replacedAt ?? 0),
      stored: null, contents: null, unfinished: root !== null && deletions.has(root), deletable: false, reasons: [],
    });
  }
  return [...sets.values()];
}

/** Every version of every file of a set: its tiles and its page text. */
async function versionsOf(run: Run, b2: B2Api, bucketId: string, root: string): Promise<B2FileVersion[]> {
  const out: B2FileVersion[] = [];
  for (const folder of foldersOf(run.slug, root)) {
    const versions = await withRetries(() => b2.listFileVersions(bucketId, `${folder}/`), B2_WAITS_MS, run.providers.sleep);
    // What is deleted is taken from here, so a name outside the folder stops the run.
    const strayed = versions.find((v) => !v.fileName.startsWith(`${folder}/`));
    if (strayed) throw stop(`The listing of ${folder}/ gave the file ${strayed.fileName}`);
    for (const v of versions) out.push(v);
  }
  return out;
}

/** The tiles bucket's id, and why nothing in it may be deleted, when it is not tagged as the target's. */
async function tilesBucketOf(run: Run, b2: B2Api): Promise<{ id: string; problem: string | null }> {
  const bucket = await b2.findBucket(run.tilesBucket);
  if (!bucket) throw stop(`The tiles bucket ${run.tilesBucket} is not in the B2 account`);
  const tag = { role: "tiles" as const, env: run.options.target, federation: run.federationSlug };
  return { id: bucket.bucketId, problem: tagMismatch(bucket, run.tilesBucket, tag) };
}

/** The replaced sets with every check made: all of them, or the one at `address`; one that can be deleted is given to `free` with its versions. */
async function inspect(run: Run, free: (set: OldSet, versions: B2FileVersion[]) => void, address: string | null = null): Promise<OldSet[]> {
  const { providers, options } = run;
  const now = providers.now();
  const sets = (await replacedSets(run)).filter((s) => address === null || s.address === address);
  const own = sets.filter((s) => s.root !== null);
  // Searching the database and the files is heavy, so it is done only for a set that its date does not keep already.
  const recent = (s: OldSet) => s.replacedAt === null || now - s.replacedAt <= KEEP_DAYS * DAY_MS;
  const roots = [...new Set(own.filter((s) => !recent(s)).map((s) => s.root as string))];
  const bucket = providers.b2 && own.length > 0 ? await tilesBucketOf(run, providers.b2) : null;
  const named = await databaseReferences(unhurried(providers), run.slug, roots);
  const files = providers.r2 && roots.length > 0 ? await storedReferences(run, providers.r2) : null;

  const unread = [...named.unread, ...(files?.unread ?? [])];

  for (const set of sets) {
    const { root, reasons } = set;
    if (root === null) {
      reasons.push(`its address is not a folder under ${run.imageBase}`);
      continue;
    }
    if (set.replacedAt === null) reasons.push("the date it was replaced is not recorded");
    else if (recent(set)) reasons.push(`it was replaced less than ${KEEP_DAYS} days ago`);
    for (const [table, n] of named.found.get(root) ?? []) reasons.push(`named in the table ${table} (${plural(n, "row")})`);
    const by = files?.found.get(root) ?? [];
    if (by.length > 0) reasons.push(`named in ${by[0]}${by.length > 1 ? ` and ${plural(by.length - 1, "other file")}` : ""}`);
    if (unread.length > 0 && !recent(set)) reasons.push(unreadReason(unread));
    for (const slug of run.unlisted) reasons.push(`the federation ${slug} has a manifest address and no recorded bucket, so its manifests were not checked`);
    if (!providers.r2) reasons.push("the manifest and export files were not checked (no Cloudflare credentials)");
    let versions: B2FileVersion[] = [];
    if (providers.b2 && bucket) {
      if (bucket.problem) reasons.push(bucket.problem);
      versions = await versionsOf(run, providers.b2, bucket.id, root);
      set.stored = {
        files: new Set(versions.map((v) => v.fileName)).size,
        versions: versions.length,
        bytes: versions.reduce((n, v) => n + v.contentLength, 0),
      };
      if (versions.length === 0 && !set.unfinished) reasons.push("storage holds no file of it");
    } else reasons.push("its files were not counted (no B2 credentials)");
    // Read last, so that it is the state just before a deletion.
    const [state] = (await providers.rows(render(stateSql(run.tenantId, root, set.volumeId, now)))) as unknown as StateRow[];
    if (!state || STATE_COUNTS.some((c) => typeof state[c] !== "number")) throw stop(`The state of ${root} could not be read`);
    reasons.unshift(...stateReasons(state));
    set.deletable = reasons.length === 0;
    if (set.deletable) free(set, versions);
  }
  if (address === null && options.list === null) sets.sort((a, b) => Number(b.deletable) - Number(a.deletable));
  return sets;
}

function describe(set: OldSet): string[] {
  const size = set.stored
    ? `, ${plural(set.stored.files, "file")}${set.stored.versions === set.stored.files ? "" : ` (${set.stored.versions} versions)`}, ${sizeOf(set.stored.bytes)}`
    : "";
  return [
    `${set.referenceCode}: ${set.root ?? set.address}, replaced ${set.replacedAt === null ? "on an unknown date" : dateOf(set.replacedAt)}${size}`,
    set.deletable
      ? `  can be deleted${set.unfinished ? " (an earlier deletion of it was not finished)" : ""}`
      : `  kept: ${set.reasons.join("; ")}`,
  ];
}

/** The list a run made before, checked against its digest and the arguments. */
function readList(options: OldTilesOptions, providers: OldTilesProviders): OldTilesList {
  const file = options.list as string;
  let list: OldTilesList;
  try {
    list = JSON.parse(providers.readFile(file)) as OldTilesList;
  } catch (err) {
    throw stop(`The list ${file} is not readable: ${(err as Error).message}`);
  }
  if (!list || !Array.isArray(list.sets) || list.digest !== digestOf(list)) throw stop(`${file} is not a list as this command wrote it`);
  if (list.target !== options.target || list.tenant !== options.tenant) {
    throw stop(`The list is of the workspace ${list.tenant} on ${list.target}`);
  }
  return list;
}

/** One version of a file, as the file of a set's contents has it. */
type VersionId = [fileName: string, fileId: string];

/** The versions the list approves for a set. */
function approvedOf(set: OldSet, providers: OldTilesProviders): Set<string> {
  let text = "";
  try {
    text = providers.readFile(set.contents?.file ?? "");
  } catch (err) {
    throw stop(`The contents of ${set.root} are not readable: ${(err as Error).message}`);
  }
  if (sha256(text) !== set.contents?.sha256) throw stop(`${set.contents?.file} does not hold the contents listed for ${set.root}`);
  return new Set((JSON.parse(text) as VersionId[]).map((v) => JSON.stringify(v)));
}

const idOf = (v: B2FileVersion) => JSON.stringify([v.fileName, v.fileId] satisfies VersionId);

/** What differs between a set as listed and as it is now. */
function differences(listed: OldSet, approved: Set<string>, now: OldSet, versions: B2FileVersion[]): string[] {
  const out = [...now.reasons];
  // The address and folder are the ones just read from the publication; the list has to give the same.
  if (now.address !== listed.address || now.root !== listed.root) out.push(`the list gives it as ${listed.root} at ${listed.address}`);
  if (now.volumeId !== listed.volumeId || now.publicationId !== listed.publicationId || now.replacedAt !== listed.replacedAt) {
    out.push("it was replaced by another publication since the list was made");
  }
  const added = versions.filter((v) => !approved.has(idOf(v)));
  if (added.length > 0) out.push(`storage holds ${plural(added.length, "version")} that the list does not have, the first of ${added[0].fileName}`);
  // Once its deletion has started, some are expected to be gone.
  if (!now.unfinished && now.deletable && versions.length - added.length < approved.size) out.push("some of its files are gone since the list was made");
  return out;
}

/** Stops unless the credentials are of the target's accounts (module header). */
async function checkAccounts(providers: OldTilesProviders, manifests: Array<{ slug: string; endpoint: string | null }>, tilesEndpoint: string): Promise<void> {
  const same = (a: string | null, b: string) => a !== null && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
  if (providers.r2) {
    if (providers.r2.account !== providers.cloudflareAccount) throw stop("CLOUDFLARE_ACCOUNT_ID is not the account of the target's database");
    for (const m of manifests) {
      if (!same(m.endpoint, `https://${providers.r2.account}.r2.cloudflarestorage.com`)) {
        throw stop(`The manifests of the federation ${m.slug} are at ${m.endpoint ?? "no recorded endpoint"}, which is not in the Cloudflare account of these credentials, so they cannot be checked`);
      }
    }
  }
  if (providers.b2) {
    const { s3ApiUrl } = await providers.b2.account();
    if (!same(tilesEndpoint, s3ApiUrl)) throw stop(`The B2 credentials are for ${s3ApiUrl}, and the tiles are at ${tilesEndpoint}`);
  }
}

/** Lists the replaced image sets, or deletes those of a list (module header). */
export async function runCaptureOldTiles(options: OldTilesOptions, providers: OldTilesProviders, log: (line: string) => void): Promise<OldTilesReport> {
  const deleting = options.list !== null;
  assertProductionConfirmed({ ...options, actorEmail: options.actorEmail ?? "", apply: deleting }, stop);
  const listed = deleting ? readList(options, providers) : null;
  if (deleting && !options.actorEmail) throw stop("--delete needs --actor-email");
  if (deleting && (!providers.b2 || !providers.r2)) {
    throw stop("--delete needs B2_APPLICATION_KEY_ID, B2_APPLICATION_KEY, CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID");
  }
  const { tenant, federation } = await resolveTenantStorage(options.tenant, providers.d1);
  const base = (url: string) => url.replace(/\/+$/, "");
  const others = (
    await allRows(providers.rows, sql`SELECT slug, IFNULL(manifest_endpoint, '') AS manifest_endpoint, IFNULL(manifest_bucket, '') AS manifest_bucket,
      IFNULL(manifest_base_url, '') AS manifest_base_url FROM federations WHERE id <> ${federation.id}`)
  ).map((f) => ({
    slug: String(f.slug), manifest_endpoint: String(f.manifest_endpoint) || null, manifest_bucket: String(f.manifest_bucket) || null,
    manifest_base_url: String(f.manifest_base_url) || null,
  }));
  const destinations = [federation, ...others].filter((f) => f.manifest_bucket !== null);
  await checkAccounts(providers, destinations.map((f) => ({ slug: f.slug, endpoint: f.manifest_endpoint })), federation.pipeline_delivery_endpoint);
  const manifests = new Map<string, string | null>([[BOUND_MANIFEST_BUCKETS[options.target], null]]);
  for (const f of destinations) manifests.set(f.manifest_bucket as string, f.manifest_base_url && base(f.manifest_base_url));
  const run: Run = {
    options, providers, tenantId: tenant.id, slug: tenant.slug,
    imageBase: `${base(federation.pipeline_image_base_url)}/${tenant.slug}/`,
    manifests: [...manifests].map(([bucket, at]) => ({ bucket, base: at })),
    unlisted: others.filter((f) => f.manifest_bucket === null && f.manifest_base_url !== null).map((f) => f.slug),
    tilesBucket: federation.pipeline_tiles_bucket, federationSlug: federation.slug,
    seen: new Map(),
  };
  const { name } = runNameOf("capture-old-tiles", options.target, providers, providers.now());

  if (listed === null) {
    let n = 0;
    const keep = (set: OldSet, versions: B2FileVersion[]) => {
      const text = JSON.stringify(versions.map((v): VersionId => [v.fileName, v.fileId]));
      set.contents = { file: `${name}-contents-${++n}.json`, sha256: sha256(text) };
      providers.createFile(set.contents.file, text);
    };
    const body = { target: options.target, tenant: tenant.slug, listedAt: providers.now(), sets: await inspect(run, keep) };
    const list: OldTilesList = { ...body, digest: digestOf(body) };
    for (const set of list.sets) for (const line of describe(set)) log(line);
    const free = list.sets.filter((s) => s.deletable);
    log(
      `\n${plural(list.sets.length, "replaced image set")}, ${free.length} can be deleted` +
        `${free.length > 0 ? ` (${sizeOf(free.reduce((n, s) => n + (s.stored?.bytes ?? 0), 0))})` : ""}.`,
    );
    providers.writeFile(`${name}.json`, JSON.stringify(list, null, 2) + "\n");
    log(`List: ${name}.json`);
    return { list, deleted: [] };
  }

  const access = await readCaptureAccess(providers.rows, options.tenant, options.actorEmail as string).catch((err: Error) => {
    throw stop(err.message);
  });
  const actor = access.decider;
  if (actor.grantRole === "staff") throw stop(`${actor.email} has a staff grant: only an admin or a steward may delete image sets`);
  if (access.tenantId !== tenant.id) throw stop(`The workspace ${options.tenant} reads as ${tenant.id} from its storage record and ${access.tenantId} from D1`);
  const b2 = providers.b2 as B2Api;
  const chosen = listed.sets.filter((s) => s.deletable && s.root !== null);
  if (chosen.length === 0) throw stop("The list has no set that can be deleted");
  log(`Acting as ${actor.email} (${actor.id}), target ${options.target}. Listed on ${dateOf(listed.listedAt)}:`);
  for (const set of chosen) log(describe(set)[0]);
  const phrase = `delete ${plural(chosen.length, "set")} of ${tenant.slug}`;
  const typed = await providers.ask(`\nTheir files are deleted for good. To go on, type: ${phrase}\n> `);
  if (typed.trim() !== phrase) throw stop("Not confirmed; nothing was deleted");

  const t = tenant.id;
  const deleted: string[] = [];
  const checkedLast = referenceTables().filter((x) => WRITTEN_WHILE_RUNNING.includes(x.table));
  for (const set of chosen) {
    const root = set.root as string;
    const recordOf = async () =>
      (await providers.rows(render(sql`SELECT IFNULL(finished_at, 0) AS finished_at FROM pipeline_image_set_deletions
        WHERE tenant_id = ${t} AND image_root = ${root}`)))[0];
    if (Number((await recordOf())?.finished_at ?? 0) > 0) {
      log(`${root}: already deleted`);
      continue;
    }
    log(`${root}: checking again`);
    const approved = approvedOf(set, providers);
    const refuse = (why: string[]) => stop(`Stopped at ${root}, which is not as listed; ${plural(deleted.length, "set")} deleted before it`, why);
    let versions: B2FileVersion[] = [];
    const [current] = await inspect(run, (_, found) => void (versions = found), set.address);
    const differs = current ? differences(set, approved, current, versions) : ["no publication records it any more"];
    if (differs.length > 0 || !current?.deletable || current.root !== root) throw refuse(differs);
    const stored = current.stored as NonNullable<OldSet["stored"]>;
    const now = providers.now();
    const state = render(sql`EXISTS (SELECT 1 FROM (${stateSql(t, root, set.volumeId, now)}) s
      WHERE s.own > 0 AND s.others + s.current + s.published + s.under_way + s.rebuilding + s.checking + s.running = 0)`).replace(/;$/, "");
    const held = [...captureAccessGuards(access.access), guard(state, `the image set ${root} has changed since it was read`)];
    const values = render(sql`SELECT ${providers.newId()}, ${t}, ${current.volumeId}, ${current.publicationId}, ${root}, ${current.replacedAt},
      ${listed.digest}, ${stored.files}, ${stored.versions}, ${stored.bytes}, ${now}, ${actor.id}`).replace(/;$/, "");
    const late = await databaseReferences(unhurried(providers), run.slug, [root], checkedLast);
    const lateReasons = [...(late.found.get(root) ?? [])].map(([table, n]) => `named in the table ${table} (${plural(n, "row")})`);
    if (late.unread.length > 0) lateReasons.push(unreadReason(late.unread));
    if (lateReasons.length > 0) throw refuse(lateReasons);
    // One statement, so that the guards and the record hold or fail together.
    await providers
      .write(
        `INSERT INTO pipeline_image_set_deletions (id, tenant_id, pipeline_volume_id, publication_id, image_root, replaced_at,
          list_sha256, files, versions, bytes, started_at, started_by)
        ${values} WHERE ${held.map((g) => `(${g.replace(/;\s*$/, "")}) = 1`).join(" AND ")}
        ON CONFLICT (tenant_id, image_root) DO NOTHING`,
      )
      .catch((err: Error) => {
        throw stop(`The deletion of ${root} could not be recorded, so nothing of it was deleted in this run: ${err.message}`);
      });
    if (!(await recordOf())) throw stop(`The deletion of ${root} was not recorded; nothing of it was deleted`);

    let done = 0;
    await each(versions, DELETES_AT_ONCE, async (v) => {
      await withRetries(() => b2.deleteFileVersion(v.fileName, v.fileId), B2_WAITS_MS, providers.sleep);
      done += 1;
      if (done % 5_000 === 0) log(`  ${done} of ${versions.length}`);
    }).catch((err: Error) => {
      throw stop(`${root}: stopped after ${done} of ${versions.length} files (${err.message}). Run the command again with the same list to finish it`);
    });
    const left = await versionsOf(run, b2, (await tilesBucketOf(run, b2)).id, root);
    if (left.length > 0) throw stop(`${root}: storage holds ${plural(left.length, "version")} written during the deletion, the first of ${left[0].fileName}. Nothing else was deleted; make a new list`);
    await providers.write(render(sql`UPDATE pipeline_image_set_deletions SET finished_at = ${providers.now()}, finished_by = ${actor.id}
      WHERE tenant_id = ${t} AND image_root = ${root} AND finished_at IS NULL`));
    if (Number((await recordOf())?.finished_at ?? 0) === 0) throw stop(`${root}: its files are deleted, but the end was not recorded. Run the command again with the same list`);
    deleted.push(root);
    log(`${root}: deleted, ${plural(versions.length, "version")}`);
  }
  log(`\n${plural(deleted.length, "image set")} deleted.`);
  return { list: listed, deleted };
}

// @version v0.12.0
