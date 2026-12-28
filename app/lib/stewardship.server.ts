/**
 * Stewardship journal + run-envelope write helpers
 *
 * This module owns the atomic write path into the stewardship record
 * (stewardship record spec §§2–3): the `changelog` journal rows that
 * make bulk operations reversible, and the `stewardship_runs` commit
 * envelope that carries the required operator message.
 *
 * ## Returns batch items, not promises — the ledger discipline
 *
 * `composeJournalEntry` and `composeRunInsert` return un-awaited
 * Drizzle insert builders (`BatchItem<"sqlite">`), mirroring
 * `logAuthorityOperation` in `authority-operations.server.ts`. The
 * caller does its reads first, computes the diff payload, then
 * submits `db.batch([...mutationStatements, journalRow])` so the
 * effect and its journal row commit together or not at all. This is
 * the ledger discipline: a journal row written by a separate awaited
 * insert could survive a write that failed, or be lost after one that
 * landed, which a revert that depends on the journal cannot allow.
 *
 * `composeJournalEntry` writes `acted_as` (migration 0127) only when it
 * is given one: a command line run on a workspace its actor is not a
 * user of passes `platform-admin` or `lead-admin`; every app write
 * passes none and writes NULL.
 *
 * ## Rows read from the stored row, and rows written under a guard
 *
 * Some writes are conditional: a link insert carries its role check, a
 * link update or delete carries the relation as read, a description
 * delete carries the version read. Whether such a write lands is
 * decided by the database inside the batch, so a journal row composed
 * from values read beforehand could disagree with it. Two composers
 * close that gap:
 *
 *   - `composeStoredLinkJournal` writes a `link` or `unlink` row for
 *     each junction row that matches a condition, as an
 *     `INSERT INTO changelog SELECT … FROM <junction> WHERE …`. The diff
 *     is the stored row, keyed by Drizzle property name, which is what
 *     `linkDiff` gives for a `select()` row; `attributes` is the stored
 *     JSON text, so a revert re-inserts the same bytes. Placed before a
 *     DELETE with the DELETE's own condition, it journals exactly the
 *     rows the DELETE removes; placed after an INSERT or UPDATE, keyed
 *     on the link's id, it journals the row as written. With
 *     `onlyIfJournal` it writes only when an earlier row of the same
 *     batch exists, which pairs the `link` half of an edit with its
 *     `unlink` half. `UUID_V4_SQL` gives each row its own id in SQL.
 *   - `composeStoredDescriptionLinkJournal` does the same for links
 *     between related descriptions (`description_links`), whose row
 *     names two descriptions: the caller says which description the row
 *     is against (`recordId`), the one being edited or deleted.
 *   - `composeGuardedJournalEntry` writes the row `composeJournalEntry`
 *     would, as `INSERT … SELECT … WHERE <guard>`, so it lands only when
 *     the guard holds at that point of the batch.
 *   - `composeMatchedRecordJournal` writes one `update` row for each
 *     description, entity, place or repository a condition matches, as
 *     an `INSERT INTO changelog SELECT … FROM <record table> WHERE …`,
 *     each row under its own id (`UUID_V4_SQL`) and all with the same
 *     diff. It is for a set-based UPDATE whose diff is the same for every
 *     record it writes (a function term's entities remapped to another
 *     term): placed immediately before the UPDATE with the UPDATE's own
 *     condition, it journals exactly the records the UPDATE writes.
 *
 * `storedRowOf` gives the whole row an insert of some values stores:
 * each column's given value, else its plain default, else the value of
 * its default function, else NULL. A `create` row built from it is the
 * stored row, so the two cannot differ. A default made in SQL cannot be
 * known before the insert, so a table with one is refused.
 *
 * ## Per-kind diff contract (spec §3 — constraints, not history)
 *
 * The `changelog.diff` column is TEXT holding JSON. Its shape is
 * fixed per `kind`, and callers MUST honour it because the revert
 * executor reads these rows as before-images:
 *
 *   - create: full new-row snapshot as `{ field: { old: null, new } }`.
 *             Revert deletes the row (its before-image is non-existence).
 *             Shape from `createSnapshotDiff`.
 *   - update: the ordinary computed diff `{ field: { old, new } }`,
 *             changed fields only. Revert writes the `old` values back.
 *             Shape from `computeDiff` (re-exported here — do NOT
 *             recompute it).
 *   - delete: full pre-image snapshot as `{ field: { old, new: null } }`.
 *             Revert re-inserts the row. Shape from `deleteSnapshotDiff`.
 *   - link:   the junction row's content (linked id, role, role_note,
 *             sequence, …). Revert deletes the junction row. Shape from
 *             `linkDiff`.
 *   - unlink: the removed junction row's full content. Revert re-inserts
 *             the junction row. Shape from `unlinkDiff`.
 *
 * create/update/delete carry PER-FIELD `{ old, new }` maps; link/unlink
 * carry the junction row content directly (the whole row is the unit,
 * so there is no per-field envelope). Both are JSON-serialised onto the
 * TEXT column verbatim.
 *
 * A row a task causes (migration 0140) carries `task_id`, the task
 * whose work it records. `user_id` on such a row is the doer and
 * `reviewed_by` the person who approved the work, NULL when review was
 * waived; both are NULL for every write that is not a task's. Every
 * composer takes them, and `journalFor` gives them from the task, so a
 * hook spreads one object into any composer. `task_id` sits beside
 * `decision_id`, which rows written before the decisions were tasks
 * carry; it is the id of the task each decision became.
 *
 * ## Helper owns the id and the clock
 *
 * `id` is a fresh `crypto.randomUUID()`; `createdAt` defaults to
 * `Date.now()` (epoch ms) unless the caller injects `now`. For a
 * run-journaled write, the revert conflict test compares the target
 * row's `updated_at` against the journal row's `created_at`, so the
 * caller should pass one shared `now` to the mutation and its journal
 * row.
 *
 * ## Immutability
 *
 * `changelog` rows are append-only at the DB level (migration 0063
 * `RAISE(ABORT)` triggers): no code path may UPDATE or DELETE a
 * journal row. `stewardship_runs` rows are minted once; only the
 * lifecycle/linkage columns are ever mutated (by the Workflow and the
 * revert stamp), and only through dedicated update paths — never here.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { getTableColumns, is, sql, SQL, type AnyColumn } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  changelog,
  descriptionEntities,
  descriptionLinks,
  descriptionPlaces,
  descriptions,
  entities,
  places,
  repositories,
  stewardshipRuns,
  type ChangelogActedAs,
} from "../db/schema";
import type { TaskJournal } from "./tasks/types";

// Re-export the update-diff computer so callers have a single import
// surface for journal composition. The implementation stays in
// changelog.server.ts — this is a re-export, NOT a duplicate (spec §3:
// an import's updates write the same computed diff a hand edit does).
export { computeDiff } from "./changelog.server";

/** The five journal effect kinds (changelog.kind CHECK enum). */
export type JournalKind = "create" | "update" | "delete" | "link" | "unlink";

