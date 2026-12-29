/**
 * Media Pipeline — Checking the Pages of a Processed Volume
 *
 * This module deals with the check a person makes of a captured
 * volume's processed pages before it is published. The rules that need
 * no database are in `./page-check`; the task is in
 * `../tasks/kinds/page-check.server.ts`.
 *
 * Every read here is of the checks of a run (`origin` `run`). The changes
 * marked on a published volume are kept in the same tables with the
 * origin `change` (`./volume-changes.server`): they are no check of a run,
 * file no task, and are not superseded by a later one's.
 *
 *   - `openPageCheck` writes the check of a run that has prepared a
 *     captured volume, once the run's flags are all stored, and files its
 *     task. Running it again changes nothing, except to file a task that
 *     was not filed. A check belongs to its run: opening one supersedes
 *     an unfinished check of an earlier run, withdraws its task and gives
 *     the new task to the person who had it. Answers carried over from
 *     the last finished check are written as answers of the new one, by
 *     the person who gave them. When no page is left to look at, the
 *     check is written finished and accepted, with nobody's
 *     confirmation, and no task is filed. The runner's digests of the
 *     pages are used only when they name each page of the run and no
 *     other; without them every page is looked at, and digests that do
 *     not are deleted from the run, so that the next check compares
 *     nothing with them. A volume made ready
 *     before its run had a check goes back to `prepared` in the same
 *     batch, unless it is being published.
 *   - `sweepPageChecks` opens the checks nothing else opened, and makes
 *     ready the checked volumes that lacked something when their check
 *     ended and lack nothing now: a volume moved back under the settings
 *     it was processed with, or one whose settings got their pass from an
 *     operator's command.
 *   - `answerPage` keeps one answer, or clears it. Answers are drafts:
 *     the run's review items get their verdicts only when the check is
 *     finished. Every write names the revision its writer saw and raises
 *     it, so of two writes from the same revision the second is refused
 *     as `changed`. Any page that was processed can be answered. A flag
 *     on a page that is not in the volume is closed with the answer
 *     `fine`, the only one it takes, so that it does not hold the check
 *     open for good. A volume registered from a file has no scanner to
 *     go back to, so a new capture of its pages is refused as
 *     `registered_from_file`. The answer
 *     of a person who is not a steward is kept only while the check's
 *     task is theirs.
 *   - `finishCheck` ends the check in one batch, guarded by the
 *     revision, by the run still being the volume's last, and by every
 *     flag being stored and answered. It writes the verdicts and the
 *     page settings, counts the open items again, and makes an accepted
 *     volume ready where nothing else is missing
 *     (`becomeReadyStatement`). When a new capture is asked for, the
 *     same batch sends the volume back to capture
 *     (`../capture/capture-requests.server`); that waits, as
 *     `run_open`, until the run has ended for every volume it holds, and
 *     is refused when the notes given are longer together than the unit
 *     can be sent (`notes_too_long`, `opening_notes_too_long`), and
 *     while a capture QC task holds the delivery (`under_review`), since
 *     the request is written as decisions of the capture review; the
 *     batch looks for the task again. An answer that asks for a new
 *     capture of a volume registered from a file holds the finish as
 *     `registered_from_file` until it is changed. Refused, the check
 *     stays open with its answers. A
 *     check made again after such a request was withdrawn never accepts a
 *     run that a kept or removed full image has made out of date: it
 *     ends in `process_again`. The task is submitted in the same batch,
 *     through the kind's `onSubmit`, when the person finishing holds it;
 *     when a steward finishes another person's check, or one nobody
 *     holds, the batch withdraws the task with a note instead.
 *
 * The person the check's task is given to answers and finishes it, or a
 * steward of the federation; a volunteer never does. A steward's finish
 * is written to the audit log.
 *
 * A check finished by a Cataloguer waits for review. `checksToReview`
 * says which of some checks the person may review, which someone who is
 * only a volunteer never may, whatever they lead, and
 * `finishCheckAction` approves its task (`approveTask`), which writes
 * nothing in the volume: the check's results were applied when it was
 * finished.
 *
 * `pageAnswersAction` and `finishCheckAction` are the bodies of the two
 * routes: 200 with the result, 400 for a body of another shape, 403 for
 * `not_yours` and 409 for every other refusal, with its reason.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { eq, sql, type SQL } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { BOT_LABEL, tasks, tenants } from "../../db/schema";
import { z } from "zod";
import { CAPTURE_QC_REASONS, PAGE_ANSWERS, type CaptureQcReason, type PageAnswer, type PageCheckOutcome } from "../validation/enums";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { ensureProgramUser } from "../program-user.server";
import { PROGRAM_USER_ID } from "../program-user";
import { ensureStandingProject, STANDING_CAPTURE } from "../projects.server";
import { volumePagesSql } from "../pages/published-pages.server";
import { recaptureStatements } from "../capture/capture-requests.server";
import { noHoldingReviewSql, readHoldingQcTask, refusedByNotesCap } from "../capture/qc.server";
import { isFederationSteward } from "../federation.server";
import { loadEffectiveStandings } from "../standings";
import { TaskHookRefusal, type TaskKindContract, type TaskPerson } from "../tasks/contract";
import { approveTask, composeProgramWithdrawWhere, fileTask, startTask, submitTask } from "../tasks/envelope.server";
import { loadTaskActor } from "../tasks/actor.server";
import { mayReview } from "../tasks/policy";
import { kindAvailable, TASK_KINDS } from "../tasks/registry.server";
import { PAGE_CHECK_KIND, PAGE_CHECK_SUBJECT, pageCheckKind } from "../tasks/kinds/page-check.server";
import { HELD_TASK_STATES } from "../tasks/types";
import { withFederationCapabilities } from "../tenant";
import { classifyVolunteer } from "../volunteer.server";
import { rawBatchItem } from "./callback.server";
import { outcomeOf, pagesToCheck, type GivenAnswer, type PageDigests } from "./page-check";
import { becomeReadyStatement } from "./settings.server";
import { runHoldsVolumesSql } from "./run-state.server";
import { capturedSql, nothingLeftSql } from "./settings-sql";
import { stewardAuditStatement } from "./steward-audit.server";

type Db = DrizzleD1Database<any>;
type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

export interface PageCheckDeps {
  db: Db;
  /** Epoch milliseconds. */
  now: () => number;
  newId: () => string;
}

