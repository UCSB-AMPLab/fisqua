/**
 * Pages — Applying a Retake to the Cataloguing Volume
 *
 * This module deals with what follows on the cataloguing side when a
 * volume Fisqua processed is published again with a page retaken or a
 * missing one added: its pages, entries, page text, the queries that
 * cite its images, the retake requests met, and the manifests of the
 * descriptions made from its entries.
 *
 * `readPageChange` compares the page list of the standing publication
 * with the volume's current one (`page-change.ts`) and finds the
 * cataloguing volume of the same description. A volume with no earlier
 * list, or no cataloguing volume, has no change to apply. It refuses a
 * list that lacks an opening published before (`pages_removed`) or has
 * two in another order (`pages_reordered`), and a cataloguing volume
 * that shows another manifest, any fragment on its address aside, or
 * another number of pages (`cataloguing_volume_differs`).
 *
 * `pageChangeStatements` gives the statements for the publication's own
 * batch, so readers of the catalogue see the change whole or not at all.
 * What each row becomes is worked out from the volume as it was read, and
 * the batch opens with guards that the standing publication, the
 * volume's pages, its entries and its open requests are still those
 * (`isPageChangeStale` recognises their refusal; the caller reads again).
 * The number of statements does not depend on how many entries or
 * requests there are. After the guards they run in this order:
 *
 *   1. The pages kept: position, image, size and label. A page keeps its
 *      id, and with it its flags and comments. Then the pages inserted.
 *   2. The entries' ranges (`moveEntries`).
 *   3. The open requests. One sent for a new image is met when the
 *      opening's image changed. One sent for a missing page is met when
 *      its pages joined an entry: the one chosen for them, while it
 *      still has the range it had then and reaches the same page, or one that covers both sides of
 *      the gap, which takes them whatever was chosen. It is met too when
 *      there was no entry at the gap and there is none. Otherwise it
 *      waits at stage `needs_entry`, with its pages outside every entry.
 *      A request the new handover does not answer goes back to `queued`,
 *      to be sent again, or to `waiting` where the images are registered
 *      with the command. The gap and the entry's range that an open
 *      request keeps move with the pages; the gap stays between two
 *      openings, beside the request's entry (`gapAfterChange`).
 *   4. The volume's page count, and its `pages_revision`, by which a
 *      screen opened before is refused when it saves.
 *   5. The page text of the descriptions made from the entries, where
 *      they have any, copied from the volume's own (`pageTextStatements`).
 *   6. The crops and transcribed lines cited in open queries
 *      (`evidenceStatements`): the image and canvas of each move to the
 *      page's new ones. One on a page whose image was replaced stays on
 *      the image it was measured on, whose tiles are kept.
 *   7. A `volume_page_changes` row in state `manifests`.
 *
 * `resumePageChanges` does what cannot be in a batch: it stores a new
 * manifest for each description made from the volume's entries, every
 * one, since the volume's images have a new address. It goes through the
 * descriptions in id order, a chunk at a time, queues each chunk's
 * manifests (`pending_manifests`) with the change's cursor in one batch,
 * only while the volume's pages and the cursor are the ones it read
 * together, and has them written by the writer promotion uses, whose
 * statements count against the call's budget one by one. The publish request
 * starts it and the scheduled sweep carries on where it stopped; a
 * change is done once no manifest of its volume is left to write, and
 * only if the volume's pages are still those the manifests were made of.
 *
 * Page text is copied only while the volume's own has one row per page.
 * A description that holds a transcript with no run (text brought in by
 * hand) keeps it.
 *
 * @version v0.12.0
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { descriptions } from "../../db/schema";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { readStoredRecords, type StoredRecord } from "../capture/link.server";
import { withoutFragment, type ParsedManifest } from "../iiif.server";
import { rawBatchItem } from "../pipeline/callback.server";
import type { ManifestWriter } from "../pipeline/canonical.server";
import { ownSuffixed } from "../manifest-address";
import { buildDocumentManifest, manifestObjectPath, ownManifestSegment } from "../promote/manifest-builder";
import { countInvocationQueries } from "../invocation-queries.server";
import { jsonChunks, writePendingManifests, type ManifestTarget } from "../promote/promote.server";
import { nextVersionSql } from "../record-version.server";
import { UUID_V4_SQL } from "../stewardship.server";
import { OPEN_TASK_STATES } from "../tasks/types";
import { lastPages } from "./entry-ends";
import { entryEndsSql, outlineSql, type OutlineRow } from "./entry-ends.server";
import { gapEntriesOf, rangeOf, sameAsSeen, sameRange, seenRangeOf, type EntryRange, type SeenRange } from "./entry-gap.server";
import { moveEntries, type Claim } from "./entry-moves";
import { comparePages, positionAfter, shiftGap, type PageChange } from "./page-change";
import { readPublishedPages, readVolumePages, type PublishedPage } from "./published-pages.server";

type Db = DrizzleD1Database<any>;
type ManifestPage = ParsedManifest["pages"][number];

/** At most this many bytes of JSON go in one statement. */
const LIST_BYTES = 90_000;
const inList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

/** What a publication changes in the volume's page list, and the publication it was compared with. */
export interface ListChange {
  change: PageChange;
  after: PublishedPage[];
  /** The publication that stands. */
  standingId: string;
}

/** A change to apply to a cataloguing volume. */
export interface CataloguingChange extends ListChange {
  volumeId: string;
  /** The volume's `pages_revision` when it was read. */
  revision: number;
}

