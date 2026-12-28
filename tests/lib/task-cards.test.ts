/**
 * Tests — the reads behind task cards
 *
 * This suite pins `taskCards` and `cardsForTasks`: each card carries
 * its kind's label key, the record's label (a volume's name; an entry's
 * title, else its type and first page), the code of the volume the task
 * covers, its doer and reviewer, the days the task has been in its
 * current state and the link to its subject. Days in the state count
 * from the latest event that moved the task into it, so naming a
 * reviewer or reassigning a sent-back task does not reset them. The
 * oldest in their state come first; tasks on entries of one volume that
 * entered it at the same moment are in page order. Labels
 * are read once per kind, not once per card. A person who does not see
 * every task of a workspace sees those of their projects and their own;
 * a card on another workspace links to that workspace's address.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { holdVolume, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { recordingD1 } from "../helpers/recording-d1";
import { cardsForTasks, taskCards, type CardScope } from "../../app/lib/tasks/board.server";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

async function seedEntryRow(volumeId: string, position: number, over: { title?: string; type?: string; startPage?: number } = {}) {
  const id = crypto.randomUUID();
  await run(
    "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, type, title, description_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'unassigned', 1, 1)",
    id, T, volumeId, position, over.startPage ?? 1, over.type ?? null, over.title ?? null,
  );
  return id;
}

async function event(taskId: string, ev: string, from: string | null, to: string, at: number) {
  await run(
    "INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at) VALUES (?, ?, ?, NULL, 'test', NULL, ?, ?, ?, NULL, ?)",
    crypto.randomUUID(), taskId, ev, from, to, ev === "sent_back" ? "Revisar fechas" : null, at,
  );
}

async function covers(taskId: string, volumeId: string) {
  await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'read')", taskId, volumeId);
}

describe("task cards", () => {
  let lead: string, doer: string, rev: string, outsider: string, projectId: string, otherProject: string;
  let volA: string, volB: string, entryTitled: string, entryUntitled: string;
  let segTask: string, descTitled: string, descUntitled: string, otherTask: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    lead = (await createTestUser({ name: "Lead" })).id;
    doer = (await createTestUser({ name: "Doer" })).id;
    rev = (await createTestUser({ name: "Rev" })).id;
    outsider = (await createTestUser({ name: "Outsider" })).id;
    projectId = await seedProject(lead);
    otherProject = await seedProject(outsider);
    await seedMember(projectId, lead, "lead");
    await seedMember(projectId, doer, "cataloguer");
    await seedMember(otherProject, outsider, "cataloguer");
    volA = await seedVolume({ projectId, referenceCode: "co-test-001", status: "in_progress" });
    volB = await seedVolume({ projectId: otherProject, referenceCode: "co-test-002", status: "approved" });
    await holdVolume(projectId, volA, 1);
    await holdVolume(otherProject, volB, 1);
    await run("UPDATE volumes SET name = 'Protocolo 1' WHERE id = ?", volA);
    entryTitled = await seedEntryRow(volA, 0, { title: "Venta de tierras", type: "item", startPage: 3 });
    entryUntitled = await seedEntryRow(volA, 1, { type: "item", startPage: 9 });

    segTask = await seedTaskRow({ projectId, originUserId: lead, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volA, assigneeId: doer, state: "in_progress" });
    await covers(segTask, volA);
    await event(segTask, "filed", null, "backlog", NOW - 10 * DAY);
    await event(segTask, "assigned", "backlog", "assigned", NOW - 9 * DAY);
    await event(segTask, "started", "assigned", "in_progress", NOW - 6 * DAY);
    // Naming a reviewer later does not change the state.
    await event(segTask, "reviewer_set", "in_progress", "in_progress", NOW - 1 * DAY);
    await run("UPDATE tasks SET reviewer_id = ? WHERE id = ?", rev, segTask);

    descTitled = await seedTaskRow({ projectId, originUserId: lead, kind: "cataloguing.description", subjectType: "entry", subjectId: entryTitled, assigneeId: doer, state: "sent_back", reviewOutcome: "sent_back", reviewRequired: true });
    await covers(descTitled, volA);
    await event(descTitled, "sent_back", "in_review", "sent_back", NOW - 4 * DAY);
    // Reassigning a sent-back task keeps it sent back.
    await event(descTitled, "assigned", "sent_back", "sent_back", NOW - 2 * DAY);

    descUntitled = await seedTaskRow({ projectId, originUserId: lead, kind: "cataloguing.description", subjectType: "entry", subjectId: entryUntitled });
    await covers(descUntitled, volA);
    await event(descUntitled, "filed", null, "backlog", NOW - 3 * 60 * 60 * 1000);

    otherTask = await seedTaskRow({ projectId: otherProject, originUserId: outsider, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volB });
    await covers(otherTask, volB);
  });

  const scope = (userId: string, seesAll = false, over: Partial<CardScope["workspaces"][number]> = {}): CardScope => ({
    userId,
    workspaces: [{ id: T, slug: "neogranadina", name: "Neogranadina", origin: "https://neogranadina.fisqua.test", current: true, seesAll, ...over }],
  });

  it("carries labels, volume codes, people and days in the current state", async () => {
    const cards = await taskCards(drizzle(env.DB), scope(lead), { states: ["backlog", "in_progress", "sent_back"] }, { now: NOW });
    const byId = new Map(cards.map((c) => [c.task.id, c]));
    const seg = byId.get(segTask)!;
    expect(seg.kindLabelKey).toBe("work:kind.cataloguing.segmentation");
    expect(seg.record).toEqual({ label: "Protocolo 1", type: null, page: null });
    expect(seg.volumeCode).toBe("co-test-001");
    expect(seg.assignee?.name).toBe("Doer");
    expect(seg.reviewer).toMatchObject({ id: rev, name: "Rev" });
    expect(seg.daysInState).toBe(6);
    expect(seg.href).toBe(`/projects/${projectId}/volumes/${volA}`);

    const titled = byId.get(descTitled)!;
    expect(titled.record).toEqual({ label: "Venta de tierras", type: "item", page: 3 });
    expect(titled.volumeCode).toBe("co-test-001");
    expect(titled.daysInState).toBe(4);
    expect(titled.href).toBe(`/projects/${projectId}/describe/${entryTitled}`);

    const untitled = byId.get(descUntitled)!;
    expect(untitled.record).toEqual({ label: null, type: "item", page: 9 });
    expect(untitled.assignee).toBeNull();
    expect(untitled.reviewer).toBeNull();
    expect(untitled.daysInState).toBe(0);
  });

  it("shows a person the tasks of their projects only, and every task to someone who sees all", async () => {
    const mine = await taskCards(drizzle(env.DB), scope(lead), { states: ["backlog"] }, { now: NOW });
    expect(mine.map((c) => c.task.id)).toEqual([descUntitled]);
    const all = await taskCards(drizzle(env.DB), scope(lead, true), { states: ["backlog"] }, { now: NOW });
    expect(all.map((c) => c.task.id).sort()).toEqual([descUntitled, otherTask].sort());
    const doerOnly = await taskCards(drizzle(env.DB), scope(rev), { states: ["in_progress"] }, { now: NOW });
    expect(doerOnly.map((c) => c.task.id)).toEqual([segTask]);
  });

  it("filters by project, kind and assignee", async () => {
    const db = drizzle(env.DB);
    const s = scope(lead, true);
    expect((await taskCards(db, s, { projectId: otherProject }, { now: NOW })).map((c) => c.task.id)).toEqual([otherTask]);
    expect((await taskCards(db, s, { kind: "cataloguing.description" }, { now: NOW })).map((c) => c.task.id).sort()).toEqual([descTitled, descUntitled].sort());
    expect((await taskCards(db, s, { assigneeId: doer }, { now: NOW })).map((c) => c.task.id).sort()).toEqual([segTask, descTitled].sort());
  });

  it("orders the oldest in their state first", async () => {
    const cards = await taskCards(drizzle(env.DB), scope(lead), { states: ["backlog", "in_progress", "sent_back"] }, { now: NOW });
    expect(cards.map((c) => c.task.id)).toEqual([segTask, descTitled, descUntitled]);
  });

  it("puts tasks of one volume that entered their state together in page order", async () => {
    const pages = [40, 7, 113, 9];
    const at = NOW - DAY;
    const made: Array<{ id: string; page: number }> = [];
    for (const [i, page] of pages.entries()) {
      const entry = await seedEntryRow(volA, 10 + i, { startPage: page });
      const id = await seedTaskRow({ projectId, originUserId: lead, kind: "cataloguing.description", subjectType: "entry", subjectId: entry, assigneeId: doer, state: "assigned" });
      await covers(id, volA);
      await event(id, "assigned", "backlog", "assigned", at);
      made.push({ id, page });
    }
    const older = await seedTaskRow({ projectId, originUserId: lead, kind: "cataloguing.description", subjectType: "entry", subjectId: await seedEntryRow(volA, 20, { startPage: 200 }), assigneeId: doer, state: "assigned" });
    await covers(older, volA);
    await event(older, "assigned", "backlog", "assigned", at - 1);
    const cards = await taskCards(drizzle(env.DB), scope(doer), { assigneeId: doer, states: ["assigned"] }, { now: NOW });
    expect(cards.map((c) => c.task.id)).toEqual([older, ...made.sort((a, b) => a.page - b.page).map((m) => m.id)]);
  });

  it("reads labels once per kind, not once per card", async () => {
    const rec = recordingD1();
    const cards = await taskCards(drizzle(rec.db), scope(lead, true), {}, { now: NOW });
    expect(cards).toHaveLength(4);
    const entryReads = rec.statements.filter((s) => /from "entries"/i.test(s.sql));
    const volumeReads = rec.statements.filter((s) => /from "volumes"/i.test(s.sql));
    expect(entryReads).toHaveLength(1);
    // One for segmentation's labels, one for the volume codes.
    expect(volumeReads).toHaveLength(2);
    expect(rec.statements.length).toBeLessThanOrEqual(8);
  });

  it("links a card on another workspace to that workspace's address", async () => {
    const cards = await taskCards(drizzle(env.DB), scope(lead, false, { current: false }), { states: ["in_progress"] }, { now: NOW });
    expect(cards[0].href).toBe(`https://neogranadina.fisqua.test/projects/${projectId}/volumes/${volA}`);
  });

  it("falls back to the volume's current home project, not the task's former one", async () => {
    const home = await seedProject(outsider);
    const done = await seedTaskRow({ projectId, originUserId: lead, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volA, assigneeId: doer, state: "done", reviewRequired: false, closedAt: 1 });
    await covers(done, volA);
    // The filing project gives the volume up; another project now holds it.
    await run("DELETE FROM project_volumes WHERE project_id = ? AND volume_id = ?", projectId, volA);
    await holdVolume(home, volA, 2);
    await run("UPDATE volumes SET project_id = ? WHERE id = ?", home, volA);
    const admin = (await createTestUser({ name: "Admin" })).id;
    const cards = await taskCards(drizzle(env.DB), scope(admin, true), { states: ["done"] }, { now: NOW });
    expect(cards.map((c) => c.href)).toEqual([`/projects/${home}/volumes/${volA}`]);
  });

  it("reads the board of someone who reaches very many workspaces, with very many volumes in a column", async () => {
    const reach = (seesAll: boolean): CardScope => ({
      userId: doer,
      workspaces: Array.from({ length: 40 }, (_, i) => ({ id: i === 0 ? T : `t-none-${i}`, slug: `w${i}`, name: `W${i}`, origin: "", current: i === 0, seesAll: seesAll || (i > 0 && i % 2 === 0) })),
    });
    for (let i = 0; i < 95; i += 1) {
      const volumeId = await seedVolume({ projectId, referenceCode: `co-many-${i}` });
      await holdVolume(projectId, volumeId, 1);
      await covers(await seedTaskRow({ projectId, originUserId: lead, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, state: "backlog" }), volumeId);
    }
    const db = drizzle(env.DB);
    expect((await taskCards(db, reach(true), { states: ["backlog"] }, { now: NOW })).filter((c) => c.volumeCode?.startsWith("co-many-"))).toHaveLength(95);
    // Not every task: only those of the projects they belong to.
    const own = await taskCards(db, reach(false), {}, { now: NOW });
    expect(own.filter((c) => c.volumeCode?.startsWith("co-many-"))).toHaveLength(95);
    expect(own.map((c) => c.task.id)).not.toContain(otherTask);
  }, 30_000);

  it("decorates tasks read elsewhere", async () => {
    const row = (await env.DB.prepare("SELECT id FROM tasks WHERE id = ?").bind(descTitled).first<{ id: string }>())!;
    const { tasks } = await import("../../app/db/schema");
    const { eq } = await import("drizzle-orm");
    const db = drizzle(env.DB);
    const t = (await db.select().from(tasks).where(eq(tasks.id, row.id)).get())!;
    const cards = await cardsForTasks(db, scope(lead), [t], { now: NOW });
    expect(cards[0]).toMatchObject({ record: { label: "Venta de tierras" }, daysInState: 4, volumeCode: "co-test-001" });
  });
});

// @version v0.12.0
