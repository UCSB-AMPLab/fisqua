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
 * approval (`result`, review first).
 *
 * Its hooks compose the subject's existing transitions and their journal
 * rows, and return them as batch items. The envelope puts them in the
 * same `db.batch([...])` as the task's own move and event, so the task
 * and its subject move together or not at all. `HookContext.journal`
 * carries the task id, the doer and the approver (NULL when review was
 * waived); a hook spreads `journalFor(ctx.journal)` into every journal
 * composer, so every row the task causes names the task, the doer as
 * `user_id` and the approver as `reviewed_by`.
 *
 * `TaskActor` is the person acting, as the envelope's policy needs them:
 * their standing, their workspace, whether they are a workspace admin,
 * the module areas they administer, the projects they lead (for a
 * steward, every project of the federation's member workspaces) and
 * whether they are a federation steward. The person loader that builds
 * it from the database comes later; tests build actors by hand.
 *
 * @version v0.10.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import type { z } from "zod";
import type { Tenant } from "../../context";
import type { TaskRow } from "../../db/schema";
import type { Capability } from "../tenant";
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
}

export interface HookContext<R> {
  task: TaskRow;
  facts: SubjectFacts;
  result: R | null;
  actor: TaskActor;
  journal: TaskJournal;
  now: number;
}

export interface TaskCard {
  titleKey: string;
  params: Record<string, string | number>;
  href: string | null;
}

export interface TaskKindContract<R = unknown> {
  /** `${module}.${name}`, lower case. */
  kind: string;
  module: TaskModule;
  /** Capabilities beyond "work_system". */
  requires: readonly Capability[];
  subjectTypes: readonly string[];
  /** Whether the result waits for approval ("first") or the work is in the subject ("after"). */
  review: "first" | "after";
  oneOpenPerSubject: boolean;
  /** May be given to a volunteer. */
  volunteers: boolean;
  /** Who may file one; the default is whoever may assign it. */
  mayFile?: (actor: TaskActor, facts: SubjectFacts) => boolean;
  readSubject(db: DrizzleD1Database<any>, tenant: Tenant, ref: SubjectRef): Promise<SubjectFacts | null>;
  /** The shape of the proposed result; null when the work lives in the subject (review after). */
  result: z.ZodType<R> | null;
  /** What done means, for a review-after kind. */
  isDone?(db: DrizzleD1Database<any>, tenant: Tenant, ref: SubjectRef): Promise<boolean>;
  onSubmit?(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  /** The existing transition completing the task drives. */
  onApply(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  onSendBack?(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  onWithdraw?(db: DrizzleD1Database<any>, ctx: HookContext<R>): Promise<BatchItem<"sqlite">[]>;
  card(facts: SubjectFacts, task: TaskRow): TaskCard;
}

// @version v0.10.0