export type PageChangeRefusal = "cataloguing_volume_differs" | "pages_removed" | "pages_reordered";

/** What a publication of the volume would change in its page list and in its cataloguing volume (module header). */
export async function readPageChange(
  db: Db,
  args: { tenantId: string; pipelineVolumeId: string; descriptionId: string; canonicalUrl: string },
): Promise<
  | { ok: true; list: ListChange | null; found: CataloguingChange | null }
  | { ok: false; reason: PageChangeRefusal; detail: Record<string, unknown> }
> {
  const { tenantId: t } = args;
  // Read before the lists, so a change made in between is caught by the batch's guards.
  const standing = await db.get<{ id: string }>(sql`SELECT id FROM pipeline_publications
    WHERE tenant_id = ${t} AND pipeline_volume_id = ${args.pipelineVolumeId} AND status = 'published' AND superseded_at IS NULL`);
  if (!standing) return { ok: true, list: null, found: null };
  const volume = await db.get<{ id: string; manifest_url: string; pages: number; revision: number }>(sql`SELECT v.id, v.manifest_url,
      v.pages_revision AS revision, (SELECT COUNT(*) FROM volume_pages p WHERE p.tenant_id = ${t} AND p.volume_id = v.id) AS pages
    FROM volumes v WHERE v.tenant_id = ${t} AND v.description_id = ${args.descriptionId}`);
  const before = await readPublishedPages(db, t, args.pipelineVolumeId);
  if (before.length === 0) return { ok: true, list: null, found: null };
  const after = await readVolumePages(db, t, args.pipelineVolumeId);
  const compared = comparePages(before, after);
  if (!compared.ok) return { ok: false, reason: compared.reason, detail: { record_ids: compared.recordIds } };
  const list = { change: compared.change, after, standingId: standing.id };
  if (!volume) return { ok: true, list, found: null };
  if (withoutFragment(volume.manifest_url) !== withoutFragment(args.canonicalUrl) || Number(volume.pages) !== before.length) {
    return { ok: false, reason: "cataloguing_volume_differs", detail: { volume_id: volume.id } };
  }
  return { ok: true, list, found: { ...list, volumeId: volume.id, revision: Number(volume.revision) } };
}

// ---------------------------------------------------------------------------
// The batch
// ---------------------------------------------------------------------------

export interface PageChangeInput extends CataloguingChange {
  tenantId: string;
  publicationId: string;
  pipelineVolumeId: string;
  /** The volume's own description. */
  descriptionId: string;
  /** The new manifest's pages, in order. */
  pages: ManifestPage[];
  userId: string;
  now: number;
  newId: () => string;
}

interface OpenRequest {
  id: string;
  stage: string;
  kind: "replace" | "insert" | null;
  gap_after: number | null;
  entry_id: string | null;
  entry_seen: string | null;
  sent_record_id: number | null;
  sent_request_id: string | null;
}

const STALE = "page_change_stale";

/** Whether the batch was stopped because what it was worked out from has changed since. */
export const isPageChangeStale = (err: unknown): boolean => isBatchGuardError(err, STALE);