/** The note on the task of a check a newer run replaced. */
export const NEWER_RUN_NOTE = "The volume was processed again";
/** The note on the task of a check a steward finished. */
export const STEWARD_FINISHED_NOTE = "A steward finished the check";

/** Checks one sweep opens. */
export const SWEEP_CHECKS = 20;
/** Volumes one sweep makes ready. */
export const SWEEP_READY = 20;
/** The most D1 queries opening one check may make, the filing of its task included. */
export const OPEN_CHECK_MAX_QUERIES = 45;

/** Rows a statement takes as one JSON list. */
const JSON_ROWS = 400;

const CHANGED = "page_check_changed";
const FLAGS_PENDING = "page_check_flags_pending";
const UNANSWERED = "page_check_unanswered";
const UNDER_REVIEW = "page_check_capture_under_review";
const NOT_YOURS = "page_check_not_yours";

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

/** The run's flags of the volume are all stored. */
const flagsInSql = (tenantId: string, volumeId: SQL, runId: SQL) =>
  sql`NOT EXISTS (SELECT 1 FROM pipeline_run_volumes fv WHERE fv.tenant_id = ${tenantId} AND fv.run_id = ${runId}
    AND fv.pipeline_volume_id = ${volumeId} AND fv.flags_truncated = 1 AND fv.flags_ingested_at IS NULL)`;

/** A `pipeline_volumes` row aliased `v` waits for its check, or is ready without one and is not being published. */
const uncheckedStateSql = (tenantId: string | SQL) => sql`(v.state = 'prepared' OR (v.state = 'ready' AND NOT EXISTS (SELECT 1 FROM pipeline_publications b
  WHERE b.tenant_id = ${tenantId} AND b.pipeline_volume_id = v.id AND b.status IN ('claimed','copying'))))`;

/** Whether a check can be opened for `runId` over a `pipeline_volumes` row aliased `v`. */
const checkableSql = (tenantId: string) =>
  sql`${uncheckedStateSql(tenantId)} AND ${capturedSql(tenantId, sql`v.id`)} AND ${flagsInSql(tenantId, sql`v.id`, sql`v.last_run_id`)}
    AND EXISTS (SELECT 1 FROM pipeline_run_volumes pv WHERE pv.tenant_id = ${tenantId} AND pv.run_id = v.last_run_id
      AND pv.pipeline_volume_id = v.id AND pv.status IN ('prepared','review_pending'))`;

function parseDigests(text: string | null): PageDigests | null {
  if (text === null) return null;
  const read = JSON.parse(text) as unknown;
  return Array.isArray(read) ? (read as PageDigests) : null;
}

/** The digests when they name each of `pages` once and no other page, else null. */
function wholeDigests(digests: PageDigests | null, pages: ReadonlySet<string>): PageDigests | null {
  if (digests === null || digests.length !== pages.size) return null;
  const named = new Set(digests.map(([pageKey]) => pageKey));
  return named.size === pages.size && [...named].every((pageKey) => pages.has(pageKey)) ? digests : null;
}

interface ExistingCheck {
  id: string;
  finished_at: number | null;
  superseded_at: number | null;
}

const lastCheckOf = (db: Db, t: string, runId: string, volumeId: string) =>
  db.get<ExistingCheck>(sql`SELECT c.id, c.finished_at, c.superseded_at FROM pipeline_page_checks c
    WHERE c.tenant_id = ${t} AND c.run_id = ${runId} AND c.pipeline_volume_id = ${volumeId} AND c.origin = 'run' ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`);