/**
 * A JSON-serialisable diff payload. The concrete shape depends on
 * `kind` — see the per-kind diff contract in the module header. Typed
 * loosely here because create/update/delete are per-field `{ old, new }`
 * maps while link/unlink are the junction row's content.
 */
export type JournalDiff = Record<string, unknown>;

export interface JournalEntryParams {
  /** The affected record's id (a description, entity, place, junction row, …). */
  recordId: string;
  /** The record type label, as the changelog uses today (e.g. "description"). */
  recordType: string;
  /** The acting user — the hand editor, or the run's author for a run write. */
  userId: string;
  /** The effect discriminator; selects the diff contract (module header). */
  kind: JournalKind;
  /** Already-shaped per-kind diff payload (use the shapers / `computeDiff`). */
  diff: JournalDiff;
  /** Optional free-text note (the per-row commit note, if any). */
  note?: string | null;
  /**
   * The stewardship run that caused this row, or NULL/undefined for an
   * ordinary hand edit (spec §3).
   */
  runId?: string | null;
  /** Clock override (epoch ms). Defaults to `Date.now()`. */
  now?: number;
  /**
   * How a command line actor acted on a workspace they are not a user of
   * (migration 0127); NULL/undefined for a user of the workspace and
   * every app write.
   */
  actedAs?: ChangelogActedAs | null;
  /** The task whose work the row records (migration 0140); NULL/undefined for every other write. */
  taskId?: string | null;
  /** Who approved the task's work; NULL/undefined when review was waived or there is no task. */
  reviewedBy?: string | null;
  /** The query task a change file's row carries out (migration 0151); NULL/undefined for every other write. */
  citedTaskId?: string | null;
}

