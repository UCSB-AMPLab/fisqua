/**
 * Import commit — the write side of the stewardship record
 *
 * This module owns the step bodies the ImportCommitWorkflow drives
 * (imports spec §5; stewardship record spec §§2–3). The Workflow is a
 * THIN entrypoint (the export pattern): it sequences `step.do(...)` calls
 * over the exported functions here, each running in its own Worker
 * invocation with a fresh runtime budget. Keeping the bodies here makes
 * them unit-testable against the test D1 harness without the Workflows
 * runtime (the `pipeline.server.ts` precedent).
 *
 * ## Determinism, idempotency, and the count contract
 *
 * `loadCommitConfig` re-derives the verdicts ONCE, inside the run, from
 * the staged CSV + the profile pinned at commit time — never from the
 * advisory report artefact (spec §5). It snapshots the tenant's existing
 * reference codes at run start; that snapshot (`existingCodes`) is threaded
 * to every later step, so record assembly and create/update classification
 * are stable across batches AND retries even though the live DB changes
 * underneath.
 *
 * The terminal `record_counts` are WRITE-derived (stewardship spec §6):
 * each batch step RETURNS its executed counts — creates actually inserted,
 * updates that produced a non-empty diff, and `unchanged` rows whose
 * assembled values matched the existing row (no write, no journal row) —
 * and the Workflow sums the step returns, which the Workflows runtime
 * persists across retries, into the terminal counts. `skipped`/`rejected`
 * stay verdict-derived: no write is performed for them, so the verdict
 * predicate IS the write predicate. The recompute step's childCount
 * reconciliations are cache maintenance — journalled, but never part of
 * the operator-visible `updated` count. The plan-side counts on
 * `CommitConfig` size the batches and `totalSteps` only.
 *
 * ## Field semantics on update: blank keeps, legacyIds merge-append
 *
 * The assembled record carries only non-blank bound values (blank means
 * keep — `validate.ts`), so an update can never blank out a populated
 * field. `legacyIds` is MERGE-APPEND: imported entries are unioned into
 * the existing row's list, deduplicated by (provider, id); existing
 * entries are NEVER removed — imports never erase archived identifiers.
 * A merge that adds nothing keeps the existing serialisation verbatim so
 * the diff stays empty and no write happens.
 *
 * Every batch is safe to retry (spec §5): `db.batch([...])` is atomic in
 * D1, and each create batch first RE-READS which of its codes already
 * exist and skips them, so a batch that committed then failed before its
 * step return re-runs and inserts nothing (no double insert, no double
 * journal row). Updates re-apply idempotently — an unchanged row yields an
 * empty `computeDiff`, so nothing is written and nothing is journalled.
 *
 * ## The journal is composed in the SAME db.batch as the mutation
 *
 * Every INSERT/UPDATE on `descriptions` is paired with a
 * `composeJournalEntry` BatchItem in the enclosing scope and submitted in
 * one `db.batch` (the ledger discipline, spec §3; the journal-coverage
 * scanner polices the pairing). create rows journal a FULL snapshot
 * (`createSnapshotDiff`); update rows journal the ordinary field diff
 * (`computeDiff`) — the before-images a revert reads. `created_by` is the
 * run author; `updated_at` is bumped on every touched row (the revert
 * conflict test reads it), to the next version past the one read
 * (`nextVersion`: the time of the write, or one past the stored version
 * when that is ahead of the clock), and the paired journal row carries
 * that version as its `created_at`, so a revert finds the row as the run
 * left it. Each update batch and each recompute slice opens with a guard
 * that every row it writes is still at the version read
 * (`descriptionsAsReadGuard`), and each UPDATE is conditioned on it: a
 * write that lands between the read and the batch fails the batch whole,
 * and the step throws, so the Workflow runs it again from a fresh read
 * whose before-images and versions are current. An update that changes
 * a row's level or publication also moves its parent's version
 * (`parentsVersionFollow`, at the end of the batch, once per parent the
 * batch does not write itself), since the parent publishes its
 * children's level. There are NO deletes here — imports upsert,
 * never delete (spec §5).
 *
 * A created code that some description records under
 * `former-reference-code` stops being published as that description's
 * former code once it is live. The import does not move those
 * descriptions' versions: a version move would put a row the run wrote
 * past its journal row, and a revert would then keep it as edited. The
 * incremental publish's fingerprint covers those descriptions instead.
 *
 * ## Structural cache (spec §5)
 *
 * A created row's depth / rootDescriptionId / pathCache / position /
 * childCount are computed at INSERT from its parent (topological order
 * guarantees the parent is written first), using the same formula the
 * single-record create path uses — so they land correct in the create
 * snapshot, no separate write. The dedicated `recomputeStructuralCaches`
 * step then reconciles childCount for every affected parent (an EXISTING
 * container that gained children, chiefly) to the actual DB child count —
 * idempotent, and journalled as an ordinary update so the scanner stays
 * green and a revert restores the prior count. depth/root/path are not
 * recomputed: imports create new subtrees and never re-parent existing
 * rows (updates touch descriptive fields only).
 *
 * pathCache length is capped (spec §5's cap-and-warn lesson; no cap
 * exists elsewhere in the codebase — this is the first). A computed path
 * longer than `MAX_PATH_CACHE_LENGTH` stores the schema-default empty
 * string instead — the codebase's own fallback convention already
 * tolerates an empty pathCache (`parent.pathCache || parent.id`) — and
 * the row is counted in the run's `pathCacheCapped` tally, never failed.
 *
 * ## OCR text becomes a page-1 row, outside the journal
 *
 * `descriptions` has no OCR column: OCR text lives in `ocr_pages`, one
 * row per page. ISAD(G) profiles can still bind `ocrText`, and a bound
 * value is written the way migration 0086 moved the old column into
 * pages: one row at page 1 holding the whole text, with no source key,
 * no ALTO key and no run id. The key is taken out of the record before
 * the description is written, so it never reaches the journal (page text
 * stays outside the stewardship record), and the page statement goes in
 * the same `db.batch` as the description's own statements. The insert
 * and delete triggers on `ocr_pages` keep the external-content full-text
 * index in step, as they do for every other page write.
 *
 * On create the page row is inserted with the new description. On
 * update, a description with no pages gets one, and a description whose
 * only page is a page-1 row of that migrated shape has its text replaced
 * when it differs; equal text writes nothing. Both statements carry
 * their own guard, so a page that appears between the read and the
 * batch is left alone. A description that holds any other page (pages a
 * pipeline run wrote, or a row without a run id in any other shape) is
 * never touched by an import: `loadCommitConfig` refuses a run that would
 * write OCR text to one, before anything is written, and each update
 * batch refuses again before it builds a statement. A blank `ocrText`
 * cell means keep, as for every other field: the assembled record does
 * not carry the key, and an existing page row is left as it is.
 *
 * The page rows a run writes are counted in `ocrPagesWritten`. A row
 * whose only change is its OCR text journals nothing and counts as
 * `unchanged`, since none of its fields is written; its `updated_at` is
 * still moved, in the same batch as the page statement, because the
 * text is part of the description's published record.
 *
 * @version v0.12.0
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { descriptions, importUploads, ocrPages, stewardshipRuns, tenants } from "../../db/schema";
import { nextVersion } from "../record-version.server";
import { descriptionsAsReadGuard, parentsVersionFollow, type DescriptionAsRead } from "../description-versions.server";
import type { DescriptionLevel, Standard } from "../standards/types";
import {
  assertRunMessage,
  composeJournalEntry,
  createSnapshotDiff,
  computeDiff,
} from "../stewardship.server";
import { decodeAndParseCsv } from "./csv";
import { fetchExistingReferenceCodes } from "./dry-run.server";
import { isDescriptionLevel } from "./identifiers";
import type { ProfileBindings } from "./profile-schema";
import type { StagingStore } from "./staging.server";
import { REQUIRED_TARGET } from "./target-fields";
import { extractParentReferenceCodes, extractReferenceCodes, validate } from "./validate";

/**
 * Rows per batch AND the chunk size for every IN()-list read in this
 * module. Every statement stays under D1's 100-bound-parameter cap: a
 * description INSERT binds ~40 columns and the paired journal insert ~9 —
 * one statement each, well under 100 — and every list-bound read (the
 * natural-key requery, the position-baseline reads, the recompute's
 * parent + grouped-count reads) binds `size + 1` (the tenant id), so
 * `size <= 99` is required and 50 leaves ample headroom. Nothing in this
 * module passes an unchunked list to `inArray`.
 */