/** Opens the check of one run's volume (module header); null when there is nothing to check. */
export async function openPageCheck(
  deps: PageCheckDeps,
  input: { tenantId: string; runId: string; volumeId: string },
): Promise<{ checkId: string; finished: boolean } | null> {
  const { db } = deps;
  const { tenantId: t, runId, volumeId } = input;
  const existing = await lastCheckOf(db, t, runId, volumeId);
  if (existing) {
    const open = existing.finished_at === null && existing.superseded_at === null;
    if (open) await fileCheckTask(deps, t, existing.id);
    return { checkId: existing.id, finished: existing.finished_at !== null };
  }
  const row = await db.get<{ digests: string | null }>(sql`SELECT rv.page_digests AS digests
    FROM pipeline_volumes v JOIN pipeline_run_volumes rv ON rv.tenant_id = v.tenant_id AND rv.pipeline_volume_id = v.id AND rv.run_id = v.last_run_id
    WHERE v.tenant_id = ${t} AND v.id = ${volumeId} AND v.last_run_id = ${runId} AND ${checkableSql(t)}`);
  if (!row) return null;

  const flags = await db.all<{ page_key: string }>(sql`SELECT DISTINCT i.page_key FROM pipeline_review_items i
    WHERE i.tenant_id = ${t} AND i.run_id = ${runId} AND i.pipeline_volume_id = ${volumeId} AND i.verdict IS NULL`);
  const previous = await db.get<{ id: string; digests: string | null }>(sql`SELECT c.id, rv.page_digests AS digests
    FROM pipeline_page_checks c
    LEFT JOIN pipeline_run_volumes rv ON rv.tenant_id = c.tenant_id AND rv.run_id = c.run_id AND rv.pipeline_volume_id = c.pipeline_volume_id
    WHERE c.tenant_id = ${t} AND c.pipeline_volume_id = ${volumeId} AND c.origin = 'run' AND c.finished_at IS NOT NULL
    ORDER BY c.finished_at DESC, c.rowid DESC LIMIT 1`);
  const answers = previous
    ? await db.all<{ page_key: string; answer: PageAnswer; note: string | null }>(sql`SELECT a.page_key, a.answer, a.note
        FROM pipeline_page_answers a JOIN pipeline_page_checks c ON c.id = a.check_id WHERE c.tenant_id = ${t} AND c.id = ${previous.id}`)
    : [];
  const listed = new Set((await db.all<{ page_key: string }>(volumePagesSql(t, volumeId))).map((p) => p.page_key));
  const digests = wholeDigests(parseDigests(row.digests), listed);
  const { pages, carried } = pagesToCheck({
    digests,
    flags: flags.map((f) => ({ pageKey: f.page_key })),
    previous: previous
      ? { digests: parseDigests(previous.digests), answers: answers.map((a): GivenAnswer => ({ pageKey: a.page_key, answer: a.answer, note: a.note })) }
      : null,
  });

  const checkId = deps.newId();
  const now = deps.now();
  const done = pages !== null && pages.length === 0;
  const opened = sql`EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = ${t} AND c.id = ${checkId})`;
  const replaced = sql`SELECT c.id FROM pipeline_page_checks c WHERE c.tenant_id = ${t} AND c.pipeline_volume_id = ${volumeId}
    AND c.id <> ${checkId} AND c.origin = 'run' AND c.finished_at IS NULL AND ${opened}`;
  const statements: BatchItem<"sqlite">[] = [
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_page_checks (id, tenant_id, pipeline_volume_id, run_id, pages, revision, outcome, finished_at, created_at)
        SELECT ${checkId}, ${t}, v.id, v.last_run_id, ${pages === null ? null : JSON.stringify(pages)}, 0,
          ${done ? "accepted" : null}, ${done ? now : null}, ${now}
        FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.id = ${volumeId} AND v.last_run_id = ${runId} AND ${checkableSql(t)}
          AND NOT EXISTS (SELECT 1 FROM pipeline_page_checks o WHERE o.tenant_id = ${t} AND o.run_id = ${runId} AND o.pipeline_volume_id = v.id AND o.origin = 'run')`,
    ),
    rawBatchItem(db, sql`UPDATE pipeline_volumes SET state = 'prepared', updated_at = ${now} WHERE tenant_id = ${t} AND id = ${volumeId} AND state = 'ready' AND ${opened}`),
    ...composeProgramWithdrawWhere(db, {
      which: sql`tasks.tenant_id = ${t} AND tasks.kind = ${PAGE_CHECK_KIND} AND tasks.subject_type = ${PAGE_CHECK_SUBJECT} AND tasks.subject_id IN (${replaced})`,
      note: NEWER_RUN_NOTE,
      actorLabel: BOT_LABEL,
      now,
    }),
    rawBatchItem(
      db,
      sql`UPDATE pipeline_page_checks SET superseded_at = ${now} WHERE tenant_id = ${t} AND superseded_at IS NULL AND id IN (${replaced})`,
    ),
  ];
  if (row.digests !== null && digests === null) {
    statements.push(
      rawBatchItem(
        db,
        sql`UPDATE pipeline_run_volumes SET page_digests = NULL WHERE tenant_id = ${t} AND run_id = ${runId} AND pipeline_volume_id = ${volumeId} AND ${opened}`,
      ),
    );
  }
  for (let i = 0; i < carried.length; i += JSON_ROWS) {
    const part = JSON.stringify(carried.slice(i, i + JSON_ROWS).map((a) => a.pageKey));
    statements.push(
      rawBatchItem(
        db,
        sql`INSERT INTO pipeline_page_answers (check_id, page_key, answer, reason, note, answered_by, answered_at)
          SELECT ${checkId}, a.page_key, a.answer, a.reason, a.note, a.answered_by, a.answered_at
          FROM pipeline_page_answers a JOIN pipeline_page_checks c ON c.id = a.check_id
          WHERE c.tenant_id = ${t} AND c.id = ${previous!.id} AND a.page_key IN (SELECT value FROM json_each(${part})) AND ${opened}`,
      ),
    );
  }
  if (done) statements.push(...applyAnswers(db, { tenantId: t, checkId, runId, volumeId, now }), becomeReadyStatement(db, { tenantId: t, volumeId, now }));
  await db.batch(statements as Batch);

  const written = await lastCheckOf(db, t, runId, volumeId);
  if (!written) return null;
  if (written.id === checkId && !done) await fileCheckTask(deps, t, checkId);
  return { checkId: written.id, finished: written.finished_at !== null };
}

/**
 * Files the check's task unless it has had one, given to the person who
 * had the check it replaced. A workspace without the work system has no
 * tasks; a steward answers its checks.
 */
async function fileCheckTask(deps: PageCheckDeps, tenantId: string, checkId: string): Promise<void> {
  const { db } = deps;
  const had = await db.get<{ ok: number }>(sql`SELECT 1 AS ok FROM tasks WHERE tenant_id = ${tenantId} AND kind = ${PAGE_CHECK_KIND}
    AND subject_type = ${PAGE_CHECK_SUBJECT} AND subject_id = ${checkId} LIMIT 1`);
  if (had) return;
  const tenant = (await db.select().from(tenants).where(eq(tenants.id, tenantId)).get()) as Tenant | undefined;
  if (!tenant) return;
  const full = await withFederationCapabilities(db, tenant);
  if (!kindAvailable(full, pageCheckKind)) return;
  const last = await db.get<{ assignee_id: string; assigned_by: string | null }>(sql`SELECT k.assignee_id, k.assigned_by
    FROM pipeline_page_checks c
    JOIN pipeline_page_checks o ON o.tenant_id = c.tenant_id AND o.pipeline_volume_id = c.pipeline_volume_id AND o.origin = 'run' AND o.superseded_at = c.created_at
    JOIN tasks k ON k.tenant_id = o.tenant_id AND k.kind = ${PAGE_CHECK_KIND} AND k.subject_type = ${PAGE_CHECK_SUBJECT} AND k.subject_id = o.id
    WHERE c.tenant_id = ${tenantId} AND c.id = ${checkId} AND k.assignee_id IS NOT NULL
    ORDER BY k.closed_at DESC LIMIT 1`);
  let assignTo: TaskPerson | undefined;
  if (last) {
    const standing = (await loadEffectiveStandings(db, full, [last.assignee_id])).get(last.assignee_id) ?? null;
    if (standing !== null && standing !== "volunteer") assignTo = { userId: last.assignee_id, standing };
  }
  await ensureProgramUser(db);
  const project = await ensureStandingProject(db, full, PROGRAM_USER_ID, { mark: STANDING_CAPTURE });
  await fileTask(
    { db, tenant: full, actor: null, now: deps.now() },
    {
      kind: PAGE_CHECK_KIND,
      projectId: project.id,
      subject: { type: PAGE_CHECK_SUBJECT, id: checkId },
      origin: { kind: "program", label: BOT_LABEL },
      originUserId: assignTo ? (last!.assigned_by ?? PROGRAM_USER_ID) : null,
      assignTo,
    },
  );
}

/** Opens the checks, files the tasks and makes ready the volumes that nothing else did, oldest first (module header). */
export async function sweepPageChecks(
  deps: PageCheckDeps,
  opts: { limit?: number; budget?: () => number } = {},
): Promise<{ opened: number }> {
  const left = opts.budget ?? (() => Number.POSITIVE_INFINITY);
  const opened = left() < 1 + OPEN_CHECK_MAX_QUERIES ? 0 : await openDueChecks(deps, opts.limit ?? SWEEP_CHECKS, left);
  const room = Math.min(SWEEP_READY, left() - 1);
  if (room > 0) await makeDueReady(deps, room);
  return { opened };
}

async function makeDueReady({ db, now }: PageCheckDeps, limit: number): Promise<void> {
  // Across tenants by design; each volume is then written under its own.
  const due = await db.all<{ tenant_id: string; id: string }>(sql`SELECT v.tenant_id, v.id
    FROM pipeline_volumes v JOIN tenants w ON w.id = v.tenant_id
    WHERE v.tenant_id = w.id AND v.state = 'prepared' AND v.open_review_count = 0
      AND ${nothingLeftSql(sql`v.tenant_id`, sql`v.id`, sql`v.last_run_id`)}
    ORDER BY v.updated_at, v.id LIMIT ${limit}`);
  if (due.length === 0) return;
  await db.batch(due.map((v) => becomeReadyStatement(db, { tenantId: v.tenant_id, volumeId: v.id, now: now() })) as Batch);
}

async function openDueChecks(deps: PageCheckDeps, limit: number, left: () => number): Promise<number> {
  const { db } = deps;
  // Across tenants by design; each volume is then opened under its own.
  const due = await db.all<{ tenant_id: string; id: string; run_id: string }>(sql`SELECT v.tenant_id, v.id, v.last_run_id AS run_id
    FROM pipeline_volumes v JOIN tenants w ON w.id = v.tenant_id
    WHERE v.tenant_id = w.id AND ${uncheckedStateSql(sql`v.tenant_id`)}
      AND EXISTS (SELECT 1 FROM capture_deliveries d WHERE d.tenant_id = v.tenant_id AND d.pipeline_volume_id = v.id AND d.state = 'registered')
      AND EXISTS (SELECT 1 FROM pipeline_run_volumes rv WHERE rv.tenant_id = v.tenant_id AND rv.run_id = v.last_run_id AND rv.pipeline_volume_id = v.id
        AND rv.status IN ('prepared','review_pending') AND (rv.flags_truncated = 0 OR rv.flags_ingested_at IS NOT NULL))
      AND (NOT EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = v.tenant_id AND c.run_id = v.last_run_id AND c.pipeline_volume_id = v.id AND c.origin = 'run')
        OR (w.digitization_enabled = 1 AND w.crowdsourcing_enabled = 1 AND EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = v.tenant_id
          AND c.run_id = v.last_run_id AND c.pipeline_volume_id = v.id AND c.origin = 'run' AND c.finished_at IS NULL AND c.superseded_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM tasks k WHERE k.tenant_id = v.tenant_id AND k.kind = ${PAGE_CHECK_KIND} AND k.subject_id = c.id))))
    ORDER BY v.updated_at, v.id LIMIT ${limit}`);
  let opened = 0;
  for (const v of due) {
    if (left() < OPEN_CHECK_MAX_QUERIES) break;
    try {
      if (await openPageCheck(deps, { tenantId: v.tenant_id, runId: v.run_id, volumeId: v.id })) opened += 1;
    } catch (err) {
      console.error(`page check sweep: volume ${v.id}: ${err instanceof Error ? err.name : "error"}`);
    }
  }
  return opened;
}

// ---------------------------------------------------------------------------
// Answering
// ---------------------------------------------------------------------------

export interface PageCheckRow {
  id: string;
  volumeId: string;
  runId: string;
  pages: string[] | null;
  revision: number;
  finished: boolean;
  /** A newer run, or a move of the volume, took the check's place. */
  superseded: boolean;
  /** The check's open task. */
  task: { id: string; state: string; assigneeId: string | null; writeId: string } | null;
}

/** One check of a run's pages, with its open task; null when the tenant has none of the id. */
export async function readPageCheck(db: Db, tenantId: string, checkId: string): Promise<PageCheckRow | null> {
  const r = await db.get<Record<string, any>>(sql`SELECT c.id, c.pipeline_volume_id, c.run_id, c.pages, c.revision, c.finished_at,
      (c.superseded_at IS NOT NULL OR (c.finished_at IS NULL AND (v.state <> 'prepared' OR v.last_run_id IS NOT c.run_id))) AS superseded,
      k.id AS task_id, k.state AS task_state, k.assignee_id, k.write_id
    FROM pipeline_page_checks c
    JOIN pipeline_volumes v ON v.tenant_id = c.tenant_id AND v.id = c.pipeline_volume_id
    LEFT JOIN tasks k ON k.tenant_id = c.tenant_id AND k.kind = ${PAGE_CHECK_KIND} AND k.subject_type = ${PAGE_CHECK_SUBJECT} AND k.subject_id = c.id
      AND k.state NOT IN ('done','withdrawn')
    WHERE c.tenant_id = ${tenantId} AND c.id = ${checkId} AND c.origin = 'run'`);
  if (!r) return null;
  return {
    id: r.id,
    volumeId: r.pipeline_volume_id,
    runId: r.run_id,
    pages: r.pages === null ? null : (JSON.parse(r.pages) as string[]),
    revision: Number(r.revision),
    finished: r.finished_at !== null,
    superseded: Number(r.superseded) === 1,
    task: r.task_id === null ? null : { id: r.task_id, state: r.task_state, assigneeId: r.assignee_id, writeId: r.write_id },
  };
}

/** Whether the user answers and finishes the check, and whether as its assignee. */
export async function checkAccess(db: Db, tenant: Tenant, user: User, check: PageCheckRow): Promise<{ may: boolean; holds: boolean; steward: boolean }> {
  const steward = await isFederationSteward(db, user, tenant);
  const staff = user.standing !== null && user.standing !== undefined && user.standing !== "volunteer";
  const holds = staff && check.task?.assigneeId === user.id && (HELD_TASK_STATES as readonly string[]).includes(check.task.state);
  return { may: steward || holds, holds, steward };
}

/** Those of the finished checks that wait for a review the user may give (`mayReview`). */
export async function checksToReview(db: Db, tenant: Tenant, user: User, checkIds: readonly string[]): Promise<Set<string>> {
  const rows = await db
    .select()
    .from(tasks)
    .where(
      sql`${tasks.tenantId} = ${tenant.id} AND ${tasks.kind} = ${PAGE_CHECK_KIND} AND ${tasks.subjectType} = ${PAGE_CHECK_SUBJECT}
        AND ${tasks.state} = 'in_review' AND ${tasks.subjectId} IN (SELECT value FROM json_each(${JSON.stringify(checkIds)}))`,
    )
    .all();
  // A grant comes with a membership of the federation, which `classifyVolunteer` reads itself.
  if (rows.length === 0 || (await classifyVolunteer(db, tenant, user, { hasGrant: false }))) return new Set();
  const actor = await loadTaskActor(db, tenant, user);
  return new Set(rows.filter((task) => mayReview(actor, task, pageCheckKind)).map((task) => task.subjectId));
}

/** The check is open at `revision`, and its run is still the volume's last. */
const openAtSql = (tenantId: string, checkId: string, revision: number) => sql`EXISTS (SELECT 1 FROM pipeline_page_checks c
  JOIN pipeline_volumes v ON v.tenant_id = c.tenant_id AND v.id = c.pipeline_volume_id
  WHERE c.tenant_id = ${tenantId} AND c.id = ${checkId} AND c.revision = ${revision} AND c.finished_at IS NULL AND c.superseded_at IS NULL
    AND v.state = 'prepared' AND v.last_run_id = c.run_id)`;

/** The check's task is held by the person. */
const heldBySql = (tenantId: string, checkId: string, userId: string) => sql`EXISTS (SELECT 1 FROM tasks k
  WHERE k.tenant_id = ${tenantId} AND k.kind = ${PAGE_CHECK_KIND} AND k.subject_type = ${PAGE_CHECK_SUBJECT} AND k.subject_id = ${checkId}
    AND k.assignee_id = ${userId} AND k.state IN (SELECT value FROM json_each(${JSON.stringify(HELD_TASK_STATES)})))`;

type StateRefusal = "finished" | "superseded" | "changed";
const stateRefusal = (check: PageCheckRow, revision: number): StateRefusal | null =>
  check.finished ? "finished" : check.superseded ? "superseded" : check.revision !== revision ? "changed" : null;

export type AnswerRefusal = "not_yours" | StateRefusal | "note_required" | "reason_required" | "unknown_page" | "registered_from_file";
export type AnswerResult = { ok: true; revision: number } | { ok: false; reason: AnswerRefusal };

/** The volume's current delivery and how it was registered, if it has one. */
const deliveryOf = (db: Db, tenantId: string, volumeId: string) =>
  db.get<{ id: string; route: string }>(sql`SELECT d.id, d.route FROM capture_deliveries d
    WHERE d.tenant_id = ${tenantId} AND d.pipeline_volume_id = ${volumeId} AND d.state = 'registered'`);

/** Keeps the answer of one page, or clears it for null (module header). A check of another workspace is a 404. */
export async function answerPage(
  deps: PageCheckDeps,
  tenant: Tenant,
  user: User,
  input: { checkId: string; pageKey: string; revision: number; answer: PageAnswer | null; reason?: CaptureQcReason | null; note?: string | null },
): Promise<AnswerResult> {
  const { db } = deps;
  const t = tenant.id;
  const check = await readPageCheck(db, t, input.checkId);
  if (!check) throw new Response(null, { status: 404 });
  const access = await checkAccess(db, tenant, user, check);
  if (!access.may) return { ok: false, reason: "not_yours" };
  const refusal = stateRefusal(check, input.revision);
  if (refusal) return { ok: false, reason: refusal };
  const page = await db.get<{ listed: number; flagged: number }>(sql`SELECT
      EXISTS (SELECT 1 FROM (${volumePagesSql(t, check.volumeId)}) l WHERE l.page_key = ${input.pageKey}) AS listed,
      EXISTS (SELECT 1 FROM pipeline_review_items i WHERE i.tenant_id = ${t} AND i.run_id = ${check.runId} AND i.pipeline_volume_id = ${check.volumeId}
        AND i.page_key = ${input.pageKey}) AS flagged`);
  // There is nothing to process or capture again of a page that is not in the volume.
  const closes = Number(page?.flagged) === 1 && (input.answer === null || input.answer === "fine");
  if (Number(page?.listed) !== 1 && !closes) return { ok: false, reason: "unknown_page" };
  if (input.answer === "recapture" && (await deliveryOf(db, t, check.volumeId))?.route === "file") return { ok: false, reason: "registered_from_file" };
  const note = input.note?.trim() ? input.note.trim() : null;
  const reason = input.answer === "recapture" ? (input.reason ?? null) : null;
  if (input.answer === "recapture" && reason === null) return { ok: false, reason: "reason_required" };
  if (note === null && (input.answer === "defect" || reason === "other")) return { ok: false, reason: "note_required" };

  try {
    await db.batch([
      composeBatchGuard(db, openAtSql(t, check.id, input.revision), CHANGED),
      // A steward may answer whoever has the task; another person only while it is theirs.
      ...(access.steward ? [] : [composeBatchGuard(db, heldBySql(t, check.id, user.id), NOT_YOURS)]),
      rawBatchItem(db, sql`UPDATE pipeline_page_checks SET revision = revision + 1 WHERE tenant_id = ${t} AND id = ${check.id}`),
      input.answer === null
        ? rawBatchItem(db, sql`DELETE FROM pipeline_page_answers WHERE check_id = ${check.id} AND page_key = ${input.pageKey}`)
        : rawBatchItem(
            db,
            sql`INSERT INTO pipeline_page_answers (check_id, page_key, answer, reason, note, answered_by, answered_at)
              VALUES (${check.id}, ${input.pageKey}, ${input.answer}, ${reason}, ${note}, ${user.id}, ${deps.now()})
              ON CONFLICT (check_id, page_key) DO UPDATE SET answer = excluded.answer, reason = excluded.reason, note = excluded.note,
                answered_by = excluded.answered_by, answered_at = excluded.answered_at`,
          ),
    ] as Batch);
  } catch (err) {
    if (isBatchGuardError(err, NOT_YOURS)) return { ok: false, reason: "not_yours" };
    if (!isBatchGuardError(err, CHANGED)) throw err;
    const now = await readPageCheck(db, t, check.id);
    return { ok: false, reason: (now && stateRefusal(now, input.revision)) ?? "changed" };
  }
  // The first answer starts the task; the answer stands whether or not it does.
  if (access.holds && check.task!.state !== "in_progress") {
    const c = { db, tenant: await withFederationCapabilities(db, tenant), actor: await loadTaskActor(db, tenant, user), now: deps.now() };
    await startTask(c, { taskId: check.task!.id, expectedWriteId: check.task!.writeId });
  }
  return { ok: true, revision: input.revision + 1 };
}

// ---------------------------------------------------------------------------
// Finishing
// ---------------------------------------------------------------------------

export type FinishRefusal = "not_yours" | StateRefusal | "unanswered" | "not_confirmed" | "flags_pending" | "run_open" | "registered_from_file" | "under_review" | "notes_too_long" | "opening_notes_too_long";
export type FinishResult = { ok: true; outcome: PageCheckOutcome } | { ok: false; reason: FinishRefusal };

/**
 * The run's flags the check gives no answer for: those without a
 * verdict, and those on a page the check asks for by name, whose verdict
 * is of an earlier check of the same run.
 */
const unansweredSql = (tenantId: string, checkId: string) => sql`EXISTS (SELECT 1 FROM pipeline_page_checks c
  JOIN pipeline_review_items i ON i.tenant_id = c.tenant_id AND i.run_id = c.run_id AND i.pipeline_volume_id = c.pipeline_volume_id
  WHERE c.tenant_id = ${tenantId} AND c.id = ${checkId}
    AND NOT EXISTS (SELECT 1 FROM pipeline_page_answers a WHERE a.check_id = c.id AND a.page_key = i.page_key)
    AND (i.verdict IS NULL OR EXISTS (SELECT 1 FROM json_each(COALESCE(c.pages, '[]')) p WHERE p.value = i.page_key)))`;

const finishedSql = (tenantId: string, checkId: string) =>
  sql`EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = ${tenantId} AND c.id = ${checkId} AND c.finished_at IS NOT NULL)`;

/** What the answers change once the check is finished: the verdicts, the open count and the page settings. */
function applyAnswers(db: Db, a: { tenantId: string; checkId: string; runId: string; volumeId: string; now: number }): BatchItem<"sqlite">[] {
  const { tenantId: t, checkId, runId, volumeId } = a;
  const finished = finishedSql(t, checkId);
  return [
    rawBatchItem(
      db,
      sql`UPDATE pipeline_review_items SET (verdict, verdict_note, verdict_by, verdict_at) = (
          SELECT CASE a.answer WHEN 'fine' THEN 'accept' WHEN 'defect' THEN 'accept_with_record' ELSE 'amend' END, a.note, a.answered_by, a.answered_at
          FROM pipeline_page_answers a WHERE a.check_id = ${checkId} AND a.page_key = pipeline_review_items.page_key)
        WHERE tenant_id = ${t} AND run_id = ${runId} AND pipeline_volume_id = ${volumeId} AND ${finished}
          AND page_key IN (SELECT a.page_key FROM pipeline_page_answers a WHERE a.check_id = ${checkId})`,
    ),
    rawBatchItem(
      db,
      sql`UPDATE pipeline_volumes SET updated_at = ${a.now}, open_review_count = (SELECT COUNT(*) FROM pipeline_review_items i
          WHERE i.tenant_id = ${t} AND i.pipeline_volume_id = ${volumeId} AND i.run_id = ${runId} AND i.verdict IS NULL)
        WHERE tenant_id = ${t} AND id = ${volumeId} AND last_run_id = ${runId} AND ${finished}`,
    ),
    ...pageSettingStatements(db, a),
  ];
}

/** The page settings a finished check's answers give: a full image kept, or cropped again. */
export function pageSettingStatements(db: Db, a: { tenantId: string; checkId: string; volumeId: string; now: number }): BatchItem<"sqlite">[] {
  const { tenantId: t, checkId, volumeId } = a;
  const finished = finishedSql(t, checkId);
  return [
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_page_settings (tenant_id, pipeline_volume_id, page_key, image_sha256, setting, check_id, set_by, set_at)
        SELECT p.tenant_id, p.pipeline_volume_id, p.page_key, p.sha256, 'full_image', ${checkId}, a.answered_by, ${a.now}
        FROM pipeline_page_answers a JOIN pipeline_volume_pages p ON p.page_key = a.page_key
        WHERE a.check_id = ${checkId} AND a.answer = 'full_image' AND p.tenant_id = ${t} AND p.pipeline_volume_id = ${volumeId} AND p.sha256 IS NOT NULL AND ${finished}
        ON CONFLICT (pipeline_volume_id, page_key) DO UPDATE SET image_sha256 = excluded.image_sha256, setting = excluded.setting,
          check_id = excluded.check_id, set_by = excluded.set_by, set_at = excluded.set_at`,
    ),
    rawBatchItem(
      db,
      sql`DELETE FROM pipeline_page_settings WHERE tenant_id = ${t} AND pipeline_volume_id = ${volumeId} AND ${finished}
        AND page_key IN (SELECT a.page_key FROM pipeline_page_answers a WHERE a.check_id = ${checkId} AND a.answer = 'crop_again')`,
    ),
  ];
}