/** The guard that no other publication took the place of the one compared with, read before the batch supersedes it. */
export function standingGuard(db: Db, args: { tenantId: string; standingId: string }): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM pipeline_publications WHERE tenant_id = ${args.tenantId} AND id = ${args.standingId}
      AND status = 'published' AND superseded_at IS NULL)`,
    STALE,
  );
}

/** The guard that the volume's entries are the ones read. */
function entryGuards(db: Db, t: string, v: string, outline: OutlineRow[]): BatchItem<"sqlite">[] {
  const rows = outline.map((r) => [r.id, r.parentId, r.position, r.startPage, r.startY, r.endPage, r.endY]);
  const at = (n: number) => sql.raw(`json_extract(j.value, '$[${n}]')`);
  // A fraction can lose its last digit on its way through JSON.
  const near = (column: string, n: number) => sql`(${sql.raw(column)} IS ${at(n)} OR ABS(${sql.raw(column)} - ${at(n)}) < 1e-9)`;
  return [
    composeBatchGuard(db, sql`(SELECT COUNT(*) FROM entries e WHERE e.tenant_id = ${t} AND e.volume_id = ${v}) = ${outline.length}`, STALE),
    ...jsonChunks(rows, LIST_BYTES).map((part) =>
      composeBatchGuard(
        db,
        sql`NOT EXISTS (SELECT 1 FROM json_each(${part}) j WHERE NOT EXISTS (SELECT 1 FROM entries e
          WHERE e.id = ${at(0)} AND e.tenant_id = ${t} AND e.volume_id = ${v} AND e.parent_id IS ${at(1)} AND e.position = ${at(2)}
            AND e.start_page = ${at(3)} AND ${near("e.start_y", 4)} AND e.end_page IS ${at(5)} AND ${near("e.end_y", 6)}))`,
        STALE,
      ),
    ),
  ];
}

/** Writes the ranges that differ between the outline read and the one wanted, while the entries are still the ones read. */
export function entryRangeStatements(
  db: Db,
  args: { tenantId: string; volumeId: string; before: OutlineRow[]; after: OutlineRow[]; now: number },
): { guards: BatchItem<"sqlite">[]; statements: BatchItem<"sqlite">[] } {
  const { tenantId: t, volumeId: v, before, after, now } = args;
  const was = new Map(before.map((r) => [r.id, rangeOf(r)]));
  const rows = after.filter((r) => !sameRange(rangeOf(r), was.get(r.id) as EntryRange)).map((r) => [r.id, r.startPage, r.startY, r.endPage, r.endY]);
  return {
    guards: entryGuards(db, t, v, before),
    statements: jsonChunks(rows, LIST_BYTES).map((part) =>
      rawBatchItem(
        db,
        sql`UPDATE entries SET start_page = json_extract(j.value, '$[1]'), start_y = json_extract(j.value, '$[2]'),
            end_page = json_extract(j.value, '$[3]'), end_y = json_extract(j.value, '$[4]'), updated_at = ${now}
          FROM json_each(${part}) j
          WHERE entries.tenant_id = ${t} AND entries.volume_id = ${v} AND entries.id = json_extract(j.value, '$[0]')`,
      ),
    ),
  };
}

/** The statements that apply the change (module header): the guards go first in the publication's batch, the rest last. */
export async function pageChangeStatements(
  db: Db,
  input: PageChangeInput,
): Promise<{ guards: BatchItem<"sqlite">[]; statements: BatchItem<"sqlite">[] }> {
  const { tenantId: t, volumeId: v, change, pages, after, now } = input;
  if (pages.length !== after.length) throw new Error("The manifest and the page list differ in length");

  const stored = await db.all<{ id: string; position: number; image_url: string }>(
    sql`SELECT id, position, image_url FROM volume_pages WHERE tenant_id = ${t} AND volume_id = ${v} ORDER BY position`,
  );
  const pageAt = new Map(stored.map((p) => [Number(p.position), p]));
  const outline = await db.all<OutlineRow>(outlineSql(t, v));
  const guards: BatchItem<"sqlite">[] = [
    composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM volumes w WHERE w.tenant_id = ${t} AND w.id = ${v} AND w.pages_revision = ${input.revision})`, STALE),
  ];
  const statements: BatchItem<"sqlite">[] = [];

  // 1. The pages.
  const facts = (to: number) => {
    const p = pages[to - 1];
    return [to, p.imageUrl, p.width, p.height, p.label];
  };
  const kept = change.map.map((m) => {
    const page = pageAt.get(m.from);
    if (!page) throw new Error(`The cataloguing volume has no page ${m.from}`);
    return [page.id, ...facts(m.to)];
  });
  for (const part of jsonChunks(kept, LIST_BYTES)) {
    statements.push(
      rawBatchItem(
        db,
        sql`UPDATE volume_pages SET position = json_extract(j.value, '$[1]'), image_url = json_extract(j.value, '$[2]'),
            width = json_extract(j.value, '$[3]'), height = json_extract(j.value, '$[4]'), label = json_extract(j.value, '$[5]')
          FROM json_each(${part}) j
          WHERE volume_pages.tenant_id = ${t} AND volume_pages.volume_id = ${v} AND volume_pages.id = json_extract(j.value, '$[0]')`,
      ),
    );
  }
  const newIds = new Map(change.inserted.map((i) => [i.to, input.newId()]));
  for (const part of jsonChunks(change.inserted.map((i) => [newIds.get(i.to), ...facts(i.to)]), LIST_BYTES)) {
    statements.push(
      rawBatchItem(
        db,
        sql`INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, label, created_at)
          SELECT json_extract(j.value, '$[0]'), ${t}, ${v}, json_extract(j.value, '$[1]'), json_extract(j.value, '$[2]'),
                 json_extract(j.value, '$[3]'), json_extract(j.value, '$[4]'), json_extract(j.value, '$[5]'), ${now}
          FROM json_each(${part}) j`,
      ),
    );
  }

  // 2 and 3. The entries and the open requests.
  const requests = await db.all<OpenRequest>(sql`SELECT id, stage, kind, gap_after, entry_id, entry_seen, sent_record_id, sent_request_id
    FROM retake_requests WHERE tenant_id = ${t} AND volume_id = ${v} AND state = 'open' ORDER BY requested_at, id`);
  const delivery = await db.get<{ records: string | null; route: string }>(sql`SELECT records, route FROM capture_deliveries
    WHERE tenant_id = ${t} AND pipeline_volume_id = ${input.pipelineVolumeId} AND state = 'registered'`);
  const answers = requests.some((r) => r.sent_request_id !== null) ? answeredInsertions(change, requests, { rows: outline, pageCount: stored.length }, await readStoredRecords(delivery?.records ?? null)) : [];
  const moved = moveEntries(outline, change, stored.length, answers.flatMap((a) => a.claims));
  const entries = entryRangeStatements(db, { tenantId: t, volumeId: v, before: outline, after: moved.rows, now });
  guards.push(...entries.guards, ...requestGuards(db, t, v, requests));
  statements.push(...entries.statements);
  statements.push(...requestStatements(db, input, { requests, answers, placed: moved.placed, before: { rows: outline, pageCount: stored.length }, after: moved.rows, newIds, route: delivery?.route ?? null }));

  // 4. The volume.
  statements.push(
    rawBatchItem(
      db,
      sql`UPDATE volumes SET page_count = ${after.length}, pages_revision = pages_revision + 1, updated_at = ${now} WHERE tenant_id = ${t} AND id = ${v}`,
    ),
  );

  // 5. Page text, from the entries as the statements above leave them.
  statements.push(...(await pageTextStatements(db, { tenantId: t, volumeId: v, descriptionId: input.descriptionId, pageCount: after.length, now })));

  // 6. Queries.
  statements.push(
    ...(await evidenceStatements(db, {
      tenantId: t,
      volumeId: v,
      images: new Map(stored.map((p) => [Number(p.position), p.image_url])),
      moved: new Map(change.map.filter((m) => !m.replaced).map((m) => [m.from, { position: m.to, imageUrl: pages[m.to - 1].imageUrl }])),
      before: outline,
      after: moved.rows,
    })),
  );

  // 7. The manifests to rebuild. An earlier change of the volume still
  // under way is covered by this one, which starts from the first.
  statements.push(
    rawBatchItem(
      db,
      sql`UPDATE volume_page_changes SET state = 'done', finished_at = ${now} WHERE tenant_id = ${t} AND volume_id = ${v} AND state = 'manifests'`,
    ),
    rawBatchItem(
      db,
      sql`INSERT INTO volume_page_changes (id, tenant_id, volume_id, publication_id, page_map, state, created_at)
        VALUES (${input.newId()}, ${t}, ${v}, ${input.publicationId}, ${JSON.stringify(change)}, 'manifests', ${now})`,
    ),
  );
  return { guards, statements };
}