export const IMPORT_BATCH_SIZE = 50;

/**
 * Longest pathCache the importer will store (module header: cap-and-warn).
 * UUID segments are 36 chars + a separator, so this admits ~55 levels of
 * hierarchy — far beyond any archival tree; hitting it means pathological
 * input, and the row still lands (with an empty pathCache), never fails.
 */
export const MAX_PATH_CACHE_LENGTH = 2048;

/** The bind target whose value is written as a page-1 OCR row (module header). */
const OCR_TARGET = "ocrText";

/** A record's OCR text, or null when it carries none. */
function ocrTextOf(record: Record<string, unknown>): string | null {
  const value = record[OCR_TARGET];
  if (value == null) return null;
  const text = String(value);
  return text.trim() === "" ? null : text;
}

/** The refusal for OCR text aimed at descriptions an import may not touch. */
function ocrPagesRefusal(codes: readonly string[]): ImportCommitConfigError {
  const shown = codes.slice(0, 5).join(", ");
  const more = codes.length > 5 ? ` and ${codes.length - 5} more` : "";
  return new ImportCommitConfigError(
    `OCR text cannot be imported for ${codes.length} description(s) whose OCR pages ` +
      `were not migrated from the old column (${shown}${more}); an import does not ` +
      `replace them. Clear the ocrText cell for those rows and import again.`,
  );
}

/** One OCR page row as the importer reads it; text only for rows without a run id. */
interface ImportPageRow {
  id: string;
  descriptionId: string;
  pageSeq: number;
  runId: string | null;
  sourceKey: string | null;
  altoKey: string | null;
  text: string | null;
}

/** Whether a row has the shape migration 0086 wrote. */
function isMigratedPage(p: ImportPageRow): boolean {
  return p.runId === null && p.pageSeq === 1 && p.sourceKey === null && p.altoKey === null;
}

/**
 * The tenant's OCR page rows for the given descriptions, grouped by
 * description. Text is read only for rows without a run id, so a
 * pipeline volume's pages are never loaded.
 */
async function readImportPages(
  db: DrizzleD1Database<any>,
  tenantId: string,
  descriptionIds: readonly string[],
): Promise<Map<string, ImportPageRow[]>> {
  const out = new Map<string, ImportPageRow[]>();
  for (const slice of chunk(descriptionIds, IMPORT_BATCH_SIZE)) {
    if (slice.length === 0) continue;
    const rows = (await db
      .select({
        id: ocrPages.id,
        descriptionId: ocrPages.descriptionId,
        pageSeq: ocrPages.pageSeq,
        runId: ocrPages.runId,
        sourceKey: ocrPages.sourceKey,
        altoKey: ocrPages.altoKey,
        text: sql<string | null>`CASE WHEN ${ocrPages.runId} IS NULL THEN ${ocrPages.text} END`,
      })
      .from(ocrPages)
      .where(and(eq(ocrPages.tenantId, tenantId), inArray(ocrPages.descriptionId, slice)))
      .all()) as ImportPageRow[];
    for (const row of rows) {
      const list = out.get(row.descriptionId) ?? [];
      list.push(row);
      out.set(row.descriptionId, list);
    }
  }
  return out;
}

/**
 * The page a description's OCR text may be written to: null when it has
 * no pages, the migrated page-1 row when that is its only page, and
 * "refused" for anything else (module header).
 */
function writablePage(pages: readonly ImportPageRow[] | undefined): ImportPageRow | null | "refused" {
  if (!pages || pages.length === 0) return null;
  if (pages.length === 1 && isMigratedPage(pages[0])) return pages[0];
  return "refused";
}

/** The run-author's write payload plus the parent linkage for one code. */
interface AssembledRecord {
  record: Record<string, unknown>;
  parentReferenceCode: string | null;
}

/** The plan + inputs every step needs; JSON-serialisable across step boundaries. */
export interface CommitConfig {
  runId: string;
  uploadId: string;
  tenantId: string;
  /** The run author — stamped into `created_by` and every journal row. */
  userId: string;
  standard: Standard;
  bindings: ProfileBindings;
  /** B2/R2 pointer to the staged source CSV (re-parsed by each step). */
  sourceArtifact: string;
  repositoryId: string;
  updateExisting: boolean;
  /** Snapshot of the tenant's existing reference codes at run start. */
  existingCodes: string[];
  /**
   * Readiness-check acceptances (design §4), read from the upload row at
   * run mint — never from client input. Rows failing required-field
   * enforcement only on these `missing_required_field:<level>:<field>`
   * classes are created honestly sparse instead of rejected, identically
   * in the plan pass and in `assembleRecords`.
   */
  acceptedClasses: string[];
  /** Codes to create, in TOPOLOGICAL order (parents before children). */
  createCodes: string[];
  /** Codes to update (order irrelevant — updates are independent). */
  updateCodes: string[];
  /** Per created code: its sibling position (existing siblings + file order). */
  positionByCode: Record<string, number>;
  /** Per created parent code: how many created children it gets (its childCount). */
  childCountByCode: Record<string, number>;
  /** Distinct non-null parent reference codes of created rows. */
  affectedParentRefCodes: string[];
  counts: RunCounts;
  totalSteps: number;
}

export interface RunCounts {
  created: number;
  updated: number;
  /** Update-verdict rows whose assembled values matched the existing row (no write). */
  unchanged: number;
  skipped: number;
  rejected: number;
  /** Created rows whose computed pathCache exceeded the cap and stored "" instead. */
  pathCacheCapped?: number;
  /** Page-1 OCR rows the run inserted or whose text it replaced (module header). */
  ocrPagesWritten?: number;
}

