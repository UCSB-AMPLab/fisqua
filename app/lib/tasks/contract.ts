/**
 * Task envelope — the contract a kind of task meets
 *
 * This module deals with what a kind of task tells the envelope. The
 * envelope (`./envelope.server.ts`) holds the facts every kind shares
 * and the module holds the rest, on two conditions:
 *
 *   1. Each layer owns different facts. The task owns who does the work,
 *      who reviews it, whether review applies, the review outcome and the
 *      credit. The subject owns the work's own state (segmented,
 *      described, ruled, QC passed) in its own table. Neither copies the
 *      other, so the contract has no field for a subject state and the
 *      envelope never writes one.
 *   2. Each kind of task is a contract in its module. A new kind adds a
 *      contract to the registry (`./registry.server.ts`); the envelope
 *      and the `tasks` table do not change.
 *
 * A contract reads its subject (`readSubject`): whether it is the
 * workspace's own or federation-level (`scope`), the volume
 * the work is on, the records the task covers with the access it gives
 * on each, and a plain label for the card. It says what done means for
 * a kind whose work lives in the subject (`isDone`, review after), or
 * the shape of the proposed result for a kind whose result waits for
 * approval (`result`, review first). `startableSql` says, as SQL,
 * whether the subject exists in a state the kind's work starts from;
 * filing refuses a subject that is not, checking again inside its
 * batch. A hook that moves the subject follows each
 * update with `composeSubjectMoved`, so a move whose subject transition
 * matched no row is refused whole (`subject_state`). Its `labelKey` is the i18n key
 * (`namespace:key`) of the kind's name, which the notification digest
 * shows beside the subject's label.
 *
 * Its hooks compose the subject's existing transitions and their journal
 * rows, and return them as batch items. The envelope puts them in the
 * same `db.batch([...])` as the task's own move and event, so the task
 * and its subject move together or not at all. `HookContext.journal`
 * carries the task id, the doer and the approver (NULL when review was
 * waived); a hook spreads `journalFor(ctx.journal)` into every journal
 * composer, so every row the task causes names the task, the doer as
 * `user_id` and the approver as `reviewed_by`. `HookContext.note` is the
 * note the move carries, so a send-back's hook can record it beside the
 * subject's transition.
 *
 * A kind whose facts live beside the task rather than in the subject
 * alone (a query names its targets in its own payload) reads them from
 * the `context` it is given: the task, on every move of an existing
 * task, or the payload being filed, at filing. Such a kind may also
 * check a result against the task's facts (`checkResult`), which a
 * plain schema cannot, and may require a note on a release
 * (`releaseNote`). Its `mayFile` may read the database. A kind whose
 * work only some people can open says who they are (`mayDo`). A
 * kind whose tasks share a group key says which tasks are in a group
 * (`groupWhere`), so one ruling can be submitted, and approved, for the
 * whole group in one batch.
 *
 * `readSubjects` reads many subjects' facts at once, for filing many
 * tasks in one go (`fileTasks`). `labelSubjects` reads the labels of many subjects at once, by
 * subject id, so a board or a list shows hundreds of cards in one read
 * per kind rather than one `readSubject` per card.
 *
 * A kind whose result changes records only some approvers may change
 * (a merge, a split) says who may have a result applied on their own say
 * (`mayApply`): the envelope waives review only when it says yes, and
 * refuses approval to whoever it says no to. Such a kind may also say
 * who reviews its work beyond the envelope's reviewers
 * (`mayReviewKind`), so the people who may apply it can review it
 * without being named. A kind whose answers do not all concern the same
 * records says, of an answer, whether it is the workspace's own matter or
 * the federation's (`resultScopes`), which is then the scope its review
 * and `mayApply` go by. `startableSql` is given the payload being filed,
 * for a kind whose subject's state depends on it.
 *
 * A hook that cannot compose its statements on the rows it read throws
 * `TaskHookRefusal`, which the envelope answers as the move's refusal;
 * a hook whose statements carry guards of the module's own registers,
 * through `HookContext.whenRefused`, what to ask when the batch fails, so
 * the envelope answers that failure as a refusal too. `HookContext.tenant`
 * is the workspace the move is made in.
 *
 * `TaskActor` is the person acting, as the envelope's policy needs them:
 * their standing, their workspace, whether they are a workspace admin,
 * the module areas they administer, the projects they lead (for a
 * steward, every project of the federation's member workspaces) and
 * whether they are a federation steward. `./actor.server.ts` builds it
 * from the database for a request; tests may build actors by hand.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import type { z } from "zod";
import type { SQL } from "drizzle-orm";
import type { Tenant } from "../../context";
import type { TaskRow } from "../../db/schema";
import type { Capability, FederationCapabilities } from "../tenant";
import type { Standing, TaskJournal, TaskModule, TaskRecordAccess } from "./types";

export type { TaskJournal } from "./types";
export type { TaskRow } from "../../db/schema";

export interface SubjectRef {
  type: string;
  id: string;
}

export type ReviewScope = "workspace" | "federation";

export interface CoveredRecord {
  type: string;
  id: string;
  access: TaskRecordAccess;
  /** For a link, the description it is on, kept with the task (`tasks/open-query.ts`). */
  descriptionId?: string | null;
}