/**
 * Build the journal insert for one record effect. Returns the
 * un-awaited insert builder to embed in the caller's
 * `db.batch([...])` alongside the mutation it records — see the module
 * header. The caller is responsible for shaping `diff` to the per-kind
 * contract; this helper only serialises and stamps id + clock.
 */
export function composeJournalEntry(
  db: DrizzleD1Database<any>,
  params: JournalEntryParams,
): BatchItem<"sqlite"> {
  return db.insert(changelog).values({
    id: crypto.randomUUID(),
    recordId: params.recordId,
    recordType: params.recordType,
    userId: params.userId,
    note: params.note ?? null,
    diff: JSON.stringify(params.diff),
    runId: params.runId ?? null,
    kind: params.kind,
    createdAt: params.now ?? Date.now(),
    actedAs: params.actedAs ?? null,
    taskId: params.taskId ?? null,
    reviewedBy: params.reviewedBy ?? null,
    citedTaskId: params.citedTaskId ?? null,
  });
}

/**
 * A version-4 UUID made in SQL, one per row an `INSERT … SELECT`
 * writes, in the form `crypto.randomUUID()` gives.
 */
export const UUID_V4_SQL: SQL = sql.raw(
  "lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))",
);

type ChangelogColumn = keyof typeof changelog.$inferSelect;

/**
 * `SELECT <value of each changelog column>`, in the table's column
 * order, which is the order Drizzle's `insert().select()` names them.
 * Throws if a column has no value, so a column added to `changelog`
 * cannot be filled silently by position.
 */
function changelogSelectList(values: Record<ChangelogColumn, SQL>): SQL {
  const keys = Object.keys(getTableColumns(changelog)) as ChangelogColumn[];
  const parts = keys.map((key) => {
    const v = values[key];
    if (!v) throw new Error(`No value for changelog.${key}`);
    return v;
  });
  return sql.join(parts, sql`, `);
}

/** The two description junctions a link journal row can be read from. */
export type LinkJunction = "entity" | "place";

/** Who journals a link, and when. Hand edits carry no run. */
export interface LinkJournal {
  userId: string;
  note?: string | null;
  now: number;
  /** The ruling the link was made under, if any (migration 0131). */
  decisionId?: string | null;
  /** The task whose work the link records, and who approved it (migration 0140). */
  taskId?: string | null;
  reviewedBy?: string | null;
  /** The query task a change file's link carries out (migration 0151), or a run that applies its ruling. */
  citedTaskId?: string | null;
  /** The run the write belongs to; NULL for a write a person makes on a page. */
  runId?: string | null;
  /** How a command line actor acted (migration 0127); NULL for every app write. */
  actedAs?: ChangelogActedAs | null;
}

export interface StoredLinkJournalParams extends LinkJournal {
  junction: LinkJunction;
  /** The junction rows to journal: the write's own condition, or the link's id. */
  where: SQL;
  kind: "link" | "unlink";
  /** The row's id, for a single-link use; otherwise each row gets `UUID_V4_SQL`. */
  id?: string;
  /** Write only if the changelog row of this id exists (an edit's `unlink` half). */
  onlyIfJournal?: string;
  /** How a command line actor acted (migration 0127); NULL for every app write. */
  actedAs?: ChangelogActedAs | null;
}

/**
 * Build the journal insert of one `link` or `unlink` row per junction
 * row matching `p.where`, its diff the stored row (module header).
 * Matches nothing, writes nothing.
 */