/** Ends the check (module header). A check of another workspace is a 404. */
export async function finishCheck(
  deps: PageCheckDeps,
  tenant: Tenant,
  user: User,
  input: { checkId: string; revision: number; confirmed: boolean },
): Promise<FinishResult> {
  const { db } = deps;
  const t = tenant.id;
  const check = await readPageCheck(db, t, input.checkId);
  if (!check) throw new Response(null, { status: 404 });
  const access = await checkAccess(db, tenant, user, check);
  if (!access.may) return { ok: false, reason: "not_yours" };
  const refusal = stateRefusal(check, input.revision);
  if (refusal) return { ok: false, reason: refusal };
  if (input.confirmed !== true) return { ok: false, reason: "not_confirmed" };
  const flagsIn = flagsInSql(t, sql`${check.volumeId}`, sql`${check.runId}`);
  const unanswered = unansweredSql(t, check.id);
  const ready = await db.get<{ flags_in: number; unanswered: number }>(sql`SELECT ${flagsIn} AS flags_in, ${unanswered} AS unanswered`);
  if (Number(ready?.flags_in) !== 1) return { ok: false, reason: "flags_pending" };
  if (Number(ready?.unanswered) === 1) return { ok: false, reason: "unanswered" };

  // The revision guards what is read here: any answer given since makes the batch refuse.
  const answers = await db.all<{ answer: PageAnswer }>(sql`SELECT DISTINCT a.answer FROM pipeline_page_answers a
    JOIN pipeline_page_checks c ON c.id = a.check_id WHERE c.tenant_id = ${t} AND c.id = ${check.id}`);
  const now = deps.now();
  let outcome = outcomeOf(answers.map((a) => a.answer));
  if (outcome === "accepted") {
    const earlier = await db.get<{ n: number }>(sql`SELECT EXISTS (SELECT 1 FROM pipeline_page_checks c JOIN pipeline_page_answers a ON a.check_id = c.id
      WHERE c.tenant_id = ${t} AND c.run_id = ${check.runId} AND c.pipeline_volume_id = ${check.volumeId} AND c.id <> ${check.id}
        AND c.finished_at IS NOT NULL AND a.answer IN ('full_image','crop_again')) AS n`);
    if (Number(earlier?.n) === 1) outcome = "process_again";
  }
  let sentBack: BatchItem<"sqlite">[] = [];
  if (outcome === "recapture") {
    const delivery = await deliveryOf(db, t, check.volumeId);
    if (!delivery) return { ok: false, reason: "changed" };
    if (delivery.route === "file") return { ok: false, reason: "registered_from_file" };
    if (await readHoldingQcTask(db, t, delivery.id)) return { ok: false, reason: "under_review" };
    const held = await db.get<{ n: number }>(sql`SELECT EXISTS (SELECT 1 FROM pipeline_volumes v JOIN pipeline_runs r ON r.id = v.held_by_run_id AND r.tenant_id = v.tenant_id
      WHERE v.tenant_id = ${t} AND v.id = ${check.volumeId} AND (${runHoldsVolumesSql(now)})) AS n`);
    if (Number(held?.n) === 1) return { ok: false, reason: "run_open" };
    const asked = await db.all<{ page_key: string; reason: CaptureQcReason; note: string | null }>(sql`SELECT a.page_key, a.reason, a.note
      FROM pipeline_page_answers a JOIN pipeline_page_checks c ON c.id = a.check_id
      WHERE c.tenant_id = ${t} AND c.id = ${check.id} AND a.answer = 'recapture' ORDER BY a.page_key`);
    const back = await recaptureStatements(deps, tenant, user, {
      checkId: check.id, volumeId: check.volumeId, now, guard: CHANGED,
      pages: asked.map((a) => ({ pageKey: a.page_key, reason: a.reason, note: a.note })),
    });
    if (typeof back === "string") return { ok: false, reason: back };
    sentBack = [composeBatchGuard(db, noHoldingReviewSql(t, delivery.id), UNDER_REVIEW), ...back];
  }
  const statements: BatchItem<"sqlite">[] = [
    composeBatchGuard(db, openAtSql(t, check.id, input.revision), CHANGED),
    composeBatchGuard(db, flagsIn, FLAGS_PENDING),
    composeBatchGuard(db, sql`NOT ${unanswered}`, UNANSWERED),
    rawBatchItem(
      db,
      sql`UPDATE pipeline_page_checks SET outcome = ${outcome}, confirmed_by = ${user.id}, confirmed_at = ${now}, finished_at = ${now}, revision = revision + 1
        WHERE tenant_id = ${t} AND id = ${check.id}`,
    ),
    ...applyAnswers(db, { tenantId: t, checkId: check.id, runId: check.runId, volumeId: check.volumeId, now }),
    ...sentBack,
  ];
  if (outcome === "accepted") statements.push(becomeReadyStatement(db, { tenantId: t, volumeId: check.volumeId, now }));
  if (access.steward) {
    statements.push(
      stewardAuditStatement(db, {
        id: deps.newId(), tenantId: t, user, kind: "pipeline_volume", objectId: check.volumeId, step: "page_check_finished", now,
        details: { checkId: check.id, runId: check.runId, outcome },
      }),
    );
  }

  /** Why the batch refused, read again. */
  const refused = async (err: unknown): Promise<FinishResult | null> => {
    if (isBatchGuardError(err, FLAGS_PENDING)) return { ok: false, reason: "flags_pending" };
    if (isBatchGuardError(err, UNANSWERED)) return { ok: false, reason: "unanswered" };
    if (isBatchGuardError(err, UNDER_REVIEW)) return { ok: false, reason: "under_review" };
    if (refusedByNotesCap(err)) return { ok: false, reason: "notes_too_long" };
    if (!isBatchGuardError(err, CHANGED)) return null;
    const after = await readPageCheck(db, t, check.id);
    return { ok: false, reason: (after && stateRefusal(after, input.revision)) ?? "changed" };
  };

  if (access.holds) {
    let why: FinishResult | null = null;
    // The envelope looks the contract up again; this copy carries what the person saw and confirmed.
    const bound: TaskKindContract<null> = {
      ...pageCheckKind,
      isDone: async () => true,
      onSubmit: async (_db, ctx) => {
        ctx.whenRefused(async (err) => {
          why = await refused(err);
          return why ? new TaskHookRefusal("record_changed") : null;
        });
        return statements;
      },
    };
    const kinds = new Map(TASK_KINDS).set(PAGE_CHECK_KIND, bound);
    const out = await submitTask(
      { db, tenant: await withFederationCapabilities(db, tenant), actor: await loadTaskActor(db, tenant, user), now, kinds },
      { taskId: check.task!.id, expectedWriteId: check.task!.writeId },
    );
    if (out.ok) return { ok: true, outcome };
    if (why) return why;
    const after = await readPageCheck(db, t, check.id);
    const state = after ? stateRefusal(after, input.revision) : null;
    return { ok: false, reason: state ?? (out.reason === "changed" ? "changed" : "not_yours") };
  }

  statements.push(
    ...composeProgramWithdrawWhere(db, {
      which: sql`tasks.tenant_id = ${t} AND tasks.kind = ${PAGE_CHECK_KIND} AND tasks.subject_type = ${PAGE_CHECK_SUBJECT} AND tasks.subject_id = ${check.id}`,
      note: STEWARD_FINISHED_NOTE,
      actorLabel: BOT_LABEL,
      now,
    }),
  );
  try {
    await db.batch(statements as Batch);
  } catch (err) {
    const why = await refused(err);
    if (!why) throw err;
    return why;
  }
  return { ok: true, outcome };
}