export interface LoadCommitConfigParams {
  runId: string;
  uploadId: string;
  repositoryId: string;
  updateExisting: boolean;
  /** The Cloudflare Workflow instance id, recorded for dashboard correlation. */
  workflowInstanceId?: string;
}

/** Raised when a run's staged inputs cannot be resolved (a fatal config error). */
export class ImportCommitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportCommitConfigError";
  }
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The union of accepted class keys recorded on the upload's `check_decisions`
 * (design §4). Read at run mint from the upload row itself — never from
 * client input — and tolerant of an absent/corrupt column (no acceptances).
 */
function deriveAcceptedClassesFromDecisions(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const set = new Set<string>();
    for (const entry of value) {
      const keys = (entry as { classKeys?: unknown }).classKeys;
      if (Array.isArray(keys)) for (const k of keys) if (typeof k === "string") set.add(k);
    }
    return [...set];
  } catch {
    return [];
  }
}

/**
 * Load the run, upload, profile, tenant, and staged CSV; re-derive the
 * verdicts against a run-start snapshot of existing codes; compute the
 * batch plan, positions, childCounts, and counts; mark the run `running`.
 * Fatal input problems throw `ImportCommitConfigError` (the Workflow turns
 * that into a run `error`).
 */
export async function loadCommitConfig(
  db: DrizzleD1Database<any>,
  store: StagingStore,
  params: LoadCommitConfigParams,
): Promise<CommitConfig> {
  const run = await db
    .select()
    .from(stewardshipRuns)
    .where(eq(stewardshipRuns.id, params.runId))
    .get();
  if (!run) throw new ImportCommitConfigError(`stewardship run ${params.runId} not found`);
  if (run.kind !== "import") {
    throw new ImportCommitConfigError(`run ${params.runId} is not an import run`);
  }
  const { DISCARDED, notDiscardedSql } = await import("./ruling-runs.server");
  if (run.status === "error" && run.errorMessage === DISCARDED) throw new ImportCommitConfigError(DISCARDED);
  if (!run.sourceArtifact) {
    throw new ImportCommitConfigError(`run ${params.runId} has no source artefact`);
  }
  if (run.profileId == null || run.profileVersion == null) {
    throw new ImportCommitConfigError(`run ${params.runId} did not pin a profile version`);
  }

  const upload = await db
    .select()
    .from(importUploads)
    .where(
      and(eq(importUploads.id, params.uploadId), eq(importUploads.tenantId, run.tenantId)),
    )
    .get();
  if (!upload) throw new ImportCommitConfigError(`upload ${params.uploadId} not found`);

  const tenant = await db
    .select({ descriptiveStandard: tenants.descriptiveStandard })
    .from(tenants)
    .where(eq(tenants.id, run.tenantId))
    .get();
  if (!tenant?.descriptiveStandard) {
    throw new ImportCommitConfigError(
      `tenant ${run.tenantId} has no descriptive standard (cannot import)`,
    );
  }
  const standard = tenant.descriptiveStandard as Standard;

  // The profile bindings are read from the upload's stamped report profile;
  // the route already refused a version-drifted profile, so re-reading the
  // CURRENT profile here and comparing to the pinned version is the
  // Workflow-side backstop. The bindings themselves come from the profile
  // that produced the reviewed report.
  const { getProfileById } = await import("./runs.server");
  const profile = await getProfileById(db, run.tenantId, run.profileId);
  if (!profile) throw new ImportCommitConfigError(`profile ${run.profileId} not found`);
  if (profile.version !== run.profileVersion) {
    throw new ImportCommitConfigError(
      `profile ${run.profileId} drifted (pinned v${run.profileVersion}, now v${profile.version})`,
    );
  }
  const { parseProfileBindings } = await import("./profile-schema");
  const parsedBindings = parseProfileBindings(JSON.parse(profile.bindings));
  if (!parsedBindings.success) {
    throw new ImportCommitConfigError(`profile ${run.profileId} bindings are invalid`);
  }
  const bindings = parsedBindings.data;

  const bytes = await store.getBytes(run.sourceArtifact);
  if (!bytes) {
    throw new ImportCommitConfigError(`staged source object missing: ${run.sourceArtifact}`);
  }
  const parsed = decodeAndParseCsv(bytes);

  // Snapshot existing codes ONCE — the frozen basis for classification and
  // parent resolution across every later step. The read covers the rows'
  // own codes AND their parent codes so an "items into existing container"
  // import resolves DB parents (spec §6), matching the dry-run's read.
  const codes = extractReferenceCodes({ bindings, headers: parsed.headers, rows: parsed.rows });
  const parentCodes = extractParentReferenceCodes({
    bindings,
    headers: parsed.headers,
    rows: parsed.rows,
  });
  const existingSet = await fetchExistingReferenceCodes(db, run.tenantId, [
    ...codes,
    ...parentCodes,
  ]);

  // Acceptances travel from the upload row (design §4) — never client input.
  // The snapshot is frozen onto the config so every batch re-derives verdicts
  // under exactly the acceptances the operator recorded at the Check step.
  const acceptedClasses = deriveAcceptedClassesFromDecisions(upload.checkDecisions);

  const result = validate({
    standard,
    bindings,
    headers: parsed.headers,
    rows: parsed.rows,
    existingReferenceCodes: existingSet,
    updateExisting: params.updateExisting,
    defaults: { repositoryId: params.repositoryId },
    acceptedClasses: new Set(acceptedClasses),
  });

  const verdictByRow = new Map(result.verdicts.map((v) => [v.rowNumber, v]));
  const createCodes: string[] = [];
  const updateCodes: string[] = [];
  const parentRefByCreate = new Map<string, string | null>();
  // Walk the topological order so createCodes stays parents-before-children.
  for (const row of result.ordered) {
    const verdict = verdictByRow.get(row.rowNumber);
    if (!verdict) continue;
    if (verdict.verdict === "create") {
      createCodes.push(row.referenceCode);
      parentRefByCreate.set(row.referenceCode, row.parentReferenceCode);
    } else if (verdict.verdict === "update") {
      updateCodes.push(row.referenceCode);
    }
  }
  // OCR text for an existing description may only land on a migrated
  // page-1 row or on none (module header): refuse the run, before it is
  // marked running or anything is written, when any would land elsewhere.
  const ocrUpdateCodes: string[] = [];
  for (const v of result.verdicts) {
    if (v.verdict !== "update" || v.referenceCode == null) continue;
    if (v.record && ocrTextOf(v.record) !== null) ocrUpdateCodes.push(v.referenceCode);
  }
  if (ocrUpdateCodes.length > 0) {
    const idByCode = new Map<string, string>();
    for (const slice of chunk(ocrUpdateCodes, IMPORT_BATCH_SIZE)) {
      const rows = (await db
        .select({ id: descriptions.id, referenceCode: descriptions.referenceCode })
        .from(descriptions)
        .where(
          and(eq(descriptions.tenantId, run.tenantId), inArray(descriptions.referenceCode, slice)),
        )
        .all()) as { id: string; referenceCode: string }[];
      for (const row of rows) idByCode.set(row.referenceCode, row.id);
    }
    const pages = await readImportPages(db, run.tenantId, [...idByCode.values()]);
    const refusedCodes = ocrUpdateCodes.filter((code) => {
      const id = idByCode.get(code);
      return id !== undefined && writablePage(pages.get(id)) === "refused";
    });
    if (refusedCodes.length > 0) throw ocrPagesRefusal(refusedCodes);
  }

  let skipped = 0;
  let rejected = 0;
  for (const v of result.verdicts) {
    if (v.verdict === "skip") skipped++;
    else if (v.verdict === "reject") rejected++;
  }

  // childCount for a created parent = its created children (a brand-new
  // parent has no pre-existing children, so this is its full childCount).
  const childCountByCode: Record<string, number> = {};
  for (const [, parentRef] of parentRefByCreate) {
    if (parentRef != null && parentRefByCreate.has(parentRef)) {
      childCountByCode[parentRef] = (childCountByCode[parentRef] ?? 0) + 1;
    }
  }

  // position for each created row = the existing sibling count under its
  // parent (a one-time read per existing parent / roots) plus its ordinal
  // among created siblings in topological order. Created parents have no
  // existing children, so their baseline is 0.
  const createdSet = new Set(createCodes);
  const baselineByParentKey = new Map<string, number>();
  const existingParentRefs = new Set<string>();
  let hasRoot = false;
  for (const code of createCodes) {
    const parentRef = parentRefByCreate.get(code) ?? null;
    if (parentRef == null) hasRoot = true;
    else if (!createdSet.has(parentRef)) existingParentRefs.add(parentRef);
  }
  if (hasRoot) {
    const rootCount = await db
      .select({ count: sql<number>`count(*)` })
      .from(descriptions)
      .where(
        and(eq(descriptions.tenantId, run.tenantId), sql`${descriptions.parentId} IS NULL`),
      )
      .get();
    baselineByParentKey.set("\x00root", rootCount?.count ?? 0);
  }
  // Baselines for existing parents are read in bulk: one chunked IN()
  // read resolving reference codes to ids, then one chunked GROUPED count
  // per slice — never two sequential reads per parent, so a large
  // items-into-existing-containers import stays within both the
  // 100-bound-param cap and the per-invocation subrequest budget.
  const parentIdByRef = new Map<string, string>();
  for (const slice of chunk([...existingParentRefs], IMPORT_BATCH_SIZE)) {
    const rows = (await db
      .select({ id: descriptions.id, referenceCode: descriptions.referenceCode })
      .from(descriptions)
      .where(
        and(
          eq(descriptions.tenantId, run.tenantId),
          inArray(descriptions.referenceCode, slice),
        ),
      )
      .all()) as { id: string; referenceCode: string }[];
    for (const row of rows) parentIdByRef.set(row.referenceCode, row.id);
  }
  const baselineByParentId = new Map<string, number>();
  for (const slice of chunk([...parentIdByRef.values()], IMPORT_BATCH_SIZE)) {
    const rows = (await db
      .select({ parentId: descriptions.parentId, count: sql<number>`count(*)` })
      .from(descriptions)
      .where(
        and(eq(descriptions.tenantId, run.tenantId), inArray(descriptions.parentId, slice)),
      )
      .groupBy(descriptions.parentId)
      .all()) as { parentId: string | null; count: number }[];
    for (const row of rows) {
      if (row.parentId !== null) baselineByParentId.set(row.parentId, row.count);
    }
  }
  for (const parentRef of existingParentRefs) {
    const parentId = parentIdByRef.get(parentRef);
    baselineByParentKey.set(
      parentRef,
      parentId !== undefined ? baselineByParentId.get(parentId) ?? 0 : 0,
    );
  }
  const positionByCode: Record<string, number> = {};
  const ordinalByParentKey = new Map<string, number>();
  for (const code of createCodes) {
    const parentRef = parentRefByCreate.get(code) ?? null;
    const key = parentRef == null ? "\x00root" : parentRef;
    const baseline = baselineByParentKey.get(key) ?? 0;
    const ordinal = ordinalByParentKey.get(key) ?? 0;
    positionByCode[code] = baseline + ordinal;
    ordinalByParentKey.set(key, ordinal + 1);
  }

  const affectedParentRefCodes = [
    ...new Set(
      createCodes
        .map((c) => parentRefByCreate.get(c) ?? null)
        .filter((p): p is string => p != null),
    ),
  ];

  // Plan-side counts: they size the batches and totalSteps. The terminal
  // record_counts come from the step returns, not from here (module header).
  const counts: RunCounts = {
    created: createCodes.length,
    updated: updateCodes.length,
    unchanged: 0,
    skipped,
    rejected,
  };

  const totalSteps =
    chunk(createCodes, IMPORT_BATCH_SIZE).length +
    chunk(updateCodes, IMPORT_BATCH_SIZE).length +
    1; // the recompute step

  // Someone may have discarded it, as never started, since it was read.
  const taken = await db
    .update(stewardshipRuns)
    .set({
      status: "running",
      startedAt: Date.now(),
      workflowInstanceId: params.workflowInstanceId ?? null,
      totalSteps,
      lastHeartbeatAt: Date.now(),
    })
    .where(and(eq(stewardshipRuns.id, params.runId), notDiscardedSql(params.runId)))
    .returning({ id: stewardshipRuns.id });
  if (taken.length === 0) throw new ImportCommitConfigError(DISCARDED);

  return {
    runId: params.runId,
    uploadId: params.uploadId,
    tenantId: run.tenantId,
    userId: run.userId,
    standard,
    bindings,
    sourceArtifact: run.sourceArtifact,
    repositoryId: params.repositoryId,
    updateExisting: params.updateExisting,
    existingCodes: [...existingSet],
    acceptedClasses,
    createCodes,
    updateCodes,
    positionByCode,
    childCountByCode,
    affectedParentRefCodes,
    counts,
    totalSteps,
  };
}