/** A request for a missing page whose pages came. */
interface Answer {
  requestId: string;
  /** The new positions of its pages. */
  pages: number[];
  /** One for each run of its pages at one gap. */
  claims: Claim[];
  /** The pages are where it asked, no entry was at the gap when it was sent, and none is now. */
  noEntry: boolean;
}

const seenOf = (r: OpenRequest): SeenRange | null => (r.entry_seen === null ? null : (JSON.parse(r.entry_seen) as SeenRange));

/** A volume's entries, and its number of pages, which the last ones reach. */
interface Outline {
  rows: OutlineRow[];
  pageCount: number;
}

/** The request's entry still has the range kept with it. */
function entryStands(r: OpenRequest, outline: Outline): boolean {
  const seen = seenOf(r);
  const now = seenRangeOf(outline.rows, r.entry_id, outline.pageCount);
  return seen !== null && now !== null && sameAsSeen(now, seen);
}

/** The sent requests for a missing page whose pages came, told by the request id the unit gives each record it adds. */
function answeredInsertions(change: PageChange, requests: OpenRequest[], outline: Outline, records: StoredRecord[]): Answer[] {
  const recordsOf = new Map<string, Set<number>>();
  for (const r of records) {
    if (r.requestId) recordsOf.set(r.requestId, (recordsOf.get(r.requestId) ?? new Set()).add(r.captuaRecordId));
  }
  return requests.flatMap((request) => {
    if (request.stage !== "sent" || request.kind !== "insert" || request.sent_request_id === null || request.gap_after === null) return [];
    const own = recordsOf.get(request.sent_request_id);
    const pages = change.inserted.filter((i) => own?.has(i.recordId));
    if (pages.length === 0) return [];
    const asked = Number(request.gap_after);
    const stands = entryStands(request, outline);
    const runs: Array<{ from: number; to: number; gap: number }> = [];
    for (const p of pages) {
      const last = runs[runs.length - 1];
      if (last && last.gap === p.after && last.to === p.to - 1) last.to = p.to;
      else runs.push({ from: p.to, to: p.to, gap: p.after });
    }
    const inPlace = runs.length === 1 && runs[0].gap === asked;
    return [
      {
        requestId: request.id,
        pages: pages.map((p) => p.to),
        claims: runs.map((run, i) => ({ id: `${request.id}/${i}`, entryId: inPlace && stands ? request.entry_id : null, ...run })),
        noEntry: inPlace && request.entry_seen === null && gapEntriesOf(outline.rows, asked).length === 0,
      },
    ];
  });
}

/** The guard that the volume's open requests are the ones read. */
function requestGuards(db: Db, t: string, v: string, requests: OpenRequest[]): BatchItem<"sqlite">[] {
  const rows = requests.map((r) => [r.id, r.stage, r.gap_after, r.entry_id, r.entry_seen, r.sent_record_id, r.sent_request_id]);
  const at = (n: number) => sql.raw(`json_extract(j.value, '$[${n}]')`);
  return [
    composeBatchGuard(db, sql`(SELECT COUNT(*) FROM retake_requests q WHERE q.tenant_id = ${t} AND q.volume_id = ${v} AND q.state = 'open') = ${requests.length}`, STALE),
    ...jsonChunks(rows, LIST_BYTES).map((part) =>
      composeBatchGuard(
        db,
        sql`NOT EXISTS (SELECT 1 FROM json_each(${part}) j WHERE NOT EXISTS (SELECT 1 FROM retake_requests q
          WHERE q.id = ${at(0)} AND q.tenant_id = ${t} AND q.volume_id = ${v} AND q.state = 'open' AND q.stage = ${at(1)} AND q.gap_after IS ${at(2)}
            AND q.entry_id IS ${at(3)} AND q.entry_seen IS ${at(4)} AND q.sent_record_id IS ${at(5)} AND q.sent_request_id IS ${at(6)}))`,
        STALE,
      ),
    ),
  ];
}

/**
 * Where a request's gap is after the change. Pages inserted at it leave
 * several gaps in its place: of those between two openings, the first
 * its entry touches, or else the first.
 */
