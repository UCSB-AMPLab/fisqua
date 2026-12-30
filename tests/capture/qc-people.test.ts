/**
 * Tests — who a volume's capture QC review admits
 *
 * This suite delivers two volumes over the link and gives their reviews
 * to people with `giveQcReview`, then asks the helpers of
 * `app/lib/capture/qc-people.server.ts` who belongs to each. It pins,
 * role by role:
 *
 *   - the doer of a volume's review belongs to it, and to no other
 *     volume;
 *   - the review's named reviewer belongs to it too;
 *   - a worker who is neither (an admin) does not, through these helpers;
 *   - only an open review admits: a review done or withdrawn, and a
 *     review of a superseded delivery, admit nobody;
 *   - the named reviewer of a sent review (in review) opens the volume in the
 *     queue and the viewer, with the review's controls (`mayReview`),
 *     which the doer does not get;
 *   - another workspace's review never counts here;
 *   - the doers list, the volumes of a person and the per-person counts
 *     agree with the test.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import enCapture from "../../app/locales/en/capture";
import enCommon from "../../app/locales/en/common";
import QueuePage from "../../app/routes/_auth.admin.capture.qc";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { captureWorld, currentDelivery, deliver, HOST, manifest, volume, type CaptureWorld } from "../helpers/capture-world";
import { fileQcTask } from "../../app/lib/capture/qc-tasks.server";
import { recordDraftsAction } from "../../app/lib/capture/qc-drafts.server";
import { moveQcTaskAction } from "../../app/lib/capture/qc-task-moves.server";
import { startTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { giveQcReview } from "../helpers/qc-review";
import { seedReceivedVolumes } from "../helpers/media-pipeline";
import { makeUserContext } from "../helpers/context";
import { grantContext, tenantContext, userContext } from "../../app/context";
import { cardsForTasks } from "../../app/lib/tasks/board.server";
import { openableTasks } from "../../app/lib/tasks/open.server";
import { hereScope } from "../../app/lib/work-pages.server";
import { loadCaptureQueue } from "../../app/lib/capture/screens.server";
import { loadCaptureQcVolume, openQcViewers } from "../../app/lib/capture/viewer.server";
import {
  countQcVolumesInTenant,
  isQcPersonInTenant,
  isQcPersonOf,
  readQcDoers,
  readQcVolumesOf,
} from "../../app/lib/capture/qc-people.server";

const db = () => drizzle(env.DB);

beforeAll(applyMigrations);

describe("the people of a volume's capture QC review", () => {
  let world: CaptureWorld;
  let a: string;
  let b: string;
  let doer: string;
  let named: string;
  let other: string;

  beforeEach(async () => {
    world = await captureWorld(["co-test-001", "co-test-002", "co-test-003"]);
    a = (await deliver(world, manifest([volume("co-test-001")]))).volumeId;
    b = (await deliver(world, manifest([volume("co-test-002")]))).volumeId;
    doer = (await world.person({ name: "Test Doer" })).id;
    named = (await world.person({ name: "Test Named Reviewer" })).id;
    other = (await world.person({ name: "Test Other" })).id;
  });

  it("admits the doer and the named reviewer of a volume's review, on that volume only", async () => {
    await giveQcReview({ tenantId: T, volumeId: a, userId: doer, reviewerId: named, state: "in_review" });
    expect(await isQcPersonOf(db(), T, a, doer)).toBe(true);
    expect(await isQcPersonOf(db(), T, a, named)).toBe(true);
    expect(await isQcPersonOf(db(), T, b, doer)).toBe(false);
    expect(await isQcPersonOf(db(), T, a, other)).toBe(false);
    expect(await isQcPersonOf(db(), T, a, world.admin.id)).toBe(false);
    expect(await isQcPersonInTenant(db(), T, doer)).toBe(true);
    expect(await isQcPersonInTenant(db(), T, other)).toBe(false);
  });

  it("admits nobody through a done review, nor through a review of a superseded delivery", async () => {
    await giveQcReview({ tenantId: T, volumeId: b, userId: doer, state: "done" });
    expect(await isQcPersonOf(db(), T, b, doer)).toBe(false);
    await giveQcReview({ tenantId: T, volumeId: a, userId: doer, state: "in_progress" });
    expect(await isQcPersonOf(db(), T, a, doer)).toBe(true);
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'superseded', superseded_by = 'x' WHERE pipeline_volume_id = ?").bind(a).run();
    expect(await isQcPersonOf(db(), T, a, doer)).toBe(false);
    expect(await readQcVolumesOf(db(), T, doer)).toEqual([]);
  });

  const asUser = async (id: string) => {
    const row = (await env.DB.prepare("SELECT id, tenant_id, email, name FROM users WHERE id = ?").bind(id).first<any>())!;
    return makeUserContext({ id: row.id, tenantId: row.tenant_id, email: row.email, name: row.name, standing: "cataloguer" });
  };

  /** A real review of `volumeId`: filed, assigned with a named reviewer, every opening drafted as approved, then sent. */
  async function sendReview(volumeId: string, openings: number[]): Promise<string> {
    const deliveryId = await currentDelivery(volumeId);
    expect((await fileQcTask(db(), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
    await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1, reviewer_id = ? WHERE subject_id = ?")
      .bind(doer, world.admin.id, named, deliveryId)
      .run();
    const theDoerUser = await asUser(doer);
    const post = (path: string, body: unknown) =>
      new Request(`${HOST}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const drafted = await recordDraftsAction(
      { db: db(), now: () => world.clock.now, newId: () => crypto.randomUUID() },
      post(`/admin/capture/volumes/${volumeId}/drafts`, {
        manifestId: deliveryId,
        records: openings.map((captuaRecordId) => ({ captuaRecordId, decision: "approved" })),
      }),
      volumeId,
      world.tenant,
      theDoerUser,
      async (task) =>
        (await startTask({ db: db(), tenant: world.tenant, actor: await loadTaskActor(db(), world.tenant, theDoerUser), now: world.clock.now }, { taskId: task.id, expectedWriteId: task.writeId })).ok,
    );
    const { task } = (await drafted.json()) as any;
    const sent = await moveQcTaskAction(db(), post(`/admin/capture/volumes/${volumeId}/qc-task`, { intent: "send", writeId: task.writeId }), volumeId, world.tenant, theDoerUser, world.clock.now);
    expect(sent.status).toBe(200);
    expect(await env.DB.prepare("SELECT state, reviewer_id FROM tasks WHERE subject_id = ?").bind(deliveryId).first()).toEqual({ state: "in_review", reviewer_id: named });
    expect(await env.DB.prepare("SELECT state FROM capture_qc_sets WHERE delivery_id = ?").bind(deliveryId).first()).toEqual({ state: "approved" });
    return deliveryId;
  }

  it("lists a sent review with no rejection from the scanner as ready, with its Open link", async () => {
    world.clock.now += 60 * 60 * 1000;
    const c = (await deliver(world, manifest([volume("co-test-003", { noRejected: true })]))).volumeId;
    await sendReview(c, [11, 12, 14]);
    const rows = await loadCaptureQueue(db(), T, await asUser(named), false, world.clock.now);
    expect(rows.map((r) => [r.volumeId, r.readiness])).toEqual([[c, "ready"]]);
    const Stub = createRoutesStub([
      {
        path: "/admin/capture/qc",
        Component: () =>
          React.createElement(QueuePage, {
            loaderData: { volumes: rows, candidates: null, federationName: null, canAssign: false, now: world.clock.now },
            actionData: undefined,
            params: {},
            matches: [],
          } as any),
      },
    ]);
    await i18next.init({ lng: "en", ns: ["capture", "common"], resources: { en: { capture: enCapture, common: enCommon } } });
    const html = renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: i18next }, React.createElement(Stub, { initialEntries: ["/admin/capture/qc"] })));
    expect(html).toMatch(new RegExp(`<a[^>]*href="/admin/capture/qc/${c}"[^>]*>Open</a>`));
  });

  it("admits the named reviewer of a sent review to the queue and the viewer, with the review's controls, and not the doer to them", async () => {
    await sendReview(a, [11, 12, 14]);
    const theDoerUser = await asUser(doer);
    const reviewer = await asUser(named);
    const queue = await loadCaptureQueue(db(), T, reviewer, false, world.clock.now);
    expect(queue.map((r) => r.volumeId)).toEqual([a]);
    // A worker's queue lists it too.
    expect((await loadCaptureQueue(db(), T, world.admin, true, world.clock.now)).map((r) => r.volumeId)).toContain(a);
    const view = await loadCaptureQcVolume(db(), world.tenant, reviewer, a, world.clock.now);
    expect(view.review).toMatchObject({ isDoer: false, mayReview: true });
    const theDoer = await loadCaptureQcVolume(db(), world.tenant, theDoerUser, a, world.clock.now);
    expect(theDoer.review).toMatchObject({ isDoer: true, mayReview: false });
    // An admin may change who reviews it.
    expect(theDoer.review!.reviewerChange).toBeNull();
    const theAdmin = await loadCaptureQcVolume(db(), world.tenant, world.admin, a, world.clock.now);
    expect(theAdmin.review!.reviewerChange).toMatchObject({ taskId: theAdmin.review!.taskId, cannot: false });
    const digitization = { ...(await asUser(other)), isDigitizationAdmin: true };
    expect((await loadCaptureQcVolume(db(), world.tenant, digitization, a, world.clock.now)).review!.reviewerChange).toMatchObject({ taskId: theAdmin.review!.taskId });
    // Someone neither doer nor named is refused.
    const stranger = await asUser(other);
    await expect(loadCaptureQcVolume(db(), world.tenant, stranger, a, world.clock.now)).rejects.toMatchObject({ status: 403 });
    // A list of tasks links the review for the same people.
    const tasks = (await env.DB.prepare("SELECT id, tenant_id AS tenantId FROM tasks WHERE kind = 'capture.qc'").all<{ id: string; tenantId: string }>()).results;
    const tenant = { ...world.tenant, workSystemEnabled: true, digitizationEnabled: true };
    for (const [user, opens] of [[reviewer, true], [theDoerUser, true], [world.admin, true], [stranger, false]] as const) {
      const cards = await cardsForTasks(db(), hereScope(new Request(`${HOST}/volumenes`), tenant, user.id, true), tasks, { now: world.clock.now });
      const values = new Map<unknown, unknown>([[userContext, user], [tenantContext, tenant], [grantContext, null]]);
      expect([...(await openableTasks(db(), { get: (key) => values.get(key) }, cards))]).toEqual(opens ? tasks.map((x) => x.id) : []);
      expect((await openQcViewers(db(), tenant, user, [a])).has(a)).toBe(opens);
    }
  });

  it("admits nobody through a withdrawn review", async () => {
    const { taskId } = await giveQcReview({ tenantId: T, volumeId: a, userId: doer });
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 2 WHERE id = ?").bind(taskId).run();
    expect(await isQcPersonOf(db(), T, a, doer)).toBe(false);
    expect(await isQcPersonInTenant(db(), T, doer)).toBe(false);
  });

  it("never counts another workspace's review here", async () => {
    const foreign = await seedReceivedVolumes({ tenantId: SECOND_TEST_TENANT_ID, count: 1 });
    await giveQcReview({ tenantId: SECOND_TEST_TENANT_ID, volumeId: foreign.volumes[0].id, userId: doer });
    expect(await isQcPersonInTenant(db(), T, doer)).toBe(false);
    expect(await isQcPersonOf(db(), T, foreign.volumes[0].id, doer)).toBe(false);
    expect(await readQcVolumesOf(db(), T, doer)).toEqual([]);
    expect(await isQcPersonInTenant(db(), SECOND_TEST_TENANT_ID, doer)).toBe(true);
  });

  it("lists the doers, a person's volumes and the per-person counts alike", async () => {
    await giveQcReview({ tenantId: T, volumeId: a, userId: doer, reviewerId: named });
    await giveQcReview({ tenantId: T, volumeId: b, userId: doer });
    const doers = await readQcDoers(db(), T);
    expect(doers.get(a)).toMatchObject({ id: doer, name: "Test Doer" });
    expect(doers.get(b)).toMatchObject({ id: doer });
    expect((await readQcDoers(db(), T, a)).size).toBe(1);
    expect((await readQcVolumesOf(db(), T, doer)).map((v) => v.referenceCode)).toEqual(["co-test-001", "co-test-002"]);
    expect(await readQcVolumesOf(db(), T, doer, 1)).toHaveLength(1);
    const counts = await countQcVolumesInTenant(db(), T);
    expect(counts.get(doer)).toBe(2);
    expect(counts.get(named)).toBe(1);
    expect(counts.has(other)).toBe(false);
  });
});

// @version v0.12.0