/**
 * Re-assemble the write payload for every committable row from the staged
 * CSV — a pure, DB-independent projection (the record values never depend
 * on DB state; only create/update CLASSIFICATION does, and that comes from
 * the plan). Runs against the run-start snapshot so parent resolution and
 * assembly are identical to `loadCommitConfig`, and forces `updateExisting`
 * so existing codes still yield a record for the update batches.
 */
async function assembleRecords(
  store: StagingStore,
  config: CommitConfig,
): Promise<Map<string, AssembledRecord>> {
  const bytes = await store.getBytes(config.sourceArtifact);
  if (!bytes) {
    throw new ImportCommitConfigError(`staged source object missing: ${config.sourceArtifact}`);
  }
  const parsed = decodeAndParseCsv(bytes);
  const result = validate({
    standard: config.standard,
    bindings: config.bindings,
    headers: parsed.headers,
    rows: parsed.rows,
    existingReferenceCodes: new Set(config.existingCodes),
    updateExisting: true,
    defaults: { repositoryId: config.repositoryId },
    acceptedClasses: new Set(config.acceptedClasses),
  });
  const parentByRow = new Map(
    result.ordered.map((r) => [r.rowNumber, r.parentReferenceCode]),
  );
  const byCode = new Map<string, AssembledRecord>();
  for (const v of result.verdicts) {
    if (v.verdict === "reject" || !v.record || v.referenceCode == null) continue;
    byCode.set(v.referenceCode, {
      record: v.record,
      parentReferenceCode: parentByRow.get(v.rowNumber) ?? null,
    });
  }
  return byCode;
}