/** What `readSubject` may be given besides the subject: the task, or the payload being filed. */
export interface SubjectContext {
  task?: TaskRow;
  payload?: unknown;
  /** The project a task is being filed in, given to `startableSql` at filing. */
  projectId?: string;
}

export interface SubjectFacts {
  ref: SubjectRef;
  /** "federation": a shared record, or material of another workspace of the federation. */
  scope: ReviewScope;
  volumeDescriptionId: string | null;
  /** What the task covers; the subject itself with "work" among them. */
  records: readonly CoveredRecord[];
  /** Plain text for the card, read from the subject. */
  label: string;
}

export interface TaskPerson {
  userId: string;
  standing: Standing;
}

export interface TaskActor extends TaskPerson {
  tenantId: string;
  isWorkspaceAdmin: boolean;
  /** The module areas whose admin the actor is. */
  areaAdmin: ReadonlySet<TaskModule>;
  /** The projects the actor leads; for a steward, every project of the federation's member workspaces. */
  leadOf: ReadonlySet<string>;
  isSteward: boolean;
  /** The person holds no standing in the workspace: they make no task move of their own (start, submit, approve, send back). */
  noStanding?: boolean;
  /** The person's standing lets them review nothing (`standingReviews`), whatever they lead or are named on. */
  reviewsNothing?: boolean;
}

export interface HookContext<R> {
  task: TaskRow;
  /** The workspace the move is made in. */
  tenant: Tenant;
  facts: SubjectFacts;
  result: R | null;
  actor: TaskActor;
  journal: TaskJournal;
  /** The note the move carries (a send-back's, a withdrawal's, a submission's), or null. */
  note: string | null;
  now: number;
  /**
   * Registers what to ask when the move's batch fails: the refusal the
   * failure stands for (a record changed since the hook read it, say), or
   * null to let the error through.
   */
  whenRefused(diagnose: (err: unknown) => Promise<TaskHookRefusal | null>): void;
  /**
   * Adds fields to the result the move stores, for what applying it
   * found (a cited entry gone, say); a field given as undefined is taken
   * out. Honoured by the moves that apply a result (an approval, a
   * submission applied at once); elsewhere it does nothing.
   */
  amendResult(fields: Record<string, unknown>): void;
}

/** Why a hook refuses a move, before its batch or after it fails. */
/**
 * `record_exists`: a record of the name and type a proposal would create
 * was made since it was filed. `delivery_changed`: a newer delivery
 * replaced the one a capture QC review is on. `run_started`: a pipeline
 * run holds or has named the volume, so its capture QC decisions are
 * fixed. `no_code_prefix`: the agency has no prefix for the code of the
 * record that would be made. `invalid_result`: the result would leave
 * the record inconsistent. `too_large`: the result, or the journal diff
 * it would write, passes the size a row may hold.
 */