function gapAfterChange(gap: number, change: PageChange, entryId: string | null, after: { rows: OutlineRow[]; pages: PublishedPage[] }): number {
  const from = shiftGap(gap, change);
  const record = (position: number) => after.pages[position - 1]?.recordId;
  const next = change.map.find((m) => m.from === gap + 1)?.to ?? after.pages.length + 1;
  const free = Array.from({ length: next - from }, (_, i) => from + i).filter((g) => g === 0 || record(g) !== record(g + 1));
  return free.find((g) => entryId !== null && gapEntriesOf(after.rows, g).some((e) => e.id === entryId)) ?? free[0] ?? from;
}

/** Writes what each open request becomes (module header). */
function requestStatements(
  db: Db,
  input: PageChangeInput,
  a: {
    requests: OpenRequest[];
    answers: Answer[];
    placed: Set<string>;
    before: Outline;
    after: OutlineRow[];
    newIds: Map<number, string>;
    /** How the volume's images reach Fisqua: a scanner's (`link`) or the command's (`file`). */
    route: string | null;
  },
): BatchItem<"sqlite">[] {
  const { change, now } = input;
  const placeOf = new Map(change.map.map((m) => [m.to, m]));
  const changed = new Set(input.after.filter((p) => placeOf.get(p.seq)?.replaced).map((p) => p.recordId));
  const answerOf = new Map(a.answers.map((x) => [x.requestId, x]));
  /** The range kept with a request: the entry's new one while it had the one kept, else that one moved. */
  const seenNow = (r: OpenRequest): string | null => {
    const seen = seenOf(r);
    if (seen === null) return null;
    const moved = (page: number) => positionAfter(page, change);
    const range: SeenRange = entryStands(r, a.before)
      ? (seenRangeOf(a.after, r.entry_id, input.after.length) as SeenRange)
      : { ...seen, startPage: moved(seen.startPage), endPage: seen.endPage === null ? null : moved(seen.endPage), lastPage: seen.lastPage && moved(seen.lastPage) };
    // What it was kept without, it stays without.
    return JSON.stringify({ ...range, lastPage: seen.lastPage === undefined ? undefined : range.lastPage, lastY: seen.lastY === undefined ? undefined : range.lastY });
  };
  const lists = { rows: a.after, pages: input.after };
  const rows = a.requests.map((r) => {
    const gap = r.gap_after === null ? null : gapAfterChange(Number(r.gap_after), change, r.entry_id, lists);
    const row = (state: string, stage: string, inserted: string | null, taken: boolean) => [r.id, state, stage, gap, seenNow(r), inserted, taken ? 1 : 0];
    if (r.stage !== "sent") return row("open", r.stage, null, false);
    if (r.kind === "replace" && r.sent_record_id !== null && changed.has(Number(r.sent_record_id))) return row("met", "sent", null, false);
    const answer = answerOf.get(r.id);
    if (!answer) return row("open", a.route === "link" ? "queued" : "waiting", null, true);
    const met = answer.noEntry || answer.claims.every((c) => a.placed.has(c.id));
    return row(met ? "met" : "open", met ? "sent" : "needs_entry", JSON.stringify(answer.pages.map((p) => a.newIds.get(p))), false);
  });
  const at = (n: number) => sql.raw(`json_extract(j.value, '$[${n}]')`);
  /** Cleared when the request goes back to be sent again. */
  const sent = (column: string) => sql`CASE WHEN ${at(6)} = 1 THEN NULL ELSE ${sql.raw(column)} END`;
  return jsonChunks(rows, LIST_BYTES).map((part) =>
    rawBatchItem(
      db,
      sql`UPDATE retake_requests SET state = ${at(1)}, stage = ${at(2)}, gap_after = ${at(3)}, entry_seen = ${at(4)},
          inserted_page_ids = COALESCE(${at(5)}, inserted_page_ids),
          sent_at = ${sent("sent_at")}, sent_delivery_id = ${sent("sent_delivery_id")}, sent_record_id = ${sent("sent_record_id")},
          sent_request_id = ${sent("sent_request_id")},
          closed_at = CASE WHEN ${at(1)} = 'met' THEN ${now} END, closed_by = CASE WHEN ${at(1)} = 'met' THEN ${input.userId} END
        FROM json_each(${part}) j
        WHERE retake_requests.tenant_id = ${input.tenantId} AND retake_requests.id = json_extract(j.value, '$[0]') AND retake_requests.state = 'open'`,
    ),
  );
}

/**
 * Copies the volume's page text to the descriptions made from its
 * entries, numbered from 1, for those that have page text (module
 * header). A description's version moves with its pages.
 */
