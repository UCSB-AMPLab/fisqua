/**
 * Test helper — a volume's capture QC review, given to a person
 *
 * This module deals with the one setup many capture tests need: a
 * person who is the doer of a volume's capture QC review (`capture.qc`),
 * the way the queue's assign control or migration 0159 leaves it.
 * `giveQcReview` writes it with SQL: the volume's registered delivery
 * (a minimal one, by the registration command's route, when the volume
 * has none), the program's user and the workspace's standing capture
 * project when missing, and the task, assigned (or in the state given)
 * to the person, covering the delivery and the volume. It answers the
 * task's id and the delivery's.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { PROGRAM_USER_ID, PROGRAM_USER_EMAIL } from "../../app/lib/program-user";

const HEX64 = "a".repeat(64);

export async function giveQcReview(opts: {
  tenantId: string;
  volumeId: string;
  userId: string;
  assignedBy?: string;
  state?: "assigned" | "in_progress" | "in_review" | "done";
  reviewerId?: string;
}): Promise<{ taskId: string; deliveryId: string }> {
  const { tenantId: t, volumeId } = opts;
  let delivery = await env.DB.prepare("SELECT id FROM capture_deliveries WHERE tenant_id = ? AND pipeline_volume_id = ? AND state = 'registered'")
    .bind(t, volumeId)
    .first<{ id: string }>();
  if (!delivery) {
    const id = crypto.randomUUID();
    const seq = (await env.DB.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM capture_deliveries").first<{ n: number }>())!.n;
    await env.DB.prepare(
      "INSERT INTO capture_deliveries (tenant_id, id, route, body_sha256, state, answer_status, answer_body, records, openings, received_at, seq, pipeline_volume_id) VALUES (?, ?, 'file', ?, 'registered', 200, '{}', '[]', 1, 1, ?, ?)",
    )
      .bind(t, id, HEX64, seq, volumeId)
      .run();
    delivery = { id };
  }
  await env.DB.prepare(
    "INSERT INTO users (id, tenant_id, email, name, created_at, updated_at) SELECT ?, id, ?, 'Fisqua', 1, 1 FROM tenants WHERE kind = 'platform' AND NOT EXISTS (SELECT 1 FROM users WHERE id = ?) LIMIT 1",
  )
    .bind(PROGRAM_USER_ID, PROGRAM_USER_EMAIL, PROGRAM_USER_ID)
    .run();
  await env.DB.prepare(
    "INSERT INTO projects (id, tenant_id, name, settings, created_by, created_at, updated_at) SELECT ?, ?, 'Captura: test', '{\"standing\":\"capture\"}', ?, 1, 1 WHERE NOT EXISTS (SELECT 1 FROM projects WHERE tenant_id = ? AND settings = '{\"standing\":\"capture\"}')",
  )
    .bind(crypto.randomUUID().slice(0, 8), t, PROGRAM_USER_ID, t)
    .run();
  const project = (await env.DB.prepare("SELECT id FROM projects WHERE tenant_id = ? AND settings = '{\"standing\":\"capture\"}'").bind(t).first<{ id: string }>())!;
  const taskId = crypto.randomUUID();
  const state = opts.state ?? "assigned";
  await env.DB.prepare(
    "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_label, assignee_id, assigned_by, assigned_at, reviewer_id, review_required, state, write_id, created_at, updated_at, closed_at) VALUES (?, ?, ?, 'capture.qc', 'delivery', ?, 'program', 'Fisqua (bot)', ?, ?, 1, ?, ?, ?, ?, 1, 1, ?)",
  )
    .bind(taskId, t, project.id, delivery.id, opts.userId, opts.assignedBy ?? opts.userId, opts.reviewerId ?? null, state === "in_review" ? 1 : state === "done" ? 0 : null, state, crypto.randomUUID(), state === "done" ? 1 : null)
    .run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'capture-delivery', ?, 'work')").bind(taskId, delivery.id),
    env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'pipeline-volume', ?, 'work')").bind(taskId, volumeId),
  ]);
  return { taskId, deliveryId: delivery.id };
}

// @version v0.12.0