// ---------------------------------------------------------------------------
// The routes' actions
// ---------------------------------------------------------------------------

const answerBody = z
  .object({
    checkId: z.string().min(1).max(64),
    // As long as the page key of a stored flag is, which has no limit.
    pageKey: z.string().min(1),
    revision: z.number().int().min(0),
    answer: z.enum(PAGE_ANSWERS).nullable(),
    reason: z.enum(CAPTURE_QC_REASONS).nullish(),
    note: z.string().max(2000).nullish(),
  })
  .strict();

const finishBody = z
  .object({ checkId: z.string().min(1).max(64), revision: z.number().int().min(0), confirmed: z.boolean() })
  .strict();

/** The approval of a finished check, at the write id its page showed. */
const approveBody = z.object({ checkId: z.string().min(1).max(64), approve: z.string().min(1).max(64) }).strict();

const JSON_HEADERS = { "Cache-Control": "no-store" };
const answered = (result: AnswerResult | FinishResult) =>
  Response.json(result, { status: result.ok ? 200 : result.reason === "not_yours" ? 403 : 409, headers: JSON_HEADERS });

/** The body, when it has the right shape and its check is of the volume in the path; else the answer. */
async function readBody<T extends { checkId: string }>(deps: PageCheckDeps, request: Request, tenant: Tenant, volumeId: string, schema: z.ZodType<T>): Promise<T | Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let read: unknown;
  try {
    read = await request.json();
  } catch {
    read = null;
  }
  const parsed = schema.safeParse(read);
  if (!parsed.success) return Response.json({ ok: false, reason: "invalid_request" }, { status: 400, headers: JSON_HEADERS });
  const check = await deps.db.get<{ ok: number }>(sql`SELECT 1 AS ok FROM pipeline_page_checks
    WHERE tenant_id = ${tenant.id} AND id = ${parsed.data.checkId} AND pipeline_volume_id = ${volumeId} AND origin = 'run'`);
  return check ? parsed.data : new Response(null, { status: 404 });
}

