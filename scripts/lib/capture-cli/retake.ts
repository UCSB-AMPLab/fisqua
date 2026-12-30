/**
 * Scripts — running `fisqua capture retake`
 *
 * This module meets a retake request on a volume whose images were
 * registered from the command line, where no Captua unit can be asked.
 * The operator puts the new image in the masters bucket, under the
 * volume's prefix, and names the request, the local copy of the image,
 * its key, and either the page it replaces (`--replaces`) or the page a
 * missing one follows (`--after`, or `--after start` before page 1).
 * The command registers a new delivery of the whole volume with that one
 * change (`app/lib/capture/retake-delivery.ts`), so the new image goes
 * through capture QC, processing and publication as any other, and marks
 * the request sent. Fisqua never writes a master: the image it replaces
 * stays where it is, and a key the volume already uses is refused.
 *
 * Without `--apply` the command writes its report and the SQL file and
 * nothing else. With it, the SQL file is applied as one unit and read
 * back. The file opens by checking again who acts, the request, the
 * volume and its current delivery, then reopens a published volume
 * (`reopen.server.ts`), registers the delivery with the statements every
 * file delivery takes (`fileRegistrationSql`), and marks the request.
 *
 * A page key is one of the page list the volume was last published from,
 * or of the current delivery. The volume must have been published by
 * Fisqua, with that list and as many cataloguing pages as it, and its
 * cataloguing volume must show the manifest last published, any fragment
 * on its address aside (`cataloguing_volume_differs`): the result could
 * not be published otherwise. An excluded image can have a page's key, so
 * the page named is the published one, and it is changed by its record
 * and role. A volume a run has named since it was reopened is refused until its result is
 * published. The object at the key must be in the masters bucket with
 * the file's size; without the operator's B2 credentials a run that
 * writes nothing reports the bucket unchecked, and an apply is refused.
 *
 * An inserted page is an opening of its own, role `single`. It joins the
 * entry named with `--entry`, one of those at the gap (`entry-gap`),
 * which is needed whenever there is one.
 *
 * The delivery's id comes from the request, the key and the digest, so
 * the same command run again finds the delivery recorded and writes
 * nothing; with another page or gap it is refused. A request already
 * sent takes another image, for one capture QC rejected: it replaces the image sent before, at the gap the
 * request already has. The app's limits on what a volume can have sent
 * hold here too: `MAX_SENT` requests, and one missing page at a gap. A
 * page registered for a request withdrawn since counts for both until the
 * volume is published. The command refuses past them, since it has no
 * queue.
 *
 * The delivery it writes keeps the openings the volume was published
 * with, as one from `capture register` does (`published-openings.ts`).
 *
 * @version v0.12.0
 */
import { sql } from "drizzle-orm";
import { FILE_DELIVERY_NAMESPACE, fileRegistrationSql, uuidV5 } from "../../../app/lib/capture/file-route.server";
import { readStoredRecords, type StoredRecord } from "../../../app/lib/capture/link.server";
import { applyInventory, planVolumes, type ExistingVolume } from "../../../app/lib/capture/manifest";
import { publishedOpeningProblems } from "../../../app/lib/capture/published-openings";
import { ranSinceOpenSql, reopenSql } from "../../../app/lib/capture/reopen.server";
import { retakeDelivery, type CurrentDelivery, type CurrentImage, type RetakeChange } from "../../../app/lib/capture/retake-delivery";
import { MAX_SENT } from "../../../app/lib/capture/retake-requests.server";
import { retakeKindOf } from "../../../app/lib/capture/retake-kind";
import { bodyDigest } from "../../../app/lib/capture/token";
import { outlineSql, type OutlineRow } from "../../../app/lib/pages/entry-ends.server";
import { withoutFragment } from "../../../app/lib/iiif.server";
import { gapEntriesOf, seenRangeOf, type GapEntry } from "../../../app/lib/pages/entry-gap.server";
import { publishedPagesSql, toPage, type PageRow, type PublishedPage } from "../../../app/lib/pages/published-pages.server";
import type { QcProblem } from "../../../app/lib/qc-problems";
import { captureAccessGuards } from "../cli/access-guards";
import { guard } from "../cli/guard";
import { applyCheckedSqlFile, assertProductionConfirmed, runNameOf, type RunOptions, type RunProviders } from "../cli/run-file";
import { parseCaptureManifest, RegistrationStop } from "../capture-registration";
import { readCaptureAccess, render } from "../qc-decisions";
import { findRecordBucket, resolveTenantStorage, type B2Api, type D1Api } from "../tenant-storage";