export async function pageTextStatements(
  db: Db,
  args: { tenantId: string; volumeId: string; descriptionId: string; pageCount: number; now: number },
): Promise<BatchItem<"sqlite">[]> {
  const { tenantId: t, volumeId: v, now } = args;
  const holders = await db.all<{ id: string }>(sql`SELECT DISTINCT e.promoted_description_id AS id FROM entries e
    WHERE e.tenant_id = ${t} AND e.volume_id = ${v} AND e.promoted_description_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM ocr_pages o WHERE o.tenant_id = ${t} AND o.description_id = e.promoted_description_id)
      AND NOT EXISTS (SELECT 1 FROM ocr_pages o WHERE o.tenant_id = ${t} AND o.description_id = e.promoted_description_id AND o.run_id IS NULL)`);
  if (holders.length === 0) return [];
  const ids = sql`(SELECT value FROM json_each(${JSON.stringify(holders.map((h) => h.id))}))`;
  const complete = sql`(SELECT COUNT(*) FROM ocr_pages w WHERE w.tenant_id = ${t} AND w.description_id = ${args.descriptionId} AND w.run_id IS NOT NULL) = ${args.pageCount}`;
  return [
    db
      .update(descriptions)
      .set({ updatedAt: nextVersionSql(descriptions.updatedAt, now) })
      .where(and(eq(descriptions.tenantId, t), sql`${descriptions.id} IN ${ids}`, complete)),
    rawBatchItem(db, sql`DELETE FROM ocr_pages WHERE tenant_id = ${t} AND description_id IN ${ids} AND ${complete}`),
    rawBatchItem(
      db,
      sql`INSERT OR IGNORE INTO ocr_pages (id, tenant_id, description_id, page_seq, text, source_key, alto_key, run_id, created_at)
        SELECT ${UUID_V4_SQL}, ${t}, e.promoted_description_id, o.page_seq - e.start_page + 1, o.text, o.source_key, o.alto_key, o.run_id, ${now}
        FROM entries e
        JOIN ${entryEndsSql(t, v)} x ON x.id = e.id
        JOIN ocr_pages o ON o.tenant_id = ${t} AND o.description_id = ${args.descriptionId}
          AND o.page_seq BETWEEN x.start_page AND x.end_page
        WHERE e.tenant_id = ${t} AND e.volume_id = ${v} AND e.promoted_description_id IN ${ids} AND ${complete}
        ORDER BY e.promoted_description_id, o.page_seq`,
    ),
  ];
}

const folderOf = (url: string) => url.slice(0, url.lastIndexOf("/") + 1);

/**
 * Moves what open queries cite on the volume's images, and on the
 * manifests of the descriptions made from its entries, whose canvases
 * are counted from the entry's first page. A guard goes with them, that
 * no other query citing them is open when the batch runs: one filed since
 * the read makes the change be worked out again. `images` has every page's
 * address before, `moved` the new place and address of each page whose
 * image is the same, both by old position; `before` and `after` are the
 * outlines.
 */
export async function evidenceStatements(
  db: Db,
  args: {
    tenantId: string;
    volumeId: string;
    images: Map<number, string>;
    moved: Map<number, { position: number; imageUrl: string }>;
    before: OutlineRow[];
    after: OutlineRow[];
  },
): Promise<BatchItem<"sqlite">[]> {
  const { tenantId: t, volumeId: v, images, moved } = args;
  /** The new address of each image and canvas that moves, by the old one. */
  const services = new Map<string, string>();
  const canvases = new Map<string, string>();
  for (const [from, to] of moved) {
    const old = images.get(from) as string;
    services.set(old, to.imageUrl);
    canvases.set(`${folderOf(old)}canvas/${from}`, `${folderOf(to.imageUrl)}canvas/${to.position}`);
  }
  const roots = new Set([...images.values()].map(folderOf));

  const made = await db.all<{ entry_id: string; url: string | null }>(sql`SELECT e.id AS entry_id, d.iiif_manifest_url AS url
    FROM entries e JOIN descriptions d ON d.id = e.promoted_description_id AND d.tenant_id = ${t}
    WHERE e.tenant_id = ${t} AND e.volume_id = ${v}`);
  const was = new Map(args.before.map((r) => [r.id, r]));
  const is = new Map(args.after.map((r) => [r.id, r]));
  const endOf = lastPages(args.before, images.size);
  for (const m of made) {
    const row = was.get(m.entry_id);
    const now = is.get(m.entry_id);
    if (!row || !now || !m.url) continue;
    const folder = folderOf(m.url);
    roots.add(folder);
    for (let p = row.startPage; p <= (endOf.get(row.id) as number); p += 1) {
      const to = moved.get(p);
      if (to) canvases.set(`${folder}canvas/${p - row.startPage + 1}`, `${folder}canvas/${to.position - now.startPage + 1}`);
    }
  }

  const queries = await db.all<{ task_id: string; payload: string }>(sql`SELECT q.task_id, q.payload FROM query_tasks q
    JOIN tasks k ON k.id = q.task_id AND k.tenant_id = q.tenant_id
    WHERE q.tenant_id = ${t} AND k.state IN (${inList(OPEN_TASK_STATES)})
      AND EXISTS (SELECT 1 FROM json_each(${JSON.stringify([...roots])}) r WHERE instr(q.payload, r.value) > 0)`);
  const edits: Array<{ id: string; evidence: unknown }> = [];
  for (const q of queries) {
    const evidence = (JSON.parse(q.payload) as { evidence?: { htr?: Array<{ canvasId: string }>; crops?: Array<{ canvasId: string; imageServiceId: string }> } }).evidence;
    if (!evidence) continue;
    const next = {
      ...evidence,
      ...(evidence.htr ? { htr: evidence.htr.map((h) => ({ ...h, canvasId: canvases.get(h.canvasId) ?? h.canvasId })) } : {}),
      ...(evidence.crops
        ? { crops: evidence.crops.map((c) => ({ ...c, canvasId: canvases.get(c.canvasId) ?? c.canvasId, imageServiceId: services.get(c.imageServiceId) ?? c.imageServiceId })) }
        : {}),
    };
    if (JSON.stringify(next) !== JSON.stringify(evidence)) edits.push({ id: q.task_id, evidence: next });
  }
  const read = composeBatchGuard(
    db,
    sql`NOT EXISTS (SELECT 1 FROM query_tasks q JOIN tasks k ON k.id = q.task_id AND k.tenant_id = q.tenant_id
      WHERE q.tenant_id = ${t} AND k.state IN (${inList(OPEN_TASK_STATES)})
        AND q.task_id NOT IN (SELECT value FROM json_each(${JSON.stringify(queries.map((q) => q.task_id))}))
        AND EXISTS (SELECT 1 FROM json_each(${JSON.stringify([...roots])}) r WHERE instr(q.payload, r.value) > 0))`,
    STALE,
  );
  return [read, ...jsonChunks(edits, LIST_BYTES).map((part) =>
    rawBatchItem(
      db,
      sql`UPDATE query_tasks SET payload = json_set(query_tasks.payload, '$.evidence', json_extract(j.value, '$.evidence'))
        FROM json_each(${part}) j
        WHERE query_tasks.tenant_id = ${t} AND query_tasks.task_id = json_extract(j.value, '$.id')
          AND EXISTS (SELECT 1 FROM tasks k WHERE k.id = query_tasks.task_id AND k.tenant_id = ${t} AND k.state IN (${inList(OPEN_TASK_STATES)}))`,
    ),
  )];
}

