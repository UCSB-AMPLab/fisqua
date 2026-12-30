/**
 * Tests — one ruling for a group of queries
 *
 * This suite drives the envelope's group moves (`submitGroupRuling`,
 * `approveGroup` in `app/lib/tasks/envelope.server.ts`) over query tasks
 * filed with the same group key, against workerd's D1. It pins that:
 *
 *   - a ruling reaches every open task of the kind and group key the
 *     actor may rule: one in the backlog is given to them and submitted,
 *     one already theirs is submitted; a task another person holds, or
 *     one in review, is left out and named, and keeps its state;
 *   - a Reviewer's group ruling is applied without review on a
 *     workspace's records and goes to the stewards' pool on a shared
 *     person;
 *   - a Cataloguer's group ruling waits in review, and a reviewer
 *     approves the group in one move;
 *   - each task's copy is checked against its own query; one that does
 *     not fit refuses the whole move and nothing is written;
 *   - a volunteer does not rule a group with a task in the backlog.
 *
 * The crop check is a stub; no manifest is read. Every value here is a
 * test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { envCtx, eventsOf, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveGroup, assignTask, readTask, setReviewer, submitGroupRuling } from "../../app/lib/tasks/envelope.server";
import { fileQuery } from "../../app/lib/queries/file.server";
import type { TaskActor } from "../../app/lib/tasks/contract";

const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });
const TEXT = "Pleito de Pedro Gove contra Juan Gove.";

describe("group rulings", () => {
  let w: TaskWorld;
  let descs: { id: string; code: string }[];
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    descs = [];
    for (let i = 0; i < 3; i++) {
      const d = await createTestDescription({ repositoryId: (await env.DB.prepare("SELECT repository_id AS r FROM descriptions WHERE id = ?").bind(w.descId).first<{ r: string }>())!.r, scopeContent: TEXT });
      descs.push({ id: d.id, code: (await env.DB.prepare("SELECT reference_code AS c FROM descriptions WHERE id = ?").bind(d.id).first<{ c: string }>())!.c });
    }
  });

  const readingPayload = (d: { id: string; code: string }, groupKey = "g-1") => ({
    targets: [{ recordType: "description", id: d.id, referenceCode: d.code, field: "scope_content", passage: "Pedro Gove", currentValue: TEXT }],
    groupKey,
  });
  async function file(payload: unknown, queryKind: "reading" | "name-form" = "reading") {
    const out = await fileQuery(ctx(w.cat), { queryKind, projectId: w.projectId, payload, origin: { kind: "person" } });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  }
  const assign = async (taskId: string, to: TaskActor) => assignTask(ctx(w.lead), { taskId, to, expectedWriteId: await writeIdOf(taskId) });
  const state = async (id: string) => (await readTask(ctx(null).db, w.cat.tenantId, id))!.state;
  const ruling = { outcome: "read-as", text: "Pedro Jovel" };

  it("rules every task the actor may rule; a task someone else holds and one in review are left out and named", async () => {
    const [a, b, held] = [await file(readingPayload(descs[0])), await file(readingPayload(descs[1])), await file(readingPayload(descs[2]))];
    const other = await file(readingPayload(descs[0], "g-2"));
    await assign(b, w.rev);
    await assign(held, w.cat2);
    const out = await submitGroupRuling(ctx(w.rev), { kind: "records.reading", groupKey: "g-1", ruling, note: "Same hand throughout" });
    expect(out).toEqual({ ok: true, applied: [a, b], inReview: [], leftOut: [{ taskId: held, reason: "held" }] });
    for (const id of [a, b]) {
      const t = (await readTask(ctx(null).db, w.cat.tenantId, id))!;
      expect(t).toMatchObject({ state: "done", assigneeId: w.rev.userId, reviewRequired: false });
      expect(JSON.parse(t.result!)).toEqual(ruling);
    }
    expect((await eventsOf(a)).map((e) => e.event)).toEqual(["filed", "assigned", "submitted"]);
    expect((await eventsOf(b)).at(-1)).toMatchObject({ event: "submitted", fromState: "assigned", toState: "done", note: "Same hand throughout" });
    expect(await state(held)).toBe("assigned");
    expect(await state(other)).toBe("backlog");
  });

  it("clears the named reviewer who can no longer review, and keeps the one who can", async () => {
    const ids = [await file(readingPayload(descs[0])), await file(readingPayload(descs[1]))];
    for (const [i, reviewer] of [w.rev, w.rev2].entries()) {
      expect(await setReviewer(ctx(w.lead), { taskId: ids[i], reviewerId: reviewer.userId, expectedWriteId: await writeIdOf(ids[i]) })).toEqual({ ok: true });
    }
    await env.DB.prepare("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?").bind(w.rev.userId).run();
    expect(await submitGroupRuling(ctx(w.cat2), { kind: "records.reading", groupKey: "g-1", ruling })).toMatchObject({ ok: true, inReview: ids });
    expect(await readTask(ctx(null).db, w.cat.tenantId, ids[0])).toMatchObject({ state: "in_review", reviewerId: null });
    expect((await eventsOf(ids[0])).at(-1)).toMatchObject({ event: "reviewer_set", namedUserId: null, actorUserId: w.cat2.userId, fromState: "in_review" });
    expect(await readTask(ctx(null).db, w.cat.tenantId, ids[1])).toMatchObject({ state: "in_review", reviewerId: w.rev2.userId });
    expect((await eventsOf(ids[1])).at(-1)).toMatchObject({ event: "submitted" });
  });

  it("puts a Cataloguer's group ruling in review, and a reviewer approves the group in one move", async () => {
    const ids = [await file(readingPayload(descs[0])), await file(readingPayload(descs[1]))];
    const out = await submitGroupRuling(ctx(w.cat2), { kind: "records.reading", groupKey: "g-1", ruling });
    expect(out).toMatchObject({ ok: true, inReview: ids, applied: [] });
    const again = await submitGroupRuling(ctx(w.rev), { kind: "records.reading", groupKey: "g-1", ruling });
    expect(again).toMatchObject({ ok: true, applied: [], leftOut: ids.map((taskId) => ({ taskId, reason: "in_review" })) });
    expect(await approveGroup(ctx(w.cat2), { kind: "records.reading", groupKey: "g-1" })).toMatchObject({ ok: true, applied: [], leftOut: ids.map((taskId) => ({ taskId, reason: "not_reviewer" })) });
    expect(await approveGroup(ctx(w.rev), { kind: "records.reading", groupKey: "g-1" })).toMatchObject({ ok: true, applied: ids });
    for (const id of ids) expect(await readTask(ctx(null).db, w.cat.tenantId, id)).toMatchObject({ state: "done", reviewOutcome: "approved", reviewerId: w.rev.userId });
  });

  it("sends a Reviewer's group ruling on a shared person to the stewards' pool", async () => {
    const e = (await createTestEntity({ entityCode: "ne-grp01", displayName: "Pedro Gove" })).id;
    const id = await file({ targets: [{ recordType: "entity", id: e, referenceCode: "ne-grp01", field: "display_name", currentValue: "Pedro Gove" }], groupKey: "g-3" });
    const out = await submitGroupRuling(ctx(w.rev), { kind: "authorities.reading", groupKey: "g-3", ruling });
    expect(out).toMatchObject({ ok: true, inReview: [id], applied: [] });
    expect(await readTask(ctx(null).db, w.cat.tenantId, id)).toMatchObject({ reviewerPool: "federation_stewards", stewardRequired: true });
  });

  it("ignores the reviewer stored on a shared person, and leaves out the workspace's own record they review", async () => {
    const e = (await createTestEntity({ entityCode: "ne-grp05", displayName: "Pedro Gove" })).id;
    const own = (await createTestEntity({ entityCode: "ne-grp06", displayName: "Pedro Gove" })).id;
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(w.cat.tenantId, own).run();
    const on = (id: string, referenceCode: string) => file({ targets: [{ recordType: "entity", id, referenceCode, field: "display_name", currentValue: "Pedro Gove" }], groupKey: "g-5" });
    const [shared, theirs] = [await on(e, "ne-grp05"), await on(own, "ne-grp06")];
    const store = (reviewerId: string) => env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id IN (?, ?)").bind(reviewerId, shared, theirs).run();
    await store(w.rev.userId);
    expect(await submitGroupRuling(ctx(w.rev), { kind: "authorities.reading", groupKey: "g-5", ruling })).toEqual({ ok: true, applied: [], inReview: [shared], leftOut: [{ taskId: theirs, reason: "your_review" }] });
    expect(await readTask(ctx(null).db, w.cat.tenantId, shared)).toMatchObject({ assigneeId: w.rev.userId, reviewerId: null, reviewerPool: "federation_stewards" });

    // A steward's ruling is applied at once, and names no reviewer but keeps none either.
    await env.DB.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL, reviewer_pool = NULL, steward_required = 0, review_required = NULL, result = NULL WHERE id = ?").bind(shared).run();
    await store(w.steward.userId);
    expect(await submitGroupRuling(ctx(w.steward), { kind: "authorities.reading", groupKey: "g-5", ruling })).toMatchObject({ applied: [shared], leftOut: [{ taskId: theirs, reason: "your_review" }] });
    expect(await readTask(ctx(null).db, w.cat.tenantId, shared)).toMatchObject({ state: "done", assigneeId: w.steward.userId, reviewerId: null });
    expect((await eventsOf(shared)).filter((x) => x.event === "reviewer_set").at(-1)).toMatchObject({ namedUserId: null });
  });

  it("clears another person stored as the reviewer of shared work a steward rules", async () => {
    const e = (await createTestEntity({ entityCode: "ne-grp07", displayName: "Pedro Gove" })).id;
    const id = await file({ targets: [{ recordType: "entity", id: e, referenceCode: "ne-grp07", field: "display_name", currentValue: "Pedro Gove" }], groupKey: "g-6" });
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id = ?").bind(w.rev.userId, id).run();
    expect(await submitGroupRuling(ctx(w.steward), { kind: "authorities.reading", groupKey: "g-6", ruling })).toMatchObject({ applied: [id] });
    expect(await readTask(ctx(null).db, w.cat.tenantId, id)).toMatchObject({ state: "done", assigneeId: w.steward.userId, reviewerId: null });
    expect((await eventsOf(id)).filter((x) => x.event === "reviewer_set")).toMatchObject([{ namedUserId: null }]);
  });

  it("refuses the whole move when one task's copy does not fit its query, and writes nothing", async () => {
    const e1 = (await createTestEntity({ entityCode: "ne-grp02", displayName: "Pedro Gove" })).id;
    const e2 = (await createTestEntity({ entityCode: "ne-grp03", displayName: "Pedro Gove" })).id;
    const nf = (e: string, code: string) => ({ targets: [{ recordType: "entity", id: e, referenceCode: code, field: "display_name", currentValue: "Pedro Gove" }], groupKey: "g-4" });
    const t1 = await file(nf(e1, "ne-grp02"), "name-form");
    const t2 = await file(nf(e2, "ne-grp03"), "name-form");
    const onlyFirst = { outcome: "name-form", form: "Pedro Jovel", variants: ["Pedro Gove"], appliesTo: [{ recordType: "entity", id: e1, field: "display_name" }] };
    expect(await submitGroupRuling(ctx(w.rev), { kind: "authorities.name-form", groupKey: "g-4", ruling: onlyFirst })).toEqual({ ok: false, reason: "invalid_result", taskIds: [t2] });
    expect([await state(t1), await state(t2)]).toEqual(["backlog", "backlog"]);
    const both = { ...onlyFirst, appliesTo: [{ recordType: "entity", id: e1, field: "display_name" }, { recordType: "entity", id: e2, field: "display_name" }] };
    expect(await submitGroupRuling(ctx(w.cat2), { kind: "authorities.name-form", groupKey: "g-4", ruling: both })).toMatchObject({ ok: true, inReview: [t1, t2] });
  });

  it("does not let a volunteer rule a group with a task in the backlog", async () => {
    const a = await file(readingPayload(descs[0]));
    const b = await file(readingPayload(descs[1]));
    await assign(a, w.vol);
    expect(await submitGroupRuling(ctx(w.vol), { kind: "records.reading", groupKey: "g-1", ruling })).toEqual({ ok: false, reason: "not_allowed", taskIds: [b] });
    expect(await state(a)).toBe("assigned");
  });

  it("refuses a kind without groups and a group with no open task", async () => {
    expect(await submitGroupRuling(ctx(w.rev), { kind: "cataloguing.description", groupKey: "g-1", ruling })).toEqual({ ok: false, reason: "no_group" });
    expect(await submitGroupRuling(ctx(w.rev), { kind: "records.reading", groupKey: "none", ruling })).toEqual({ ok: false, reason: "no_group" });
  });
});

// @version v0.12.0