export function composeStoredLinkJournal(
  db: DrizzleD1Database<any>,
  p: StoredLinkJournalParams,
): BatchItem<"sqlite"> {
  const table = p.junction === "entity" ? descriptionEntities : descriptionPlaces;
  const columns: Record<string, AnyColumn> = getTableColumns(table);
  const pairs = Object.entries(columns).map(([key, column]) => sql`${key}, ${column}`);
  const diff = sql`json_object(${sql.join(pairs, sql`, `)})`;
  const select = changelogSelectList({
    id: p.id === undefined ? UUID_V4_SQL : sql`${p.id}`,
    recordId: sql`${table.descriptionId}`,
    recordType: sql`'description'`,
    userId: sql`${p.userId}`,
    note: sql`${p.note ?? null}`,
    diff,
    runId: sql`${p.runId ?? null}`,
    kind: sql`${p.kind}`,
    createdAt: sql`${p.now}`,
    actedAs: sql`${p.actedAs ?? null}`,
    decisionId: sql`${p.decisionId ?? null}`,
    taskId: sql`${p.taskId ?? null}`,
    reviewedBy: sql`${p.reviewedBy ?? null}`,
    citedTaskId: sql`${p.citedTaskId ?? null}`,
  });
  const guard =
    p.onlyIfJournal === undefined
      ? p.where
      : sql`(${p.where}) AND EXISTS (SELECT 1 FROM ${changelog} WHERE ${changelog.id} = ${p.onlyIfJournal})`;
  return db.insert(changelog).select(sql`SELECT ${select} FROM ${table} WHERE ${guard}`);
}

export interface StoredDescriptionLinkJournalParams extends LinkJournal {
  /** The pair rows to journal: the write's own condition, or the link's id. */
  where: SQL;
  /** The description every row is against: the one edited or deleted. */
  recordId: string;
  kind: "link" | "unlink";
  /** The row's id, for a single-link use; otherwise each row gets `UUID_V4_SQL`. */
  id?: string;
}

/**
 * Build the journal insert of one `link` or `unlink` row per
 * `description_links` row matching `p.where`, against `p.recordId`,
 * its diff the stored pair row keyed by Drizzle property name (what
 * `linkDiff` gives for a `select()` row). Matches nothing, writes
 * nothing.
 */
export function composeStoredDescriptionLinkJournal(
  db: DrizzleD1Database<any>,
  p: StoredDescriptionLinkJournalParams,
): BatchItem<"sqlite"> {
  const columns: Record<string, AnyColumn> = getTableColumns(descriptionLinks);
  const pairs = Object.entries(columns).map(([key, column]) => sql`${key}, ${column}`);
  const select = changelogSelectList({
    id: p.id === undefined ? UUID_V4_SQL : sql`${p.id}`,
    recordId: sql`${p.recordId}`,
    recordType: sql`'description'`,
    userId: sql`${p.userId}`,
    note: sql`${p.note ?? null}`,
    diff: sql`json_object(${sql.join(pairs, sql`, `)})`,
    runId: sql`${p.runId ?? null}`,
    kind: sql`${p.kind}`,
    createdAt: sql`${p.now}`,
    actedAs: sql`${p.actedAs ?? null}`,
    decisionId: sql`${p.decisionId ?? null}`,
    taskId: sql`${p.taskId ?? null}`,
    reviewedBy: sql`${p.reviewedBy ?? null}`,
    citedTaskId: sql`${p.citedTaskId ?? null}`,
  });
  return db.insert(changelog).select(sql`SELECT ${select} FROM ${descriptionLinks} WHERE ${p.where}`);
}

/**
 * Build the row `composeJournalEntry` would write, as an
 * `INSERT … SELECT … WHERE <guard>`: it lands only when `guard` holds
 * at its point in the batch (module header).
 */
export function composeGuardedJournalEntry(
  db: DrizzleD1Database<any>,
  params: JournalEntryParams & { id?: string },
  guard: SQL,
): BatchItem<"sqlite"> {
  const select = changelogSelectList({
    id: sql`${params.id ?? crypto.randomUUID()}`,
    recordId: sql`${params.recordId}`,
    recordType: sql`${params.recordType}`,
    userId: sql`${params.userId}`,
    note: sql`${params.note ?? null}`,
    diff: sql`${JSON.stringify(params.diff)}`,
    runId: sql`${params.runId ?? null}`,
    kind: sql`${params.kind}`,
    createdAt: sql`${params.now ?? Date.now()}`,
    actedAs: sql`${params.actedAs ?? null}`,
    decisionId: sql`NULL`,
    taskId: sql`${params.taskId ?? null}`,
    reviewedBy: sql`${params.reviewedBy ?? null}`,
    citedTaskId: sql`${params.citedTaskId ?? null}`,
  });
  return db.insert(changelog).select(sql`SELECT ${select} WHERE ${guard}`);
}