/**
 * Per-invocation memo for `assembleRecords`, keyed on the config object.
 * The assembly is a pure projection of the immutable staged artifact and
 * the run-start config, so every batch in one Workflow engine invocation
 * can share a single parse — without this, each 50-row batch re-parsed
 * and re-validated the whole file (~15s CPU per batch on a 5,602-row
 * import), which blew the Worker CPU ceiling mid-run on the first
 * production-scale commit. A fresh invocation (after hibernation or a
 * retry) gets a fresh config object from the load-config step replay and
 * simply re-parses; a failed parse is evicted so a transient store error
 * does not poison the rest of the invocation.
 */
const assembledByConfig = new WeakMap<
  CommitConfig,
  Promise<Map<string, AssembledRecord>>
>();

function assembleRecordsCached(
  store: StagingStore,
  config: CommitConfig,
): Promise<Map<string, AssembledRecord>> {
  let pending = assembledByConfig.get(config);
  if (!pending) {
    pending = assembleRecords(store, config);
    assembledByConfig.set(config, pending);
    pending.catch(() => assembledByConfig.delete(config));
  }
  return pending;
}

/** Read which of `codes` already exist for the tenant (retry-safety read). */
async function existingCodeSet(
  db: DrizzleD1Database<any>,
  tenantId: string,
  codes: readonly string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const slice of chunk(codes, IMPORT_BATCH_SIZE)) {
    if (slice.length === 0) continue;
    const rows = (await db
      .select({ referenceCode: descriptions.referenceCode })
      .from(descriptions)
      .where(
        and(eq(descriptions.tenantId, tenantId), inArray(descriptions.referenceCode, slice)),
      )
      .all()) as { referenceCode: string }[];
    for (const r of rows) found.add(r.referenceCode);
  }
  return found;
}

interface ParentStructural {
  id: string;
  depth: number;
  rootDescriptionId: string | null;
  pathCache: string | null;
}

/**
 * Process one CREATE batch: insert each row (server-minted id, structural
 * cache computed from its parent, `created_by` = run author) paired with a
 * full-snapshot journal row in ONE `db.batch`, then requery by natural key
 * to confirm the write (never trusting insert return values, spec §5).
 * Codes already present are skipped so a retry double-inserts nothing.
 * A row carrying OCR text gets its page-1 row in the same batch (module
 * header). Returns the EXECUTED counts — the Workflow sums them into the terminal
 * record_counts (module header).
 */
export async function processCreateBatch(
  db: DrizzleD1Database<any>,
  store: StagingStore,
  config: CommitConfig,
  batchCodes: readonly string[],
): Promise<{ created: number; pathCacheCapped: number; ocrPagesWritten: number }> {
  const records = await assembleRecordsCached(store, config);
  const already = await existingCodeSet(db, config.tenantId, batchCodes);
  const toCreate = batchCodes.filter((c) => !already.has(c));
  if (toCreate.length === 0) return { created: 0, pathCacheCapped: 0, ocrPagesWritten: 0 };

  // Resolve parent structural fields: cross-batch parents live in the DB
  // (created by an earlier batch or pre-existing); intra-batch parents are
  // resolved from `memParents` as they are minted, in topological order.
  const parentRefs = [
    ...new Set(
      toCreate
        .map((c) => records.get(c)?.parentReferenceCode ?? null)
        .filter((p): p is string => p != null),
    ),
  ];
  const memParents = new Map<string, ParentStructural>();
  for (const slice of chunk(parentRefs, IMPORT_BATCH_SIZE)) {
    if (slice.length === 0) continue;
    const rows = (await db
      .select({
        referenceCode: descriptions.referenceCode,
        id: descriptions.id,
        depth: descriptions.depth,
        rootDescriptionId: descriptions.rootDescriptionId,
        pathCache: descriptions.pathCache,
      })
      .from(descriptions)
      .where(
        and(eq(descriptions.tenantId, config.tenantId), inArray(descriptions.referenceCode, slice)),
      )
      .all()) as (ParentStructural & { referenceCode: string })[];
    for (const r of rows) {
      memParents.set(r.referenceCode, {
        id: r.id,
        depth: r.depth,
        rootDescriptionId: r.rootDescriptionId,
        pathCache: r.pathCache,
      });
    }
  }

  const now = Date.now();
  const statements: unknown[] = [];
  let pathCacheCapped = 0;
  let ocrPagesWritten = 0;
  for (const code of toCreate) {
    const assembled = records.get(code);
    if (!assembled) continue;
    const parentRef = assembled.parentReferenceCode;
    const parent = parentRef != null ? memParents.get(parentRef) ?? null : null;

    const id = crypto.randomUUID();
    const depth = parent ? parent.depth + 1 : 0;
    const rootDescriptionId = parent ? parent.rootDescriptionId || parent.id : id;
    // Cap-and-warn (module header): an over-long computed path stores the
    // schema-default "" — the codebase's own `pathCache || id` fallback
    // convention tolerates it — and the row is counted, never failed.
    const rawPath = parent ? `${parent.pathCache || parent.id}/${id}` : id;
    let pathCache = rawPath;
    if (rawPath.length > MAX_PATH_CACHE_LENGTH) {
      pathCache = "";
      pathCacheCapped++;
    }
    const position = config.positionByCode[code] ?? 0;
    const childCount = config.childCountByCode[code] ?? 0;

    const boundFields: Record<string, unknown> = { ...assembled.record };
    delete boundFields.id;
    delete boundFields.repositoryId;
    delete boundFields.descriptionLevel;
    // OCR text is a page row, not a description field (module header).
    const ocrText = ocrTextOf(boundFields);
    delete boundFields[OCR_TARGET];
    const rawLevel = typeof assembled.record.descriptionLevel === "string"
      ? assembled.record.descriptionLevel
      : "";
    const level: DescriptionLevel = isDescriptionLevel(rawLevel) ? rawLevel : "item";

    const values = {
      ...boundFields,
      id,
      tenantId: config.tenantId,
      repositoryId: config.repositoryId,
      parentId: parent ? parent.id : null,
      position,
      rootDescriptionId,
      depth,
      childCount,
      pathCache,
      descriptionLevel: level,
      referenceCode: code,
      isPublished: false,
      createdBy: config.userId,
      updatedBy: config.userId,
      createdAt: now,
      updatedAt: now,
    } as typeof descriptions.$inferInsert;

    statements.push(db.insert(descriptions).values(values));
    statements.push(
      composeJournalEntry(db, {
        recordId: id,
        recordType: "description",
        userId: config.userId,
        kind: "create",
        diff: createSnapshotDiff(values as Record<string, unknown>),
        runId: config.runId,
        now,
      }),
    );

    if (ocrText !== null) {
      statements.push(
        db.insert(ocrPages).values({
          id: crypto.randomUUID(),
          tenantId: config.tenantId,
          descriptionId: id,
          pageSeq: 1,
          text: ocrText,
          sourceKey: null,
          altoKey: null,
          runId: null,
          createdAt: now,
        }),
      );
      ocrPagesWritten++;
    }

    // Register in the in-memory parent map so a child later in THIS batch
    // resolves against the row we are about to insert.
    memParents.set(code, { id, depth, rootDescriptionId, pathCache });
  }

  if (statements.length > 0) {
    await db.batch(statements as [any, ...any[]]);
  }

  // Requery by natural key to confirm the write landed (spec §5); a
  // mismatch throws so the Workflow retries the (idempotent) batch.
  const confirmed = await existingCodeSet(db, config.tenantId, toCreate);
  for (const code of toCreate) {
    if (!confirmed.has(code)) {
      throw new Error(`create requery mismatch: ${code} not found after insert`);
    }
  }
  return { created: toCreate.length, pathCacheCapped, ocrPagesWritten };
}