/** `POST /admin/capture/volumes/:volumeId/page-answers`. */
export async function pageAnswersAction(deps: PageCheckDeps, request: Request, volumeId: string, tenant: Tenant, user: User): Promise<Response> {
  const body = await readBody(deps, request, tenant, volumeId, answerBody);
  return body instanceof Response ? body : answered(await answerPage(deps, tenant, user, body));
}

/** `POST /admin/capture/volumes/:volumeId/page-check`. */
export async function finishCheckAction(deps: PageCheckDeps, request: Request, volumeId: string, tenant: Tenant, user: User): Promise<Response> {
  const body = await readBody(deps, request, tenant, volumeId, z.union([finishBody, approveBody]));
  if (body instanceof Response) return body;
  return "approve" in body ? approveCheck(deps, tenant, user, body) : answered(await finishCheck(deps, tenant, user, body));
}

/** Approves the finished check's task. The volume moved on when the check was finished, so nothing in it changes. */
async function approveCheck(deps: PageCheckDeps, tenant: Tenant, user: User, body: z.infer<typeof approveBody>): Promise<Response> {
  const { db } = deps;
  const task = (await readPageCheck(db, tenant.id, body.checkId))?.task;
  if (!task) return Response.json({ ok: false, reason: "changed" }, { status: 409, headers: JSON_HEADERS });
  if (await classifyVolunteer(db, tenant, user, { hasGrant: false })) return Response.json({ ok: false, reason: "not_allowed" }, { status: 403, headers: JSON_HEADERS });
  const out = await approveTask(
    { db, tenant: await withFederationCapabilities(db, tenant), actor: await loadTaskActor(db, tenant, user), now: deps.now() },
    { taskId: task.id, expectedWriteId: body.approve },
  );
  if (out.ok) return Response.json({ ok: true }, { headers: JSON_HEADERS });
  return Response.json({ ok: false, reason: out.reason }, { status: ["not_allowed", "self_review"].includes(out.reason) ? 403 : 409, headers: JSON_HEADERS });
}

// @version v0.12.0
