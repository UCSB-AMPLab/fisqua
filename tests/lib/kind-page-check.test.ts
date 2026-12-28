/**
 * Tests — the page check as a kind of task
 *
 * This suite pins the kind `capture.page-check`
 * (`app/lib/tasks/kinds/page-check.server.ts`): the records its task
 * covers, its card and link, that it is not given to a volunteer nor
 * filed on a check that is over, that only finishing the check submits
 * it, and that a finished check is not sent back.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:test";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { person, rows } from "../helpers/capture-world";
import { deps, preparedRun, processingWorld, SECTION, type ProcessingWorld } from "../helpers/processing-world";
import { openPageCheck } from "../../app/lib/pipeline/page-check.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { pageCheckKind } from "../../app/lib/tasks/kinds/page-check.server";
import { assignTask, fileTask, sendBackTask, submitTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { withFederationCapabilities } from "../../app/lib/tenant";
import type { User } from "../../app/context";

let world: ProcessingWorld;
let volumeId: string;
let checkId: string;
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld(["co-test-001"]);
  volumeId = world.volumes["co-test-001"];
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "dark", material: "tonal" });
  const runId = await preparedRun(world, volumeId, (saved as { declarationId: string }).declarationId);
  checkId = (await openPageCheck(deps(world), { tenantId: T, runId, volumeId }))!.checkId;
});

const db = () => drizzle(env.DB);
const task = async () => (await rows("SELECT * FROM tasks WHERE kind = 'capture.page-check'"))[0];
const envelope = async (user: User) => ({ db: db(), tenant: await withFederationCapabilities(db(), world.tenant), actor: await loadTaskActor(db(), world.tenant, user), now: world.clock.now });

describe("capture.page-check", () => {
  it("covers the check and its volume, and links to the volume's processed pages", async () => {
    const t = await task();
    expect(await rows("SELECT record_type, record_id, access FROM task_records WHERE task_id = ? ORDER BY record_type", t.id)).toEqual([
      { record_type: "page-check", record_id: checkId, access: "work" },
      { record_type: "pipeline-volume", record_id: volumeId, access: "work" },
    ]);
    const href = `/admin/capture/qc/${volumeId}?view=check&check=${checkId}`;
    expect((await pageCheckKind.labelSubjects!(db(), T, [checkId])).get(checkId)).toEqual({ label: "Test unit co-test-001", code: "co-test-001", href });
    const facts = await pageCheckKind.readSubject(db(), world.tenant, { type: "page_check", id: checkId });
    expect(pageCheckKind.card(facts!, t as any)).toMatchObject({ titleKey: "work:kind.capture.page-check", href });
    expect(await pageCheckKind.readSubject(db(), { ...world.tenant, id: "another" }, { type: "page_check", id: checkId })).toBeNull();
  });

  it("is given to staff, never to a volunteer", async () => {
    const c = await envelope(world.steward);
    const t = await task();
    const [staff, volunteer] = [await person({ standing: "cataloguer" }), await person({ standing: "volunteer" })];
    expect(await assignTask(c, { taskId: t.id, to: { userId: volunteer.id, standing: "volunteer" }, expectedWriteId: t.write_id })).toMatchObject({ ok: false, reason: "not_for_volunteers" });
    expect(await assignTask(c, { taskId: t.id, to: { userId: staff.id, standing: "cataloguer" }, expectedWriteId: t.write_id })).toEqual({ ok: true });
    // Submitted from anywhere but the check's own finish, nothing is done.
    const given = await task();
    expect(await submitTask(await envelope(staff), { taskId: t.id, expectedWriteId: given.write_id })).toMatchObject({ ok: false, reason: "not_done" });
  });

  it("is not filed on a check that is over, nor sent back once finished", async () => {
    const t = await task();
    const doer = await person({ standing: "cataloguer" });
    await env.DB.prepare("UPDATE pipeline_page_checks SET outcome = 'accepted', finished_at = 1 WHERE id = ?").bind(checkId).run();
    await env.DB.prepare("UPDATE tasks SET state = 'in_review', assignee_id = ?, assigned_by = ?, assigned_at = 1, review_required = 1 WHERE id = ?").bind(doer.id, world.steward.id, t.id).run();
    expect(await sendBackTask(await envelope(world.steward), { taskId: t.id, note: "Look again.", expectedWriteId: t.write_id })).toMatchObject({ ok: false, reason: "already_ruled" });
    const out = await fileTask(
      { ...(await envelope(world.steward)), actor: null },
      { kind: "capture.page-check", projectId: t.project_id, subject: { type: "page_check", id: checkId }, origin: { kind: "program", label: "Fisqua (bot)" } },
    );
    expect(out).toMatchObject({ ok: false, reason: "subject_state" });
  });
});

// @version v0.12.0