// ---------------------------------------------------------------------------
// The manifests
// ---------------------------------------------------------------------------

export interface ResumeDeps {
  db: Db;
  /** Where a workspace's description manifests go, with the writer for it; null when its storage is not set up. */
  destinationFor: (tenantId: string) => Promise<(ManifestTarget & { writer: ManifestWriter }) | null>;
  now: () => number;
}

/** Descriptions queued at a time. */
export const PAGE_CHANGE_CHUNK = 20;
/** Changes one call looks at. */
const CHANGES_PER_CALL = 20;
/** The least D1 queries a chunk is started with: its reads and batch, and room for the writer to open and write one manifest. */
const QUERIES_PER_CHUNK = 40;
const PAGES_MOVED = "page_change_pages_moved";

interface OpenChange {
  id: string;
  tenant_id: string;
  volume_id: string;
  user_id: string;
}

/**
 * Rebuilds the manifests of the changes still under way, oldest first,
 * within `budget` D1 queries (module header): `done` counts the changes
 * finished, `left` those still under way that it looked at. With
 * `publicationId`, only that publication's change.
 */
export async function resumePageChanges(
  deps: ResumeDeps,
  args: { budget: number; publicationId?: string },
): Promise<{ done: number; left: number }> {
  const counter = countInvocationQueries((deps.db as unknown as { $client: D1Database }).$client);
  const db = drizzle(counter.d1) as Db;
  const remaining = () => args.budget - counter.used();
  const open = await db.all<OpenChange>(sql`SELECT c.id, c.tenant_id, c.volume_id, p.user_id FROM volume_page_changes c
    JOIN pipeline_publications p ON p.id = c.publication_id AND p.tenant_id = c.tenant_id
    WHERE c.state = 'manifests' AND ${args.publicationId === undefined ? sql`1` : sql`c.publication_id = ${args.publicationId}`}
    ORDER BY c.created_at, c.id LIMIT ${CHANGES_PER_CALL}`);
  let done = 0;
  for (const change of open) {
    if (remaining() < QUERIES_PER_CHUNK) break;
    const destination = await deps.destinationFor(change.tenant_id);
    if (destination && (await rebuildManifests(db, change, destination, remaining, deps.now))) done += 1;
  }
  return { done, left: open.length - done };
}