export type HookRefusalReason = "delivery_changed" | "run_started" | "already_merged" | "already_ruled" | "evidence_refused" | "link_collision" | "record_changed" | "record_exists" | "no_code_prefix" | "invalid_result" | "too_large" | "not_allowed" | "subject_not_found" | "drafts_changed";

/**
 * Thrown by a hook that cannot compose its statements (a guard of the
 * module's own fails on the rows it read), and returned by a diagnosis
 * after a failed batch. The envelope answers the move with `reason`, and
 * `detail` when there is one, and writes nothing.
 */
export class TaskHookRefusal extends Error {
  constructor(
    readonly reason: HookRefusalReason,
    readonly detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "TaskHookRefusal";
  }
}

/** What a card or list row shows of a subject, read for many subjects at once. */
export interface SubjectLabel {
  /** The subject's own name or title; null when it has none. */
  label: string | null;
  /** An entry's type (`entries.type`), for a label built from it. */
  type?: string | null;
  /** An entry's first page, for a label built from it. */
  page?: number | null;
  /**
   * The subject is of the federation's shared records, so its review
   * goes to the federation's stewards when it is submitted; a card
   * names them before then.
   */
  federation?: boolean;
  /** The code of the material the subject is on, for a subject that is not a cataloguing volume or entry (a capture delivery). */
  code?: string | null;
  /** The card's link, for a kind whose link the bare subject does not give (a delivery's viewer is its volume's). */
  href?: string | null;
  /** A capture QC review: whether it is the first or a retake's, and how many of its openings are decided. */
  capture?: { pass: "first" | "retake"; decided: number; total: number };
  /** The card carries the advice line under its title (a first capture QC review whose set is not sent). */
  advice?: boolean;
}

export interface TaskCard {
  titleKey: string;
  params: Record<string, string | number>;
  href: string | null;
}

