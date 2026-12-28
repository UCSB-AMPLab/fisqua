/**
 * Capture QC — Filing the Review of Each Delivery
 *
 * This module deals with putting each delivery's capture QC review on
 * the task system (`capture.qc`, `../tasks/kinds/capture-qc.server.ts`).
 * The program files the reviews, under the label "Fisqua (bot)", into
 * the workspace's standing project for capture QC, "Capture: <workspace>"
 * or «Captura: <workspace>», which the program's own user makes the
 * first time (`ensureStandingProject` with the `capture` mark), so no
 * person becomes its Lead by accident.
 *
 *   - `fileQcTask` files the review of one delivery, once its
 *     registration has committed. The link route calls it after it
 *     answers, for a delivery its own request registered. It files
 *     nothing in a workspace without the work system or digitization,
 *     nor for a delivery with nothing to review (`qcStartableSql`): one
 *     superseded, one whose volume a pipeline run has named or holds, or
 *     one whose every opening is already decided, such as a retake whose
 *     every opening was carried over. A delivery that already has an
 *     open review keeps it (`oneOpenPerSubject`).
 *   - `sweepQcTasks` files the review of every delivery that can be
 *     reviewed and has never had a task, at most `SWEEP_MAX` a run,
 *     oldest first. The registration command's deliveries are written
 *     from a SQL file, so nothing runs after their commit: the sweep on
 *     the fifteen-minute cron files theirs, and any the link route
 *     missed. A delivery whose review a person withdrew is not filed
 *     again. The cron passes what is left of the invocation's D1
 *     queries (`budget`); the sweep stops before a filing whose most
 *     queries (`QC_FILING_MAX_QUERIES`) would pass it.
 *   - `mayAssignQcReviews` says whether the user may use the queue's
 *     assign control (`mayAssign` on the standing capture project).
 *   - `assignQcReviewAction` is the body of the queue's assign control,
 *     `POST /admin/capture/volumes/:volumeId/reviewer` with
 *     `{ reviewerId }`: only those who may assign the review use it
 *     (`mayAssign`: a workspace admin, a capture admin, or a Lead of the
 *     project the review is filed in, the standing capture project for
 *     one not yet filed; a bare 403 otherwise). It gives the open review
 *     of the volume's current delivery to the person (`assignTask`), takes
 *     a review in progress from its doer for the person, keeping its
 *     drafts (`takeOverTask`, note `QUEUE_TAKEOVER_NOTE`), files the review
 *     given to them when the delivery has none (origin `person`), or,
 *     for null, releases the review to the backlog with the note
 *     `QUEUE_RELEASE_NOTE`. The person must be a user of the tenant or
 *     a member of its federation (422 `reviewer_not_eligible`); a volume
 *     of another workspace is 404 `volume_not_found`, one with no current
 *     delivery 409 `no_capture_delivery` and hold
 *     a standing there (422 `no_standing`); the envelope's refusals
 *     come back as the error.
 *
 * The registration batch itself withdraws the unfinished review of the
 * delivery a new one supersedes (`composeCloseReplacedReview` in
 * `./qc-task-close.ts`).
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { BOT_LABEL, tenants } from "../../db/schema";
import { kindAvailable } from "../tasks/registry.server";
import { assignTask, fileTask, releaseTask, takeOverTask, type TaskOutcome } from "../tasks/envelope.server";
import { mayAssign } from "../tasks/policy";
import { loadTaskActor } from "../tasks/actor.server";
import { OPEN_TASK_STATES } from "../tasks/types";
import { loadEffectiveStandings } from "../standings";
import { readCurrentDelivery } from "./qc.server";
import { z } from "zod";
import { captureQcKind, CAPTURE_QC_KIND, qcStartableSql } from "../tasks/kinds/capture-qc.server";
import { ensureStandingProject, standingProjectOf, STANDING_CAPTURE } from "../projects.server";
import { ensureProgramUser } from "../program-user.server";
import { PROGRAM_USER_ID } from "../program-user";
import { withFederationCapabilities } from "../tenant";

/** The most deliveries one sweep run files. */
export const SWEEP_MAX = 20;

/**
 * The most D1 queries one filing may make: the workspace read, the
 * capability and startable reads, the program user, the standing project
 * (made on the first filing of a workspace) and the filing batch. A
 * first filing measures 17, later ones about 12; this leaves room.
 */