/** The record types a set-based journal row can be read from. */
export type JournalRecordType = "description" | "entity" | "place" | "repository";

const RECORD_TABLES = { description: descriptions, entity: entities, place: places, repository: repositories } as const;

export interface MatchedRecordJournalParams {
  recordType: JournalRecordType;
  /** The records to journal: the UPDATE's own condition. */
  where: SQL;
  /** The one diff every matched record gets (per-kind contract: `update`). */
  diff: JournalDiff;
  userId: string;
  note?: string | null;
  now: number;
  /** How a command line actor acted (migration 0127); NULL for every app write. */
  actedAs?: ChangelogActedAs | null;
  /** The task whose work the rows record, and who approved it (migration 0140). */
  taskId?: string | null;
  reviewedBy?: string | null;
  /** The query task a change file's rows carry out (migration 0151). */
  citedTaskId?: string | null;
}

/**
 * Build the journal insert of one `update` row per record of
 * `p.recordType` matching `p.where`, each under its own id, all with
 * `p.diff` (module header). Matches nothing, writes nothing.
 */
export function composeMatchedRecordJournal(
  db: DrizzleD1Database<any>,
  p: MatchedRecordJournalParams,
): BatchItem<"sqlite"> {
  const table = RECORD_TABLES[p.recordType];
  const select = changelogSelectList({
    id: UUID_V4_SQL,
    recordId: sql`${table.id}`,
    recordType: sql`${p.recordType}`,
    userId: sql`${p.userId}`,
    note: sql`${p.note ?? null}`,
    diff: sql`${JSON.stringify(p.diff)}`,
    runId: sql`NULL`,
    kind: sql`'update'`,
    createdAt: sql`${p.now}`,
    actedAs: sql`${p.actedAs ?? null}`,
    decisionId: sql`NULL`,
    taskId: sql`${p.taskId ?? null}`,
    reviewedBy: sql`${p.reviewedBy ?? null}`,
    citedTaskId: sql`${p.citedTaskId ?? null}`,
  });
  return db.insert(changelog).select(sql`SELECT ${select} FROM ${table} WHERE ${p.where}`);
}

/**
 * The whole row an insert of `values` into `table` stores: each column's
 * given value, or its plain default, or its default function's value, or
 * NULL (module header). Throws on a default made in SQL.
 */
export function storedRowOf(table: SQLiteTable, values: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(getTableColumns(table))) {
    if (values[key] !== undefined) row[key] = values[key];
    else if (column.default !== undefined) {
      if (is(column.default, SQL)) throw new Error(`${key} has a default made in SQL`);
      row[key] = column.default;
    } else if (column.defaultFn) row[key] = column.defaultFn();
    else row[key] = null;
  }
  return row;
}

/**
 * The fields a task's hook spreads into any journal composer: the doer
 * as `userId`, the task, its approver (NULL when review was waived) and
 * the clock. A kind names neither `taskId` nor `reviewedBy` by hand.
 */
export function journalFor(task: TaskJournal): Pick<JournalEntryParams, "userId" | "taskId" | "reviewedBy" | "now"> & LinkJournal {
  return { userId: task.userId, taskId: task.taskId, reviewedBy: task.reviewedBy, now: task.now };
}

/**
 * Shape a `create` diff: the full new-row snapshot as
 * `{ field: { old: null, new: value } }` for every field of `row`.
 * The before-image is non-existence, so every `old` is null — a
 * revert of a create deletes the row.
 */
export function createSnapshotDiff(
  row: Record<string, unknown>,
): Record<string, { old: null; new: unknown }> {
  const diff: Record<string, { old: null; new: unknown }> = {};
  for (const key of Object.keys(row)) {
    diff[key] = { old: null, new: row[key] };
  }
  return diff;
}

/**
 * Shape a `delete` diff: the full pre-image snapshot as
 * `{ field: { old: value, new: null } }` for every field of `row`.
 * The after-image is non-existence, so every `new` is null — a revert
 * of a delete re-inserts the row from the captured `old` values.
 */
export function deleteSnapshotDiff(
  row: Record<string, unknown>,
): Record<string, { old: unknown; new: null }> {
  const diff: Record<string, { old: unknown; new: null }> = {};
  for (const key of Object.keys(row)) {
    diff[key] = { old: row[key], new: null };
  }
  return diff;
}

