/**
 * Media Pipeline — Giving a Page Check to a Person
 *
 * This module deals with the body of
 * `POST /admin/capture/volumes/:volumeId/page-check-person`, with
 * `{ reviewerId }`: the check of a processed volume's pages is given to
 * the person, or released to the backlog for null. Those who may assign
 * the capture QC reviews use it (a workspace admin, a capture admin, a
 * steward or a Lead of the project; a bare 403 otherwise). A check in
 * progress changes hands with its answers. A check whose task was
 * withdrawn or never filed is filed again, given to the person.
 *
 * The person must be a user of the workspace or a member of its
 * federation (422 `reviewer_not_eligible`), with a standing there that is
 * not a volunteer's (422 `no_standing`). A volume of another workspace is
 * 404, and one with no unfinished check 409 `no_check`.
 *
 * @version v0.12.0
 */
import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { z } from "zod";
import type { Tenant, User } from "../../context";
import { ensureProgramUser } from "../program-user.server";
import { PROGRAM_USER_ID } from "../program-user";
import { ensureStandingProject, STANDING_CAPTURE, standingProjectOf } from "../projects.server";
import { loadEffectiveStandings } from "../standings";
import { loadTaskActor } from "../tasks/actor.server";
import { assignTask, fileTask, releaseTask, takeOverTask } from "../tasks/envelope.server";
import { PAGE_CHECK_KIND, PAGE_CHECK_SUBJECT, pageCheckKind } from "../tasks/kinds/page-check.server";
import { mayAssign } from "../tasks/policy";
import { kindAvailable } from "../tasks/registry.server";
import { withFederationCapabilities } from "../tenant";
import { readPageCheck } from "./page-check.server";
import { latestCheckIdSql } from "./settings-sql";

/** The notes on a release and a takeover from Volumes. */
export const VOLUMES_RELEASE_NOTE = "Released from Volumes";
export const VOLUMES_TAKEOVER_NOTE = "Taken over from Volumes";

const body = z.object({ reviewerId: z.string().min(1).max(256).nullable() }).strict();
const json = (status: number, answer: unknown) => Response.json(answer, { status, headers: { "Cache-Control": "no-store" } });

export async function assignPageCheckAction(
  db: DrizzleD1Database<any>,
  request: Request,
  volumeId: string,
  tenant: Tenant,
  user: User,
  now: number,
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const t = tenant.id;
  const read = body.safeParse(await request.json().catch(() => null));
  if (!read.success) return json(400, { error: "invalid_request" });
  const { reviewerId } = read.data;

  const full = await withFederationCapabilities(db, tenant);
  const actor = await loadTaskActor(db, tenant, user);
  const volume = await db.get<{ check_id: string | null }>(sql`SELECT ${latestCheckIdSql(t, sql`v.id`, sql`v.last_run_id`)} AS check_id
    FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.id = ${volumeId}`);
  const check = volume?.check_id ? await readPageCheck(db, t, volume.check_id) : null;
  const filedIn = check?.task
    ? await db.get<{ project_id: string }>(sql`SELECT project_id FROM tasks WHERE tenant_id = ${t} AND id = ${check.task.id}`)
    : null;
  const projectId = filedIn?.project_id ?? (await standingProjectOf(db, t, STANDING_CAPTURE))?.id ?? "";
  if (!mayAssign(actor, { projectId, module: pageCheckKind.module })) throw new Response(null, { status: 403 });
  if (!volume) return json(404, { error: "volume_not_found" });
  if (!check || check.finished || check.superseded) return json(409, { error: "no_check" });

  const c = { db, tenant: full, actor, now };
  const task = check.task;
  if (reviewerId === null) {
    if (!task || task.assigneeId === null) return json(200, { reviewerId: null });
    const out = await releaseTask(c, { taskId: task.id, note: VOLUMES_RELEASE_NOTE, expectedWriteId: task.writeId });
    return out.ok ? json(200, { reviewerId: null }) : json(409, { error: out.reason });
  }

  const eligible = await db.get<{ id: string }>(sql`SELECT id FROM users WHERE id = ${reviewerId} AND (tenant_id = ${t}
    OR EXISTS (SELECT 1 FROM federation_memberships m WHERE m.user_id = users.id AND m.federation_id = ${tenant.federationId ?? null}))`);
  if (!eligible) return json(422, { error: "reviewer_not_eligible" });
  const standing = (await loadEffectiveStandings(db, tenant, [reviewerId])).get(reviewerId) ?? null;
  if (standing === null || standing === "volunteer") return json(422, { error: "no_standing" });
  const to = { userId: reviewerId, standing };

  if (task) {
    if (task.assigneeId === reviewerId) return json(200, { reviewerId });
    const out =
      task.state === "in_progress"
        ? await takeOverTask(c, { taskId: task.id, to, note: VOLUMES_TAKEOVER_NOTE, expectedWriteId: task.writeId })
        : await assignTask(c, { taskId: task.id, to, expectedWriteId: task.writeId });
    return out.ok ? json(200, { reviewerId }) : json(out.reason === "not_allowed" ? 403 : 409, { error: out.reason });
  }
  if (!kindAvailable(full, pageCheckKind)) return json(409, { error: "kind_unavailable" });
  await ensureProgramUser(db);
  const project = await ensureStandingProject(db, full, PROGRAM_USER_ID, { mark: STANDING_CAPTURE });
  const filed = await fileTask(c, {
    kind: PAGE_CHECK_KIND,
    projectId: project.id,
    subject: { type: PAGE_CHECK_SUBJECT, id: check.id },
    origin: { kind: "person" },
    assignTo: to,
  });
  return filed.ok ? json(200, { reviewerId }) : json(filed.reason === "not_allowed" ? 403 : 409, { error: filed.reason });
}

// @version v0.12.0