export const QC_FILING_MAX_QUERIES = 25;

export type QcFiling = TaskOutcome<{ taskId: string }> | { ok: false; reason: "not_startable" };

/** Files the review of one delivery of the tenant (module header). */
export async function fileQcTask(db: DrizzleD1Database<any>, tenant: Tenant, deliveryId: string, now: number): Promise<QcFiling> {
  const full = await withFederationCapabilities(db, tenant);
  if (!kindAvailable(full, captureQcKind)) return { ok: false, reason: "kind_unavailable" };
  const startable = await db.get<{ ok: number }>(
    sql`SELECT 1 AS ok FROM capture_deliveries d WHERE d.tenant_id = ${tenant.id} AND d.id = ${deliveryId} AND ${qcStartableSql()}`,
  );
  if (!startable) return { ok: false, reason: "not_startable" };
  await ensureProgramUser(db);
  const project = await ensureStandingProject(db, full, PROGRAM_USER_ID, { mark: STANDING_CAPTURE });
  return fileTask(
    { db, tenant: full, actor: null, now },
    {
      kind: CAPTURE_QC_KIND,
      projectId: project.id,
      subject: { type: "delivery", id: deliveryId },
      origin: { kind: "program", label: BOT_LABEL },
    },
  );
}

/** Files the reviews of deliveries that have never had one (module header); returns how many were filed. */
export async function sweepQcTasks(
  db: DrizzleD1Database<any>,
  now: number,
  max: number = SWEEP_MAX,
  budget: (() => number) | null = null,
): Promise<{ filed: number; skipped: number; stopped?: boolean }> {
  if (budget && budget() < 1 + QC_FILING_MAX_QUERIES) return { filed: 0, skipped: 0, stopped: true };
  const rows = await db.all<{ tenant_id: string; id: string }>(
    sql`SELECT d.tenant_id, d.id FROM capture_deliveries d JOIN tenants t ON t.id = d.tenant_id
      WHERE t.digitization_enabled = 1 AND t.crowdsourcing_enabled = 1 AND ${qcStartableSql()}
        AND NOT EXISTS (SELECT 1 FROM tasks k WHERE k.tenant_id = d.tenant_id AND k.kind = ${CAPTURE_QC_KIND}
          AND k.subject_type = 'delivery' AND k.subject_id = d.id)
      ORDER BY d.received_at, d.seq LIMIT ${max}`,
  );
  let filed = 0;
  let skipped = 0;
  const tenantOf = new Map<string, Tenant | null>();
  for (const r of rows) {
    if (budget && budget() < QC_FILING_MAX_QUERIES) return { filed, skipped, stopped: true };
    if (!tenantOf.has(r.tenant_id)) {
      tenantOf.set(r.tenant_id, ((await db.select().from(tenants).where(eq(tenants.id, r.tenant_id)).get()) as Tenant | undefined) ?? null);
    }
    const tenant = tenantOf.get(r.tenant_id);
    const out = tenant ? await fileQcTask(db, tenant, r.id, now) : null;
    if (out?.ok) filed++;
    else skipped++;
  }
  return { filed, skipped };
}

/**
 * Whether the user may assign the workspace's capture QC reviews from the
 * queue (`mayAssign` on the standing capture project): a workspace admin,
 * a capture admin, a steward, or a Lead of that project.
 */
export async function mayAssignQcReviews(db: DrizzleD1Database<any>, tenant: Tenant, user: User): Promise<boolean> {
  const actor = await loadTaskActor(db, tenant, user);
  const project = await standingProjectOf(db, tenant.id, STANDING_CAPTURE);
  return mayAssign(actor, { projectId: project?.id ?? "", module: captureQcKind.module });
}

/** The note a release from the queue's assign control carries. */
export const QUEUE_RELEASE_NOTE = "Released from the capture QC queue";

/** The note of the release a takeover from the queue's assign control records. */
export const QUEUE_TAKEOVER_NOTE = "Taken over from the capture QC queue";

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

const assignBodySchema = z.object({ reviewerId: z.string().min(1).max(256).nullable() }).strict();

/**
 * The queue's assign control (module header): gives the volume's review
 * to a person, filing it given to them when the current delivery has
 * none, or releases it to the backlog for null.
 */