/**
 * Shape a `link` diff: the junction row's content, verbatim. A revert
 * of a link deletes the junction row, so the content is all the
 * before-image needs. The whole row is the unit — no per-field
 * envelope (spec §3).
 */
export function linkDiff(
  junctionRow: Record<string, unknown>,
): Record<string, unknown> {
  return { ...junctionRow };
}

/**
 * Shape an `unlink` diff: the removed junction row's full content. A
 * revert of an unlink re-inserts the junction row from this content.
 * Same shape as `linkDiff` — the effect direction is carried by
 * `kind`, not by the payload.
 */
export function unlinkDiff(
  junctionRow: Record<string, unknown>,
): Record<string, unknown> {
  return { ...junctionRow };
}

/** Thrown when a run is minted without a non-empty message (spec §2). */
export class StewardshipRunValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StewardshipRunValidationError";
  }
}

/**
 * The run-message rule (spec §2): no bulk mutation without a stated
 * reason. Exported so a composer that builds its run insert outside
 * `composeRunInsert` (the import mint's conditional raw insert) enforces
 * the same rule before any write. The DB CHECK
 * (`length(trim(message)) > 0`) is the backstop; this is the fail-fast
 * front stop.
 */
export function assertRunMessage(message: string): void {
  if (message.trim().length === 0) {
    throw new StewardshipRunValidationError(
      "stewardship run message is required and cannot be empty or whitespace",
    );
  }
}

export interface RunInsertParams {
  /** The acting tenant — imports are tenant-scoped (spec §2). */
  tenantId: string;
  /** Federation scope, for federation-scoped operations. Optional. */
  federationId?: string | null;
  /** An import run or a compensating revert run; a bulk run is minted with its task (`queries/apply.server.ts`). */
  kind: "import" | "revert";
  /**
   * REQUIRED commit message — the run-level generalisation of the
   * hand-edit commit note (spec §2). Rejected here if empty or
   * whitespace-only, not only by the DB CHECK, so callers fail early
   * with a clear error rather than at batch time.
   */
  message: string;
  /** Optional longer rationale. */
  justification?: string | null;
  /** The run's author. */
  userId: string;
  /** On kind='revert': the target run this one compensates. */
  revertsRunId?: string | null;
  /** Import runs: which mapping profile + version produced the run. */
  profileId?: string | null;
  profileVersion?: number | null;
  /** B2 pointer to the uploaded source file (import runs). */
  sourceArtifact?: string | null;
  /** B2 pointer to the dry-run/commit report artefact (import runs). */
  reportArtifact?: string | null;
  /** Clock override (epoch ms). Defaults to `Date.now()`. */
  now?: number;
}

/**
 * Build the `stewardship_runs` insert for one run, minted as
 * `pending` (the Workflow flips it to `running` and onward). Returns
 * the generated id alongside the un-awaited insert builder: the
 * caller needs the id to launch the Workflow and to stamp revert
 * linkage, and embeds the statement in its own `db.batch([...])` (a
 * run row is minted on its own path, not inside a domain-mutation
 * batch).
 *
 * Rejects an empty or whitespace-only message with
 * `StewardshipRunValidationError` (spec §2: no bulk mutation without a
 * stated reason). The DB CHECK (`length(trim(message)) > 0`) is the
 * backstop; this is the fail-fast front stop.
 */
export function composeRunInsert(
  db: DrizzleD1Database<any>,
  params: RunInsertParams,
): { id: string; statement: BatchItem<"sqlite"> } {
  assertRunMessage(params.message);

  const id = crypto.randomUUID();
  const now = params.now ?? Date.now();

  const statement = db.insert(stewardshipRuns).values({
    id,
    tenantId: params.tenantId,
    federationId: params.federationId ?? null,
    kind: params.kind,
    message: params.message,
    justification: params.justification ?? null,
    userId: params.userId,
    status: "pending",
    revertsRunId: params.revertsRunId ?? null,
    revertedByRunId: null,
    profileId: params.profileId ?? null,
    profileVersion: params.profileVersion ?? null,
    sourceArtifact: params.sourceArtifact ?? null,
    reportArtifact: params.reportArtifact ?? null,
    createdAt: now,
  });

  return { id, statement };
}

// @version v0.12.0