/** Works through one change; true when it is done. */
async function rebuildManifests(
  db: Db,
  change: OpenChange,
  destination: ManifestTarget & { writer: ManifestWriter },
  remaining: () => number,
  now: () => number,
): Promise<boolean> {
  const { tenant_id: t, volume_id: v } = change;
  const base = `${destination.manifestBaseUrl}/`;
  // Two are kept for what follows a write: the read of what is left, and the change marked done.
  const write = (descriptionIds: string[]) =>
    writePendingManifests(db, { tenantId: t, writer: destination.writer, destination, descriptionIds, userId: change.user_id, statementBudget: remaining() - 2 });

  let cursor = "";
  let pages: { revision: number; list: ManifestPage[] } | null = null;
  for (;;) {
    if (remaining() < QUERIES_PER_CHUNK) return false;
    if (!pages) {
      // In one statement: a page placed in between would take the cursor back and move the revision.
      const read = await db.get<{ pages_revision: number; cursor: string | null }>(sql`SELECT w.pages_revision, c.cursor FROM volumes w
        JOIN volume_page_changes c ON c.tenant_id = w.tenant_id AND c.volume_id = w.id
        WHERE w.tenant_id = ${t} AND w.id = ${v} AND c.id = ${change.id} AND c.state = 'manifests'`);
      if (!read) return false;
      cursor = read.cursor ?? "";
      const rows = await db.all<{ position: number; width: number; height: number; image_url: string; label: string | null }>(
        sql`SELECT position, width, height, image_url, label FROM volume_pages WHERE tenant_id = ${t} AND volume_id = ${v} ORDER BY position`,
      );
      pages = {
        revision: Number(read.pages_revision),
        list: rows.map((p) => ({ position: p.position, width: p.width, height: p.height, imageUrl: p.image_url, label: p.label ?? String(p.position) })),
      };
    }
    const next = await db.all<{ id: string; code: string; title: string; url: string | null; start_page: number; start_y: number; end_page: number; end_y: number | null }>(
      sql`SELECT d.id, d.reference_code AS code, d.title, d.iiif_manifest_url AS url, e.start_page, e.start_y, x.end_page, e.end_y
        FROM entries e JOIN ${entryEndsSql(t, v)} x ON x.id = e.id JOIN descriptions d ON d.id = e.promoted_description_id AND d.tenant_id = ${t}
        WHERE e.tenant_id = ${t} AND e.volume_id = ${v} AND d.id > ${cursor} ORDER BY d.id LIMIT ${PAGE_CHANGE_CHUNK}`,
    );
    if (next.length === 0) break;
    const list = pages.list;
    // The ids inside a manifest follow a suffixed address that is the description's own; the writer rebuilds one that is not.
    const suffixed = next.flatMap((d) => {
      const segment = d.url?.startsWith(base) ? ownManifestSegment(d.url.slice(base.length), d.code) : null;
      return segment !== null && segment !== d.code ? [{ descriptionId: d.id, address: d.url!, segment }] : [];
    });
    const own = await ownSuffixed((q) => db.all(q), suffixed);
    const segmentOf = new Map(suffixed.filter((s) => own.has(s.descriptionId)).map((s) => [s.descriptionId, s.segment]));
    const built = next.flatMap((d) => {
      // A description that shows a manifest from elsewhere keeps it.
      if (!d.url?.startsWith(base)) return [];
      const manifest = buildDocumentManifest(
        { referenceCode: segmentOf.get(d.id) ?? d.code, title: d.title, startPage: d.start_page, startY: d.start_y, endPage: d.end_page, endY: d.end_y },
        list,
        `${destination.manifestBaseUrl}/iiif`,
      ) as { items?: unknown[] };
      return manifest.items?.length ? [{ d: d.id, k: d.url.slice(base.length) || manifestObjectPath(d.code), b: JSON.stringify(manifest) }] : [];
    });
    const last = next[next.length - 1].id;
    const statements: BatchItem<"sqlite">[] = [
      // The pages, and so these manifests, are the ones read above, and the cursor is where this call left it.
      composeBatchGuard(
        db,
        sql`EXISTS (SELECT 1 FROM volumes w WHERE w.tenant_id = ${t} AND w.id = ${v} AND w.pages_revision = ${pages.revision})
          AND EXISTS (SELECT 1 FROM volume_page_changes c WHERE c.tenant_id = ${t} AND c.id = ${change.id} AND c.state = 'manifests'
            AND c.cursor IS ${cursor === "" ? null : cursor})`,
        PAGES_MOVED,
      ),
    ];
    for (const part of jsonChunks(built)) {
      statements.push(
        rawBatchItem(
          db,
          sql`INSERT INTO pending_manifests (tenant_id, description_id, task_id, endpoint, bucket, key_prefix, base_url, object_key, body,
              last_error, attempted_at, attempt_seq, revision, created_at)
            SELECT ${t}, json_extract(j.value, '$.d'), NULL, ${destination.endpoint}, ${destination.bucket}, ${destination.keyPrefix},
              ${destination.manifestBaseUrl}, json_extract(j.value, '$.k'), json_extract(j.value, '$.b'), NULL, NULL, 0, lower(hex(randomblob(16))), ${now()}
            FROM json_each(${part}) j WHERE 1
            ON CONFLICT (description_id) DO UPDATE SET endpoint = excluded.endpoint, bucket = excluded.bucket, key_prefix = excluded.key_prefix,
              base_url = excluded.base_url, object_key = excluded.object_key, body = excluded.body, last_error = NULL, attempted_at = NULL,
              revision = excluded.revision`,
        ),
      );
    }
    const ids = built.map((b) => b.d);
    if (ids.length > 0) {
      statements.push(db.update(descriptions).set({ manifestPending: true }).where(and(eq(descriptions.tenantId, t), inArray(descriptions.id, ids))));
    }
    statements.push(rawBatchItem(db, sql`UPDATE volume_page_changes SET cursor = ${last} WHERE tenant_id = ${t} AND id = ${change.id}`));
    try {
      await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    } catch (err) {
      // The volume's pages changed again: the change that did it starts over.
      if (isBatchGuardError(err, PAGES_MOVED)) return false;
      throw err;
    }
    cursor = last;
    if (ids.length > 0) await write(ids);
  }

  // Every description is queued: what an earlier call left unwritten, then done once nothing is left.
  const waiting = () =>
    db.all<{ id: string }>(sql`SELECT m.description_id AS id FROM pending_manifests m
      WHERE m.tenant_id = ${t} AND m.description_id IN (SELECT e.promoted_description_id FROM entries e WHERE e.tenant_id = ${t} AND e.volume_id = ${v})`);
  const rest = await waiting();
  if (rest.length > 0) {
    if (remaining() < QUERIES_PER_CHUNK) return false;
    await write(rest.map((r) => r.id));
    if ((await waiting()).length > 0) return false;
  }
  // A page placed since the manifests were read moves the revision and takes the cursor back.
  const finished = await db.run(sql`UPDATE volume_page_changes SET state = 'done', finished_at = ${now()}
    WHERE tenant_id = ${t} AND id = ${change.id} AND state = 'manifests' AND cursor IS ${cursor === "" ? null : cursor}
      AND EXISTS (SELECT 1 FROM volumes w WHERE w.tenant_id = ${t} AND w.id = ${v} AND w.pages_revision = ${pages.revision})`);
  return Number((finished as unknown as D1Result).meta?.changes ?? 0) === 1;
}

// @version v0.12.0