export interface CaptureRetakeOptions extends RunOptions {
  request: string;
  /** The local copy of the new image. */
  file: string;
  /** Its full key in the masters bucket. */
  key: string;
  replaces: string | null;
  /** The page key a missing page follows, or `start`. */
  after: string | null;
  entry: string | null;
}

export interface CaptureRetakeProviders extends RunProviders {
  d1: D1Api;
  /** Null without the operator's B2 credentials; an apply needs them. */
  b2: B2Api | null;
  /** The digest and size of a local file. */
  digestFile: (path: string) => Promise<{ sha256: string; bytes: number }>;
}

export interface CaptureRetakeReport {
  tenant: string;
  target: string;
  request: string;
  kind: "replace" | "insert";
  referenceCode: string;
  key: string;
  sha256: string;
  bytes: number;
  /** The page key replaced, or followed (`start` before page 1). */
  page: string;
  entry: string | null;
  deliveryId: string;
  inventory: "checked" | "unchecked";
  pages: number;
  applied: boolean;
  /** Set when the delivery was already recorded, so there was nothing to write. */
  alreadyRecorded?: true;
  actor: { id: string; email: string; actedAs: string };
}

const REQUEST_MESSAGE = "the retake request has changed since it was read";
const ROOM_MESSAGE = "other requests of the volume have been sent since they were read";
const VOLUME_MESSAGE = "the volume has changed since it was read";

/** The pages of the delivery that were added for a request and are not published yet, each with the published page it follows. */
function addedPages(records: StoredRecord[], published: PublishedPage[]): Array<{ requestId: string; gapAfter: number }> {
  const last = new Map(published.map((p) => [p.recordId, p.seq]));
  const out: Array<{ requestId: string; gapAfter: number }> = [];
  let gapAfter = 0;
  for (const r of [...records].sort((a, b) => a.sequence - b.sequence)) {
    if (last.has(r.captuaRecordId)) gapAfter = last.get(r.captuaRecordId) as number;
    else if (r.requestId) out.push({ requestId: r.requestId, gapAfter });
  }
  return out;
}

