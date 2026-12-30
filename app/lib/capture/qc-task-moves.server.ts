/**
 * Capture QC — Moving a Volume's Review from the Viewer
 *
 * This module deals with the moves the capture QC viewer makes on the
 * review that holds a volume's current delivery (`capture.qc`): send it
 * to the scanner (`submitTask`, whose submission carries the kind's
 * `onSubmit`, the drafts becoming the set), approve it (`approveTask`)
 * and send it back with a note (`sendBackTask`). `moveQcTaskAction` is
 * the body of `POST /admin/capture/volumes/:volumeId/qc-task`; the
 * envelope decides who may make each move, and its refusals come back
 * as `{ ok: false, reason }` with the status the workflow route gives
 * them.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { z } from "zod";
import type { Tenant, User } from "../../context";
import { approveTask, sendBackTask, submitTask } from "../tasks/envelope.server";
import { loadTaskActor } from "../tasks/actor.server";
import { withFederationCapabilities } from "../tenant";
import { readCurrentDelivery } from "./qc.server";
import { readHoldingQcTask } from "./qc-drafts.server";

const bodySchema = z
  .object({
    intent: z.enum(["send", "approve", "send_back"]),
    writeId: z.string().min(1).max(64),
    note: z.string().max(2000).optional(),
  })
  .strict();

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/** The HTTP status of an envelope refusal. */
function statusOf(reason: string): number {
  switch (reason) {
    case "access_changed":
    case "not_allowed":
    case "self_review":
    case "steward_required":
    case "volunteers_off":
    case "not_for_volunteers":
      return 403;
    case "subject_not_found":
      return 404;
    case "invalid_request":
      return 400;
    default:
      return 409;
  }
}

/** Moves the volume's review (module header). */
export async function moveQcTaskAction(
  db: DrizzleD1Database<any>,
  request: Request,
  volumeId: string,
  tenant: Tenant,
  user: User,
  now: number,
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let body: z.infer<typeof bodySchema>;
  try {
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) return json(400, { ok: false, reason: "invalid_request" });
    body = parsed.data;
  } catch {
    return json(400, { ok: false, reason: "invalid_request" });
  }
  const delivery = await readCurrentDelivery(db, tenant.id, volumeId);
  const task = delivery ? await readHoldingQcTask(db, tenant.id, delivery.id) : null;
  if (!task) return json(404, { ok: false, reason: "no_review" });

  const c = { db, tenant: await withFederationCapabilities(db, tenant), actor: await loadTaskActor(db, tenant, user), now };
  const ref = { taskId: task.id, expectedWriteId: body.writeId };
  const note = body.note?.trim() ? body.note.trim() : undefined;
  const out =
    body.intent === "send"
      ? await submitTask(c, { ...ref, note })
      : body.intent === "approve"
        ? await approveTask(c, { ...ref, note })
        : note
          ? await sendBackTask(c, { ...ref, note })
          : ({ ok: false, reason: "invalid_request" } as const);
  if (!out.ok) return json(statusOf(out.reason), { ok: false, reason: out.reason });
  return json(200, { ok: true });
}

// @version v0.12.0
