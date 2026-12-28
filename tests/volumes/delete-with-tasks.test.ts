/**
 * Tests — a volume with open tasks is not removed
 *
 * This suite pins the deletion paths of `app/lib/volumes.server.ts`
 * against workerd's D1 when a volume, or one of its entries, has an
 * open task:
 *
 *   - `deleteVolume` refuses with `volume_has_open_tasks` (409);
 *   - `removeVolumeFromProject` refuses with `volume_has_open_tasks`,
 *     whether it would delete the volume or only give it up to another
 *     project that holds it, and writes nothing;
 *   - a volume whose tasks are all closed is removed as before;
 *   - `forceDeleteVolume` withdraws the open tasks, by the program label
 *     `Fisqua (deletion)` with the note "Volume deleted", and deletes the
 *     volume; the tasks stay, closed.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { count, holdVolume, seedEntry, seedProject, seedVolume } from "../helpers/project-volumes";
import { db, giveTask } from "../helpers/task-envelope";
import { deleteVolume, forceDeleteVolume, removeVolumeFromProject } from "../../app/lib/volumes.server";

describe("removing a volume with open tasks", () => {
  let cat: string, projectId: string, other: string, volumeId: string, entryId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const owner = (await createTestUser()).id;
    cat = (await createTestUser()).id;
    projectId = await seedProject(owner);
    other = await seedProject(owner);
    volumeId = await seedVolume({ projectId });
    await holdVolume(projectId, volumeId, 10);
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  const status = async (taskId: string) =>
    (await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(taskId).first<{ state: string }>())!.state;

  it("deleteVolume refuses a volume with an open segmentation task", async () => {
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: volumeId }, { userId: cat });
    const err = await deleteVolume(db(), volumeId, T).catch((e) => e);
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(409);
    expect(await count("volumes", `id = '${volumeId}'`)).toBe(1);
  });

  it("removeVolumeFromProject refuses a volume one of whose entries has an open description task", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat });
    expect(await removeVolumeFromProject(db(), { tenantId: T, projectId, volumeId })).toEqual({ ok: false, reason: "volume_has_open_tasks" });
    expect(await count("volumes", `id = '${volumeId}'`)).toBe(1);
  });

  it("refuses to give the volume up to another holder while it has an open task", async () => {
    await holdVolume(other, volumeId, 20);
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: volumeId }, { userId: cat });
    expect(await removeVolumeFromProject(db(), { tenantId: T, projectId, volumeId })).toEqual({ ok: false, reason: "volume_has_open_tasks" });
    expect(await count("project_volumes", `volume_id = '${volumeId}'`)).toBe(2);
  });

  it("removes a volume whose tasks are all closed", async () => {
    const taskId = await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: volumeId }, { userId: cat });
    await env.DB.prepare("UPDATE tasks SET state = 'done', review_required = 0, closed_at = 1 WHERE id = ?").bind(taskId).run();
    expect(await removeVolumeFromProject(db(), { tenantId: T, projectId, volumeId })).toEqual({ ok: true, volumeDeleted: true });
    expect(await count("volumes", `id = '${volumeId}'`)).toBe(0);
  });

  it("forceDeleteVolume withdraws the open tasks and deletes the volume", async () => {
    const seg = await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: volumeId }, { userId: cat });
    const desc = await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat });
    await forceDeleteVolume(db(), volumeId, T);
    expect(await count("volumes", `id = '${volumeId}'`)).toBe(0);
    expect(await status(seg)).toBe("withdrawn");
    expect(await status(desc)).toBe("withdrawn");
    const ev = await env.DB.prepare("SELECT actor_label, note FROM task_events WHERE task_id = ? AND event = 'withdrawn'").bind(seg).first();
    expect(ev).toEqual({ actor_label: "Fisqua (deletion)", note: "Volume deleted" });
  });
});

// @version v0.12.0