export async function assignQcReviewAction(
  db: DrizzleD1Database<any>,
  request: Request,
  volumeId: string,
  tenant: Tenant,
  user: User,
  now: number,
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const t = tenant.id;
  let body: z.infer<typeof assignBodySchema>;
  try {
    const parsed = assignBodySchema.safeParse(await request.json());
    if (!parsed.success) return json(400, { error: "invalid_request" });
    body = parsed.data;
  } catch {
    return json(400, { error: "invalid_request" });
  }
  const volume = await db.get<{ id: string }>(sql`SELECT id FROM pipeline_volumes WHERE tenant_id = ${t} AND id = ${volumeId}`);
  if (!volume) return json(404, { error: "volume_not_found" });
  const delivery = await readCurrentDelivery(db, t, volumeId);
  if (!delivery) return json(409, { error: "no_capture_delivery", volume_id: volumeId });

  const full = await withFederationCapabilities(db, tenant);
  const actor = await loadTaskActor(db, tenant, user);
  const c = { db, tenant: full, actor, now };
  const open = await db.get<{ id: string; state: string; write_id: string; assignee_id: string | null; project_id: string }>(
    sql`SELECT id, state, write_id, assignee_id, project_id FROM tasks WHERE tenant_id = ${t} AND kind = ${CAPTURE_QC_KIND}
      AND subject_type = 'delivery' AND subject_id = ${delivery.id} AND state IN (${sql.join(OPEN_TASK_STATES.map((s) => sql`${s}`), sql`, `)})`,
  );
  // Whoever may assign the review: a workspace admin, a capture admin, or
  // a Lead of the project it is filed in (the standing capture project
  // for a review not yet filed).
  const projectId = open?.project_id ?? (await standingProjectOf(db, t, STANDING_CAPTURE))?.id ?? null;
  if (!mayAssign(actor, { projectId: projectId ?? "", module: captureQcKind.module })) throw new Response(null, { status: 403 });

  if (body.reviewerId === null) {
    if (!open || open.assignee_id === null) return json(200, { reviewerId: null });
    const out = await releaseTask(c, { taskId: open.id, note: QUEUE_RELEASE_NOTE, expectedWriteId: open.write_id });
    return out.ok ? json(200, { reviewerId: null }) : json(out.reason === "access_changed" ? 403 : 409, { error: out.reason });
  }

  // A user of the tenant, or one with a membership in its federation.
  const eligible = await db.get<{ id: string }>(
    sql`SELECT id FROM users WHERE id = ${body.reviewerId} AND (tenant_id = ${t}
      OR EXISTS (SELECT 1 FROM federation_memberships m WHERE m.user_id = users.id AND m.federation_id = ${tenant.federationId ?? null}))`,
  );
  if (!eligible) return json(422, { error: "reviewer_not_eligible", reviewer_id: body.reviewerId });
  const standing = (await loadEffectiveStandings(db, tenant, [body.reviewerId])).get(body.reviewerId) ?? null;
  if (standing === null) return json(422, { error: "no_standing", reviewer_id: body.reviewerId });
  const to = { userId: body.reviewerId, standing };

  if (open) {
    if (open.assignee_id === body.reviewerId) return json(200, { reviewerId: body.reviewerId });
    // A review in progress changes hands with its drafts.
    const out =
      open.state === "in_progress"
        ? await takeOverTask(c, { taskId: open.id, to, note: QUEUE_TAKEOVER_NOTE, expectedWriteId: open.write_id })
        : await assignTask(c, { taskId: open.id, to, expectedWriteId: open.write_id });
    return out.ok ? json(200, { reviewerId: body.reviewerId }) : json(["not_allowed", "access_changed"].includes(out.reason) ? 403 : 409, { error: out.reason });
  }
  if (!kindAvailable(full, captureQcKind)) return json(409, { error: "kind_unavailable" });
  await ensureProgramUser(db);
  const project = await ensureStandingProject(db, full, PROGRAM_USER_ID, { mark: STANDING_CAPTURE });
  const filed = await fileTask(c, {
    kind: CAPTURE_QC_KIND,
    projectId: project.id,
    subject: { type: "delivery", id: delivery.id },
    origin: { kind: "person" },
    assignTo: to,
  });
  if (!filed.ok) return json(["not_allowed", "access_changed"].includes(filed.reason) ? 403 : 409, { error: filed.reason === "subject_state" ? "not_startable" : filed.reason });
  return json(200, { reviewerId: body.reviewerId });
}

// @version v0.12.0