/** Plans the retake, writes its report and SQL file, and with `apply` applies the file and reads it back (module header). */
export async function runCaptureRetake(
  options: CaptureRetakeOptions,
  providers: CaptureRetakeProviders,
  log: (line: string) => void,
): Promise<CaptureRetakeReport> {
  const stop = (message: string, problems: string[] = []) => new RegistrationStop(message, problems);
  assertProductionConfirmed(options, stop);
  if ((options.replaces === null) === (options.after === null)) throw stop("Name the page with --replaces or --after, and not both");
  if (options.apply && !providers.b2) {
    throw stop("An apply needs the operator's B2 credentials, to check the new image is in the bucket");
  }
  const now = providers.now();
  const { name } = runNameOf("capture-retake", options.target, providers, now);
  let access;
  try {
    access = await readCaptureAccess(providers.rows, options.tenant, options.actorEmail);
  } catch (err) {
    throw stop((err as Error).message);
  }
  const actor = access.decider;
  const { tenant, federation } = await resolveTenantStorage(options.tenant, providers.d1);
  const t = tenant.id;
  if (t !== access.tenantId) throw stop(`The tenant ${options.tenant} reads as ${t} from its storage record and ${access.tenantId} from D1`);
  const read = async <T>(query: ReturnType<typeof sql>) => (await providers.rows(render(query))) as T[];

  // The request, and the volume it is on.
  const [request] = await read<{
    problem: QcProblem; stage: string; volume_id: string; position: number; sent_delivery_id: string | null; note: string | null; title: string;
    pv: string | null; reference_code: string | null; description_id: string | null; state: string | null; kind: string | null; prefix: string | null;
    reopened_at: number | null; ran: number; pages: number; gap_after: number | null; manifest_url: string; canonical_url: string | null;
  }>(sql`SELECT r.problem, r.stage, r.gap_after, r.volume_id, p.position, r.sent_delivery_id, r.note, v.name AS title,
      w.id AS pv, w.reference_code, w.description_id, w.state, w.kind, w.masters_prefix AS prefix, w.reopened_at,
      ${ranSinceOpenSql(t, sql`w.id`)} AS ran,
      (SELECT COUNT(*) FROM volume_pages n WHERE n.tenant_id = ${t} AND n.volume_id = v.id) AS pages, v.manifest_url,
      (SELECT b.canonical_url FROM pipeline_publications b WHERE b.tenant_id = ${t} AND b.pipeline_volume_id = w.id
        AND b.status = 'published' AND b.superseded_at IS NULL) AS canonical_url
    FROM retake_requests r
    JOIN volumes v ON v.id = r.volume_id AND v.tenant_id = r.tenant_id
    JOIN volume_pages p ON p.id = r.page_id AND p.tenant_id = r.tenant_id
    LEFT JOIN pipeline_volumes w ON w.tenant_id = r.tenant_id AND w.description_id = v.description_id
    WHERE r.tenant_id = ${t} AND r.id = ${options.request} AND r.state = 'open'`);
  if (!request) throw stop(`The tenant ${options.tenant} has no open retake request ${options.request}`);
  const kind = retakeKindOf(request.problem);
  if (kind === null) throw stop("A new image cannot fix this problem; withdraw the request on Retakes");
  if (kind === "insert" && options.after === null) throw stop("The request is for a missing page: name the page it follows with --after");
  if (kind === "replace" && options.replaces === null) throw stop("The request is for a new image of a page: name the page with --replaces");
  if (kind === "replace" && options.entry !== null) throw stop("--entry goes with --after");

  const published = request.pv === null ? [] : (await read<PageRow>(publishedPagesSql(t, request.pv))).map(toPage);
  if (request.pv === null || published.length === 0 || published.length !== Number(request.pages)) {
    throw stop("Fisqua did not process this volume from registered images, so the request cannot be met yet");
  }
  if (request.canonical_url === null) throw stop("The volume was published while it was being read; run the command again");
  if (withoutFragment(request.manifest_url) !== withoutFragment(request.canonical_url)) {
    throw stop(
      `The cataloguing volume shows the manifest ${request.manifest_url} and Fisqua published ${request.canonical_url}, so a new image could not be published (cataloguing_volume_differs)`,
    );
  }
  const pv = request.pv;
  const [delivery] = await read<{
    id: string; route: string; contract_minor: number | null; records: string | null; calibration_status: "present" | "skipped" | null; calibration_skipped_reason: string | null;
  }>(sql`SELECT id, route, contract_minor, records, calibration_status, calibration_skipped_reason FROM capture_deliveries
      WHERE tenant_id = ${t} AND pipeline_volume_id = ${pv} AND state = 'registered'`);
  if (!delivery) throw stop("The volume has no delivery to change");
  if (delivery.route !== "file") throw stop("The volume was handed over by a scanner: send the request to it from Retakes");

  // The new image, and the delivery it makes.
  const { sha256, bytes } = await providers.digestFile(options.file);
  const prefix = String(request.prefix ?? "");
  const root = `${tenant.slug}/`;
  if (!prefix.startsWith(root) || !options.key.startsWith(prefix)) {
    throw stop(`The key ${options.key} is not under the volume's prefix ${prefix || "(none)"}`);
  }
  const stem = prefix.slice(root.length).replace(/\/$/, "");
  const deliveryId = await uuidV5(FILE_DELIVERY_NAMESPACE, `retake/${options.request}/${options.key}/${sha256}`);
  const report: CaptureRetakeReport = {
    tenant: tenant.slug, target: options.target, request: options.request, kind, referenceCode: String(request.reference_code),
    key: options.key, sha256, bytes, page: (options.replaces ?? options.after) as string, entry: options.entry, deliveryId,
    inventory: "unchecked", pages: 0, applied: false, actor: { id: actor.id, email: actor.email, actedAs: actor.actedAs },
  };
  const writeReport = () => {
    providers.writeFile(`${name}.json`, JSON.stringify(report, null, 2) + "\n");
    log(`Report: ${name}.json`);
  };
  log(`Acting as ${actor.email} (${actor.id}), target ${options.target}`);
  const images: CurrentImage[] = (
    await read<Record<string, any>>(sql`SELECT captua_record_id, capture_id, pair_id, role, page_key, capture_key, capture_sha256,
        preview_key, preview_sha256, rotate_deg FROM capture_images WHERE tenant_id = ${t} AND delivery_id = ${delivery.id} ORDER BY rowid`)
  ).map((i) => ({
    recordId: Number(i.captua_record_id), captureId: String(i.capture_id), pairId: i.pair_id ?? null, role: i.role, pageKey: String(i.page_key),
    captureKey: String(i.capture_key), captureSha256: String(i.capture_sha256), previewKey: i.preview_key ?? null,
    previewSha256: i.preview_sha256 ?? null, rotateDeg: i.rotate_deg === null ? null : Number(i.rotate_deg),
  }));

  // The page named, in the published list, and the image it is on the current delivery.
  const find = (pageKey: string) => {
    const at = published.find((p) => p.pageKey === pageKey);
    const image = at
      ? images.find((i) => i.recordId === at.recordId && i.role === at.role)
      : images.find((i) => i.pageKey === pageKey && published.some((p) => p.recordId === i.recordId && p.role === i.role)) ?? images.find((i) => i.pageKey === pageKey);
    if (!image) throw stop(`The volume has no page ${pageKey}`);
    return { image, position: at?.seq ?? published.find((p) => p.recordId === image.recordId && p.role === image.role)?.seq ?? null };
  };
  const gapName = (gap: number) => (gap === 0 ? "before page 1" : `after page ${gap} (${published[gap - 1]?.pageKey})`);
  /** The page `--after` names; null for `start`. */
  const followed = () => {
    const after = options.after === "start" ? null : find(options.after as string);
    if (after && after.position === null) throw stop(`The page ${options.after} is not in the published volume`);
    return after;
  };
  /** Refuses a gap other than the one the request's new page was registered at. */
  const sameGap = (gap: number) => {
    if (request.gap_after !== null && Number(request.gap_after) !== gap) {
      throw stop(`The request already has a new page ${gapName(Number(request.gap_after))}: name that gap again, or withdraw the request`);
    }
  };

  /** The page `--replaces` names, which must be the request's. */
  const replaced = () => {
    const { image, position } = find(options.replaces as string);
    if (position !== Number(request.position)) throw stop(`The page ${options.replaces} is not the page the request is on (page ${request.position})`);
    return image;
  };

  const recorded = await read<{ id: string }>(sql`SELECT id FROM capture_deliveries WHERE tenant_id = ${t} AND id = ${deliveryId}`);
  if (recorded.length > 0) {
    if (kind === "insert") sameGap(followed()?.position ?? 0);
    else replaced();
    report.alreadyRecorded = true;
    log("This image is already registered for the request. Nothing to write.");
    writeReport();
    return report;
  }
  if (request.stage !== "waiting" && request.stage !== "sent") throw stop(`The request is at stage ${request.stage}, which takes no image`);
  if (request.state !== "published" && (request.state !== "received" || request.reopened_at === null)) {
    throw stop(`The volume is ${request.state}, not published`);
  }
  if (request.state === "received" && Number(request.ran) === 1) {
    throw stop("The volume is being processed again: run the command once its result is published");
  }

  const shots = (
    await read<Record<string, any>>(sql`SELECT * FROM capture_calibration_shots WHERE tenant_id = ${t} AND delivery_id = ${delivery.id} ORDER BY seq`)
  ).map((s) => ({
    captureId: String(s.capture_id), filename: String(s.filename), camera: String(s.camera), capturedAt: String(s.captured_at),
    settings: JSON.parse(String(s.settings)) as Record<string, unknown>, appliesFromCaptureId: String(s.applies_from_capture_id),
    captureKey: String(s.capture_key), captureSha256: String(s.capture_sha256), previewKey: s.preview_key ?? null,
    previewSha256: s.preview_sha256 ?? null, rotateDeg: s.rotate_deg === null ? null : Number(s.rotate_deg),
  }));
  if ([...images, ...shots].some((i) => i.captureKey === options.key || i.previewKey === options.key)) {
    throw stop(`The key ${options.key} is already an object of the volume; give the new image a key of its own`);
  }
  const records = await readStoredRecords(delivery.records);
  const current: CurrentDelivery = {
    referenceCode: String(request.reference_code), title: request.title, stem, root, contractMinor: delivery.contract_minor,
    records, images, calibration: shots, calibrationStatus: delivery.calibration_status, skippedReason: delivery.calibration_skipped_reason,
    published,
  };

  let change: RetakeChange;
  let recordId: number | null = null;
  let gapAfter: number | null = null;
  let entry: GapEntry | null = null;
  let seen: string | null = null;
  if (kind === "replace") {
    const image = replaced();
    recordId = image.recordId;
    change = { kind: "replace", recordId: image.recordId, role: image.role, image: { key: options.key, sha256 } };
  } else {
    const after = followed();
    gapAfter = after?.position ?? 0;
    if (gapAfter > 0 && published[gapAfter]?.recordId === published[gapAfter - 1].recordId) {
      throw stop("The missing page would fall between the two pages of one opening: name the opening's right page");
    }
    // An image sent before for this request is replaced, not added to, so the gap stays the one it has.
    const sent = records.find((r) => r.requestId === options.request);
    const before = sent && images.find((i) => i.recordId === sent.captuaRecordId);
    if (before) sameGap(gapAfter);
    const outline = await read<OutlineRow>(outlineSql(t, request.volume_id));
    const at = gapEntriesOf(outline, gapAfter);
    entry = at.find((e) => e.id === options.entry) ?? null;
    if (!entry && (at.length > 0 || options.entry !== null)) {
      throw stop("Name with --entry the entry the page joins", at.map((e) => `${e.id}  ${e.title ?? "(untitled)"}  from page ${e.startPage}`));
    }
    seen = entry && JSON.stringify(seenRangeOf(outline, entry.id, published.length));
    change = before
      ? { kind: "replace", recordId: before.recordId, role: before.role, image: { key: options.key, sha256 } }
      : { kind: "insert", after: after?.image ?? null, images: [{ key: options.key, sha256 }], requestId: options.request };
  }

  // The other requests sent and not yet answered, as the app counts them.
  const others = sql`FROM retake_requests o WHERE o.tenant_id = ${t} AND o.volume_id = ${request.volume_id} AND o.id <> ${options.request}
      AND o.state = 'open' AND o.stage = 'sent'`;
  // A page registered for a request withdrawn since is still in the delivery, and in the volume once it is published.
  const added = addedPages(records, published).filter((a) => a.requestId !== options.request);
  const withdrawn = new Set(
    (await read<{ id: string }>(sql`SELECT id FROM retake_requests WHERE tenant_id = ${t} AND volume_id = ${request.volume_id} AND state = 'withdrawn'
      AND id IN (SELECT value FROM json_each(${JSON.stringify(added.map((a) => a.requestId))}))`)).map((r) => r.id),
  );
  const left = added.filter((a) => withdrawn.has(a.requestId));
  const [taken] = await read<{ sent: number; at_gap: number }>(sql`SELECT (SELECT COUNT(*) ${others}) AS sent,
      (SELECT COUNT(*) ${others} AND o.kind = 'insert' AND o.gap_after = ${gapAfter}) AS at_gap`);
  if (Number(taken.at_gap) > 0 || (kind === "insert" && left.some((a) => a.gapAfter === gapAfter))) {
    throw stop(`Another missing page is already registered ${gapName(gapAfter as number)}: run the command for this one once the volume is published again`);
  }
  if (Number(taken.sent) + left.length >= MAX_SENT) {
    throw stop(`The volume already has ${MAX_SENT} requests with a new image: run the command for this one once the volume is published again`);
  }

  const manifest = parseCaptureManifest(retakeDelivery(current, change, { id: deliveryId, generatedAt: new Date(now).toISOString() }));
  const volume = manifest.volumes[0];
  recordId ??= volume.records.find((r) => r.requestId === options.request)?.captuaRecordId ?? null;

  // The volume, planned as it will stand once reopened.
  const existing: ExistingVolume = {
    id: pv, descriptionId: String(request.description_id), referenceCode: String(request.reference_code), kind: String(request.kind),
    state: "received", held: false, ran: false,
  };
  let planned = planVolumes({
    manifest, slug: tenant.slug, existing: [existing], newId: providers.newId,
    descriptions: new Map([[existing.referenceCode, { id: existing.descriptionId, referenceCode: existing.referenceCode }]]),
  });
  let listing = new Map<string, number>();
  if (providers.b2 && planned[0].action !== "skip") {
    const bucketId = await findRecordBucket(providers.b2, federation.pipeline_masters_bucket, "masters bucket", log);
    listing = new Map((await providers.b2.listFiles(bucketId, prefix)).map((f) => [f.fileName, f.contentLength]));
    const size = listing.get(options.key);
    if (size === undefined) throw stop(`The masters bucket has no object ${options.key}`);
    if (size !== bytes) throw stop(`The object ${options.key} has ${size} bytes and the file ${options.file} has ${bytes}`);
    planned = applyInventory(planned, new Map([[prefix, listing]]));
    report.inventory = "checked";
  }
  // The same check of the published openings as `capture register`, on the delivery about to be written.
  const refused = [...(planned[0].action === "skip" ? planned[0].detail ?? [] : []), ...publishedOpeningProblems(volume, published).map((p) => p.message)];
  if (planned[0].action === "skip" || refused.length > 0) throw stop("The volume with the new image is refused", refused);
  report.pages = planned[0].pages?.length ?? 0;

  const registration = await fileRegistrationSql({
    tenantId: t, manifest, volume: planned[0], digest: await bodyDigest(manifest),
    masters: { endpoint: federation.pipeline_delivery_endpoint, bucket: federation.pipeline_masters_bucket },
    listing, previous: records, now, newId: providers.newId,
  });
  const statements = [
    ...captureAccessGuards(access.access),
    guard(
      render(sql`EXISTS (SELECT 1 FROM retake_requests WHERE tenant_id = ${t} AND id = ${options.request} AND state = 'open'
        AND stage = ${request.stage} AND sent_delivery_id IS ${request.sent_delivery_id})`).replace(/;$/, ""),
      REQUEST_MESSAGE,
    ),
    guard(
      render(sql`(SELECT COUNT(*) ${others}) < ${MAX_SENT} AND NOT EXISTS (SELECT 1 ${others} AND o.kind = 'insert' AND o.gap_after = ${gapAfter})`).replace(/;$/, ""),
      ROOM_MESSAGE,
    ),
    guard(
      render(sql`EXISTS (SELECT 1 FROM pipeline_volumes w JOIN capture_deliveries d ON d.tenant_id = w.tenant_id AND d.pipeline_volume_id = w.id
        WHERE w.tenant_id = ${t} AND w.id = ${pv} AND d.id = ${delivery.id} AND d.state = 'registered'
          AND (w.state = 'published' OR (w.state = 'received' AND w.reopened_at IS NOT NULL AND NOT ${ranSinceOpenSql(t, sql`w.id`)})))`).replace(/;$/, ""),
      VOLUME_MESSAGE,
    ),
    render(reopenSql({ tenantId: t, volumeId: pv, now })),
    ...registration.statements,
    render(sql`UPDATE retake_requests SET kind = ${kind}, gap_after = ${gapAfter}, entry_id = ${entry?.id ?? null}, entry_seen = ${seen},
        sent_at = ${now}, sent_by = ${actor.id}, sent_delivery_id = ${deliveryId}, sent_record_id = ${recordId},
        sent_request_id = ${kind === "insert" ? options.request : null}, stage = 'sent'
      WHERE tenant_id = ${t} AND id = ${options.request} AND state = 'open'`),
    guard(
      render(sql`EXISTS (SELECT 1 FROM retake_requests r JOIN capture_deliveries d ON d.tenant_id = r.tenant_id AND d.id = r.sent_delivery_id
        WHERE r.tenant_id = ${t} AND r.id = ${options.request} AND d.id = ${deliveryId} AND d.state = 'registered')`).replace(/;$/, ""),
      VOLUME_MESSAGE,
    ),
  ];
  const sqlFile = `${name}.sql`;
  const sqlText = statements.join("\n") + "\n";
  log(
    kind === "replace"
      ? `${report.referenceCode}: ${options.key} takes the place of ${options.replaces}`
      : `${report.referenceCode}: ${options.key} goes ${gapAfter === 0 ? "before page 1" : `after ${options.after}`}${entry ? `, in the entry ${entry.title ?? entry.id}` : ""}`,
  );
  if (report.inventory === "unchecked") log("  [unchecked] masters bucket (no B2 credentials)");
  providers.createFile(sqlFile, sqlText);
  log(`Wrote ${statements.length} statements to ${sqlFile}`);
  writeReport();
  if (!options.apply) return report;

  await applyCheckedSqlFile(providers, sqlFile, sqlText, statements, log, stop);
  report.applied = true;
  const [after] = await read<{ state: string; pages: number; delivery_id: string | null; stage: string | null }>(sql`SELECT w.state,
      (SELECT COUNT(*) FROM pipeline_volume_pages p WHERE p.tenant_id = ${t} AND p.pipeline_volume_id = w.id) AS pages,
      (SELECT d.id FROM capture_deliveries d WHERE d.tenant_id = ${t} AND d.pipeline_volume_id = w.id AND d.state = 'registered') AS delivery_id,
      (SELECT r.stage FROM retake_requests r WHERE r.tenant_id = ${t} AND r.id = ${options.request}) AS stage
    FROM pipeline_volumes w WHERE w.tenant_id = ${t} AND w.id = ${pv}`);
  writeReport();
  if (!after || after.state !== "received" || Number(after.pages) !== report.pages || after.delivery_id !== deliveryId || after.stage !== "sent") {
    throw stop("The re-read does not match what was written; see the report");
  }
  log(`Registered as delivery ${deliveryId}: ${report.pages} pages, waiting for capture QC.`);
  return report;
}

// @version v0.12.0