/** The columns a create/update must never touch on the target row. */
const NON_EDITABLE_TARGETS = new Set(["id", "repositoryId", REQUIRED_TARGET]);

/** One archived source-system identifier inside the legacy_ids JSON list. */
interface LegacyIdEntry {
  provider: string;
  id: string;
  [extra: string]: unknown;
}

/**
 * MERGE-APPEND the imported legacy-id entries into the existing row's
 * list (module header): union deduplicated by (provider, id), existing
 * entries first and NEVER removed. When the merge adds nothing, the
 * existing serialisation is returned verbatim so the field diffs empty
 * and no write happens (re-import idempotency).
 */
export function mergeLegacyIds(existingJson: unknown, incomingJson: string): string {
  const parse = (json: unknown): LegacyIdEntry[] => {
    if (typeof json !== "string" || json === "") return [];
    try {
      const value = JSON.parse(json);
      return Array.isArray(value) ? (value as LegacyIdEntry[]) : [];
    } catch {
      return [];
    }
  };
  const merged = parse(existingJson);
  const seen = new Set(merged.map((e) => `${e.provider}\x00${e.id}`));
  let appended = false;
  for (const entry of parse(incomingJson)) {
    const key = `${entry.provider}\x00${entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
    appended = true;
  }
  if (!appended && typeof existingJson === "string" && existingJson !== "") {
    return existingJson;
  }
  return JSON.stringify(merged);
}

/**
 * Process one UPDATE batch: for each existing row, update only the bound
 * descriptive fields, bump `updated_at`, and journal the ordinary
 * before-image diff in the SAME `db.batch`. An unchanged row yields an
 * empty diff and is left untouched — so the batch is idempotent and a
 * no-op re-import writes and journals nothing. OCR text is written to
 * the description's page-1 row, unjournalled, in the same batch, and the
 * batch refuses before writing anything when a description it would
 * write OCR text to holds other pages (module header). Returns EXECUTED counts:
 * `updated` = rows with a non-empty diff, `unchanged` = update-verdict
 * rows whose values already matched (module header).
 */
export async function processUpdateBatch(
  db: DrizzleD1Database<any>,
  store: StagingStore,
  config: CommitConfig,
  batchCodes: readonly string[],
): Promise<{ updated: number; unchanged: number; ocrPagesWritten: number }> {
  const records = await assembleRecordsCached(store, config);
  const current = (await db
    .select()
    .from(descriptions)
    .where(
      and(
        eq(descriptions.tenantId, config.tenantId),
        inArray(descriptions.referenceCode, [...batchCodes]),
      ),
    )
    .all()) as Record<string, unknown>[];
  const currentByCode = new Map(current.map((r) => [r.referenceCode as string, r]));

  // The pages of every description this batch would write OCR text to,
  // and the refusal before any statement is built (module header).
  const ocrIds: string[] = [];
  for (const code of batchCodes) {
    const assembled = records.get(code);
    const existing = currentByCode.get(code);
    if (assembled && existing && ocrTextOf(assembled.record) !== null) {
      ocrIds.push(existing.id as string);
    }
  }
  const pagesById = await readImportPages(db, config.tenantId, ocrIds);
  const refusedCodes = batchCodes.filter((code) => {
    const existing = currentByCode.get(code);
    return (
      existing !== undefined &&
      ocrIds.includes(existing.id as string) &&
      writablePage(pagesById.get(existing.id as string)) === "refused"
    );
  });
  if (refusedCodes.length > 0) throw ocrPagesRefusal(refusedCodes);

  const now = Date.now();
  const statements: unknown[] = [];
  let updated = 0;
  let unchanged = 0;
  let ocrPagesWritten = 0;
  const asRead: DescriptionAsRead[] = [];
  const parentIds = new Set<string>();
  for (const code of batchCodes) {
    const assembled = records.get(code);
    const existing = currentByCode.get(code);
    if (!assembled || !existing) continue;
    const descriptionId = existing.id as string;

    const boundFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(assembled.record)) {
      if (NON_EDITABLE_TARGETS.has(key) || key === OCR_TARGET) continue;
      boundFields[key] = value;
    }

    // OCR text goes to the description's page-1 row, written whether or
    // not the description's own fields change (module header).
    const ocrText = ocrTextOf(assembled.record);
    let pageWritten = false;
    if (ocrText !== null) {
      const page = writablePage(pagesById.get(descriptionId));
      if (page === null) {
        // Inserted only while the description still has no page at all.
        statements.push(
          db.insert(ocrPages).select(sql`
            SELECT ${crypto.randomUUID()}, ${config.tenantId}, ${descriptionId}, 1, ${ocrText},
                   NULL, NULL, NULL, ${now}
            WHERE NOT EXISTS (
              SELECT 1 FROM ocr_pages WHERE description_id = ${descriptionId}
            )
          `),
        );
        ocrPagesWritten++;
        pageWritten = true;
      } else if (page !== "refused" && page.text !== ocrText) {
        // Replaced only while the row is still the migrated page 1.
        statements.push(
          db
            .update(ocrPages)
            .set({ text: ocrText })
            .where(
              and(
                eq(ocrPages.tenantId, config.tenantId),
                eq(ocrPages.id, page.id),
                eq(ocrPages.descriptionId, descriptionId),
                eq(ocrPages.pageSeq, 1),
                sql`${ocrPages.runId} IS NULL`,
                sql`${ocrPages.sourceKey} IS NULL`,
                sql`${ocrPages.altoKey} IS NULL`,
              ),
            ),
        );
        ocrPagesWritten++;
        pageWritten = true;
      }
    }
    // legacyIds is merge-append, never replace (module header): the
    // journal's before-image is the existing list, the after-image the
    // merged one — an honest old → merged diff.
    if (typeof boundFields.legacyIds === "string") {
      boundFields.legacyIds = mergeLegacyIds(existing.legacyIds, boundFields.legacyIds);
    }
    const before: Record<string, unknown> = {};
    for (const key of Object.keys(boundFields)) before[key] = existing[key];
    const diff = computeDiff(before, boundFields);
    if (!diff && !pageWritten) {
      unchanged++;
      continue; // idempotent no-op
    }

    // A row whose only change is its OCR text moves its version alone:
    // the text is part of its published record, but not of the journal,
    // so nothing else is written or journalled for it (module header).
    // The version is past the one read, whatever the clock, and the
    // journal row carries it (module header).
    // The write holds only while the row is at the version read; the
    // batch's guard fails the whole batch otherwise (below).
    const version = nextVersion(existing.updatedAt as number, now);
    asRead.push({ id: descriptionId, version: existing.updatedAt as number });
    statements.push(
      db
        .update(descriptions)
        .set(diff ? { ...boundFields, updatedBy: config.userId, updatedAt: version } : { updatedAt: version })
        .where(
          and(
            eq(descriptions.tenantId, config.tenantId),
            eq(descriptions.id, descriptionId),
            eq(descriptions.updatedAt, existing.updatedAt as number),
          ),
        ),
    );
    if (!diff) {
      unchanged++;
      continue;
    }
    statements.push(
      composeJournalEntry(db, {
        recordId: descriptionId,
        recordType: "description",
        userId: config.userId,
        kind: "update",
        diff,
        runId: config.runId,
        now: version,
      }),
    );
    // A change of level or publication changes the parent's
    // `children_level`, so the parent's version moves, at the end of the
    // batch (below).
    if (("descriptionLevel" in diff || "isPublished" in diff) && typeof existing.parentId === "string") {
      parentIds.add(existing.parentId);
    }
    updated++;
  }

  // The parents' versions move after every row's own write, once per
  // parent, so no parent's own conditioned write is overtaken by a
  // child's bump. A parent the batch writes itself already has its
  // version moved by that write, and its journal row carries it.
  const followers = parentsVersionFollow(
    db,
    config.tenantId,
    [...parentIds].filter((id) => !asRead.some((r) => r.id === id)),
    now,
  );
  if (followers) statements.push(followers);

  // The batch opens with a guard that every row it writes is still at
  // the version read: a write that landed in between fails the batch
  // whole, and the step throws, so the Workflow runs it again from a
  // fresh read (module header).
  if (asRead.length > 0) statements.unshift(descriptionsAsReadGuard(db, config.tenantId, asRead));
  if (statements.length > 0) {
    await db.batch(statements as [any, ...any[]]);
  }
  return { updated, unchanged, ocrPagesWritten };
}

/**
 * Reconcile childCount for every parent that gained children to the ACTUAL
 * DB child count (idempotent — recompute, never increment). Each changed
 * parent is journalled as an ordinary `update` in the same `db.batch`, so
 * the scanner pairing holds and a revert restores the prior count. Parents
 * whose stored count already matches are left untouched (no diff, no
 * write). Created parents' childCounts were set correctly at INSERT, so
 * this chiefly touches EXISTING containers that received new children.
 */
export async function recomputeStructuralCaches(
  db: DrizzleD1Database<any>,
  config: CommitConfig,
): Promise<{ recomputed: number }> {
  if (config.affectedParentRefCodes.length === 0) return { recomputed: 0 };

  // Both reads are chunked at IMPORT_BATCH_SIZE (≤99 codes + the tenant id
  // per statement) so an import touching hundreds of distinct containers
  // never exceeds D1's 100-bound-parameter cap; child counts come from ONE
  // grouped query per chunk, never a query per parent.
  const parents: { id: string; referenceCode: string; childCount: number; updatedAt: number }[] = [];
  for (const slice of chunk(config.affectedParentRefCodes, IMPORT_BATCH_SIZE)) {
    const rows = (await db
      .select({
        id: descriptions.id,
        referenceCode: descriptions.referenceCode,
        childCount: descriptions.childCount,
        updatedAt: descriptions.updatedAt,
      })
      .from(descriptions)
      .where(
        and(
          eq(descriptions.tenantId, config.tenantId),
          inArray(descriptions.referenceCode, slice),
        ),
      )
      .all()) as { id: string; referenceCode: string; childCount: number; updatedAt: number }[];
    parents.push(...rows);
  }

  const actualByParentId = new Map<string, number>();
  for (const slice of chunk(parents.map((p) => p.id), IMPORT_BATCH_SIZE)) {
    const rows = (await db
      .select({ parentId: descriptions.parentId, count: sql<number>`count(*)` })
      .from(descriptions)
      .where(
        and(
          eq(descriptions.tenantId, config.tenantId),
          inArray(descriptions.parentId, slice),
        ),
      )
      .groupBy(descriptions.parentId)
      .all()) as { parentId: string | null; count: number }[];
    for (const row of rows) {
      if (row.parentId !== null) actualByParentId.set(row.parentId, row.count);
    }
  }

  const now = Date.now();
  const groups: { read: DescriptionAsRead; statements: unknown[] }[] = [];
  let recomputed = 0;
  for (const parent of parents) {
    const actualCount = actualByParentId.get(parent.id) ?? 0;
    if (actualCount === parent.childCount) continue;
    const version = nextVersion(parent.updatedAt, now);
    const statements: unknown[] = [];
    groups.push({ read: { id: parent.id, version: parent.updatedAt }, statements });

    statements.push(
      db
        .update(descriptions)
        // updatedBy = the run author, so the row's attribution agrees with
        // the journal row this batch pairs with it.
        .set({ childCount: actualCount, updatedAt: version, updatedBy: config.userId })
        .where(
          and(
            eq(descriptions.tenantId, config.tenantId),
            eq(descriptions.id, parent.id),
            eq(descriptions.updatedAt, parent.updatedAt),
          ),
        ),
    );
    statements.push(
      composeJournalEntry(db, {
        recordId: parent.id,
        recordType: "description",
        userId: config.userId,
        kind: "update",
        diff: { childCount: { old: parent.childCount, new: actualCount } },
        runId: config.runId,
        now: version,
      }),
    );
    recomputed++;
  }

  // Submit in bounded slices of whole update+journal PAIRS — a pair never
  // splits across batches, so effect + journal still land together. Each
  // slice opens with a guard that its containers are still at the
  // versions read; a write that landed in between fails the slice, and
  // the step throws and runs again from a fresh read.
  for (const slice of chunk(groups, IMPORT_BATCH_SIZE)) {
    if (slice.length === 0) continue;
    await db.batch([
      descriptionsAsReadGuard(db, config.tenantId, slice.map((g) => g.read)),
      ...slice.flatMap((g) => g.statements),
    ] as [any, ...any[]]);
  }
  return { recomputed };
}

/** A run of a ruling that has ended stays as it ended, whatever a restarted Workflow does. */
const stepsGoOn = sql`(${stewardshipRuns.taskId} IS NULL OR ${stewardshipRuns.status} = 'running')`;

/** Heartbeat: mark the start of a run step (exportRuns step-tracking shape). */
export async function recordRunStepStart(
  db: DrizzleD1Database<any>,
  runId: string,
  stepName: string,
): Promise<void> {
  const now = Date.now();
  await db
    .update(stewardshipRuns)
    .set({ currentStep: stepName, currentStepStartedAt: now, currentStepCompletedAt: null, lastHeartbeatAt: now })
    .where(and(eq(stewardshipRuns.id, runId), stepsGoOn));
}

/** Heartbeat: mark the end of a run step and record how many are completed: `done`, the step's number in the run, so that a step run again is counted once. */
export async function recordRunStepEnd(
  db: DrizzleD1Database<any>,
  runId: string,
  stepName: string,
  counts: RunCounts | Readonly<Record<string, number | undefined>>,
  done: number,
): Promise<void> {
  const now = Date.now();
  await db
    .update(stewardshipRuns)
    .set({
      currentStep: stepName,
      currentStepCompletedAt: now,
      lastHeartbeatAt: now,
      stepsCompleted: done,
      recordCounts: JSON.stringify(counts),
    })
    .where(and(eq(stewardshipRuns.id, runId), stepsGoOn));
}

/**
 * Terminal step: write the WRITE-DERIVED counts the Workflow accumulated
 * from the step returns (module header; stewardship spec §6), mark the run
 * `complete`. The upload was flipped to `committed` at mint time
 * (`mintImportRun`).
 */
export async function finalizeRun(
  db: DrizzleD1Database<any>,
  runId: string,
  counts: RunCounts,
): Promise<void> {
  await db
    .update(stewardshipRuns)
    .set({
      status: "complete",
      completedAt: Date.now(),
      recordCounts: JSON.stringify(counts),
      currentStep: "finalize",
      currentStepCompletedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
    })
    .where(eq(stewardshipRuns.id, runId));
}

/** Failure tombstone: mark the run `error` with a human-readable message. A discarded run keeps its own, which is what refuses it later. */
export async function failRun(
  db: DrizzleD1Database<any>,
  runId: string,
  message: string,
): Promise<void> {
  const { notDiscardedSql } = await import("./ruling-runs.server");
  await db
    .update(stewardshipRuns)
    .set({ status: "error", errorMessage: message, completedAt: Date.now() })
    .where(and(eq(stewardshipRuns.id, runId), notDiscardedSql(runId)));
}

export interface MintImportRunInput {
  tenantId: string;
  federationId?: string | null;
  userId: string;
  message: string;
  justification?: string | null;
  profileId: string;
  profileVersion: number;
  sourceArtifact: string;
  reportArtifact: string;
  uploadId: string;
  now?: number;
}

/**
 * Mint the `stewardship_runs` row (`kind='import'`, `pending`) and flip the
 * staged upload to `committed` with the run id — atomically, in ONE
 * `db.batch`, and BOTH statements conditioned on the upload still being
 * `staged`. That condition is the double-submit mutex: two commits racing
 * past the route's status read both reach this batch, but only the first
 * sees `staged` — the loser's conditional insert selects zero rows and its
 * conditional flip matches zero rows, so it mints NOTHING. Returns null in
 * that case (the caller surfaces `alreadyCommitted` and must NOT launch a
 * Workflow); returns the run id when the mint landed. The run insert is an
 * INSERT … SELECT reading FROM the upload row itself — the select yields
 * one row while the upload is `staged` and zero rows otherwise, which is
 * the condition; `stewardship_runs` is not a journaled table, so the
 * scanner is unaffected. The empty-message guard (`assertRunMessage`,
 * spec §2) fires before any write.
 */
export async function mintImportRun(
  db: DrizzleD1Database<any>,
  input: MintImportRunInput,
): Promise<{ runId: string } | null> {
  assertRunMessage(input.message);

  const id = crypto.randomUUID();
  const now = input.now ?? Date.now();

  // The staged-guard predicate both statements share.
  const stagedUpload = and(
    eq(importUploads.id, input.uploadId),
    eq(importUploads.tenantId, input.tenantId),
    eq(importUploads.status, "staged"),
  );

  // The selection mirrors stewardship_runs' full column list (the builder
  // validates key parity with the table definition).
  const insertRun = db.insert(stewardshipRuns).select(
    db
      .select({
        id: sql`${id}`.as("id"),
        tenantId: sql`${input.tenantId}`.as("tenant_id"),
        federationId: sql`${input.federationId ?? null}`.as("federation_id"),
        kind: sql`'import'`.as("kind"),
        message: sql`${input.message}`.as("message"),
        justification: sql`${input.justification ?? null}`.as("justification"),
        userId: sql`${input.userId}`.as("user_id"),
        status: sql`'pending'`.as("status"),
        revertsRunId: sql`null`.as("reverts_run_id"),
        revertedByRunId: sql`null`.as("reverted_by_run_id"),
        profileId: sql`${input.profileId}`.as("profile_id"),
        profileVersion: sql`${input.profileVersion}`.as("profile_version"),
        sourceArtifact: sql`${input.sourceArtifact}`.as("source_artifact"),
        reportArtifact: sql`${input.reportArtifact}`.as("report_artifact"),
        recordCounts: sql`null`.as("record_counts"),
        // Audit copy of the readiness-check acceptances (0066): read
        // from the upload row inside this same INSERT-SELECT, so the
        // snapshot is atomic with the mint and can never come from
        // client input.
        acceptedFindings: sql`${importUploads.checkDecisions}`.as("accepted_findings"),
        workflowInstanceId: sql`null`.as("workflow_instance_id"),
        currentStep: sql`null`.as("current_step"),
        stepsCompleted: sql`0`.as("steps_completed"),
        totalSteps: sql`0`.as("total_steps"),
        currentStepStartedAt: sql`null`.as("current_step_started_at"),
        currentStepCompletedAt: sql`null`.as("current_step_completed_at"),
        lastHeartbeatAt: sql`null`.as("last_heartbeat_at"),
        errorMessage: sql`null`.as("error_message"),
        startedAt: sql`null`.as("started_at"),
        completedAt: sql`null`.as("completed_at"),
        createdAt: sql`${now}`.as("created_at"),
        taskId: sql`null`.as("task_id"),
      })
      .from(importUploads)
      .where(stagedUpload),
  );

  const flip = db
    .update(importUploads)
    .set({ status: "committed", runId: id, reportArtifact: input.reportArtifact, updatedAt: now })
    .where(stagedUpload);

  // Insert precedes flip so the flip's run_id FK resolves; the batch is a
  // transaction, so the two `staged` reads see one consistent snapshot and
  // the envelope + flip land together or not at all (spec §2).
  await db.batch([insertRun, flip] as [any, ...any[]]);

  const minted = await db
    .select({ id: stewardshipRuns.id })
    .from(stewardshipRuns)
    .where(eq(stewardshipRuns.id, id))
    .get();
  return minted ? { runId: id } : null;
}

// @version v0.12.0