export interface TaskKindContract<R = unknown> {
  /** `${module}.${name}`, lower case. */
  kind: string;
  /** The i18n key of the kind's name, `namespace:key`. */
  labelKey: string;
  module: TaskModule;
  /** Capabilities beyond "work_system". */
  requires: readonly Capability[];
  subjectTypes: readonly string[];
  /** Whether the result waits for approval ("first") or the work is in the subject ("after"). */
  review: "first" | "after";
  oneOpenPerSubject: boolean;
  /** May be given to a volunteer. */
  volunteers: boolean;
  /** A volunteer neither submits nor reviews it, whatever else they are in the workspace. */
  closedToVolunteers?: true;
  /**
   * Those of `userIds` who can open the work, for a kind whose work not
   * everyone with a standing can. Only they are given one or named its
   * reviewer (asked at filing, at every assignment and when a reviewer
   * is named), and only they are told its subject's name.
   */
  mayDo?(db: DrizzleD1Database<any>, tenant: Pick<Tenant, "id">, userIds: readonly string[]): Promise<Set<string>>;
  /** The area `mayDo` asks for, when that is all it asks: a move that names someone asks it again as it is written. */
  worksIn?: "records" | "authorities";
  /** Who may file one; the default is whoever may assign it. It may read the database, through `ctx`. */
  mayFile?: (actor: TaskActor, facts: SubjectFacts, ctx: { db: DrizzleD1Database<any>; tenant: Tenant & FederationCapabilities }) => boolean | Promise<boolean>;
  /**
   * The subject's facts. `context` carries what a kind whose facts are
   * not in the subject alone needs: the task, for a move of an existing
   * task, or the payload being filed, at filing.
   */
  readSubject(db: DrizzleD1Database<any>, tenant: Tenant, ref: SubjectRef, context?: SubjectContext): Promise<SubjectFacts | null>;
  /** `readSubject` for many subjects in one read, by subject id; those not found are absent. */
  readSubjects?(db: DrizzleD1Database<any>, tenant: Tenant, refs: readonly SubjectRef[]): Promise<Map<string, SubjectFacts>>;
  /**
   * SQL that is true while the subject exists in the tenant in a state
   * the kind's work starts from. Filing asks it before and again inside
   * its batch, and refuses otherwise (`subject_state`).
   */
  startableSql?(tenantId: string, ref: SubjectRef, context?: SubjectContext): SQL;
  /** The shape of the proposed result; null when the work lives in the subject (review after). */
  result: z.ZodType<R> | null;
  /**
   * The problems that keep a result of the right shape from fitting this
   * task (none when it fits), for a check that needs the task's own
   * facts; submitting and approving with changes refuse a result that
   * does not fit (`invalid_result`).
   */
  checkResult?(db: DrizzleD1Database<any>, task: TaskRow, result: R, opts?: { group?: boolean }): Promise<string[]>;
  /**
   * SQL that is true of a `tasks` row (written against the table name
   * `tasks`) in the group `groupKey` of the tenant, for a kind whose
   * tasks are ruled in groups (`submitGroupRuling`, `approveGroup`).
   * `checkResult` is then asked with `group: true` for each task.
   */
  groupWhere?(tenantId: string, groupKey: string): SQL;
  /** Statements a group ruling adds to its batch to record which tasks it covered (`submitGroupRuling`). */
  recordGroupRuling?(db: DrizzleD1Database<any>, taskIds: readonly string[]): BatchItem<"sqlite">[];
  /**
   * The scope of each of `results`, in place of the subject's (`SubjectFacts.scope`),
   * for a kind whose answers differ in it: when it is submitted and when
   * it is approved. `facts.scope` is this one in `mayApply` and in the
   * hooks of those two moves.
   */
  resultScopes?(db: DrizzleD1Database<any>, tenant: Tenant, results: readonly R[]): Promise<ReviewScope[]>;
  /**
   * Whether `actor` may have `result` applied on their own say: as the
   * approver, or as the doer whose review would otherwise be waived.
   * Absent, anyone the envelope lets approve may. Review is waived only
   * when it says yes, and approving is refused (`not_allowed`) when it
   * says no.
   */
  mayApply?(actor: TaskActor, facts: SubjectFacts, result: R): boolean;
  /**
   * Whether `actor` may review the kind's work in the workspace whoever
   * is named, and claim it, beyond the envelope's own reviewers: for a
   * kind only some admins apply, so they can approve it without being
   * named or belonging to the project. Absent, only the envelope's rules
   * say who reviews.
   */
  mayReviewKind?(actor: TaskActor): boolean;
  /** "required": a release back to the backlog carries a note, whoever releases. */
  releaseNote?: "required";
  /** What done means, for a review-after kind. */
  isDone?(db: DrizzleD1Database<any>, tenant: Tenant, ref: SubjectRef): Promise<boolean>;
  onSubmit?(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  /** The existing transition completing the task drives. */
  onApply(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  onSendBack?(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  onWithdraw?(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  card(facts: SubjectFacts, task: TaskRow): TaskCard;
  /**
   * The labels of many subjects of the tenant, by subject id, in reads
   * that do not grow with the number of subjects beyond chunking; for
   * the cards and lists that show many tasks at once.
   */
  labelSubjects?(db: DrizzleD1Database<any>, tenantId: string, ids: readonly string[]): Promise<Map<string, SubjectLabel>>;
  /**
   * Those of `taskIds` whose work is on the federation's shared records
   * though their subject alone does not say so (`SubjectLabel.federation`),
   * for a kind whose task covers more records than its subject.
   */
  sharedTasks?(db: DrizzleD1Database<any>, tenantId: string, taskIds: readonly string[]): Promise<Set<string>>;
}

// @version v0.12.0
