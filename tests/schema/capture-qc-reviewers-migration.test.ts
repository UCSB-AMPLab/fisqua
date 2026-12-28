/**
 * Tests — migration 0159: capture QC reviewers become task doers
 *
 * This suite delivers six volumes over the link, gives each a reviewer
 * row in `capture_qc_reviewers`, and runs migration 0159's statements
 * (`drizzle/0159_capture_qc_reviewers_to_tasks.sql`) against the test
 * database. Five rows stand for the five assignments production holds,
 * one workspace's, each on a registered delivery: two with decisions,
 * two without, and one whose delivery already has a review in the
 * backlog. The sixth has no registered delivery. It pins:
 *
 *   - each of the five rows becomes exactly one review of its volume's
 *     current delivery, given to the same person by whoever assigned the
 *     row, at the row's time;
 *   - a volume with decisions gets a review in progress, covering the
 *     delivery and the volume, with the filed, assigned and started
 *     events; its id names the workspace and the delivery, since a
 *     delivery id is unique only within a workspace;
 *   - a volume with no decision gets an assigned review;
 *   - a volume whose delivery already has a review in the backlog has
 *     that review given to the reviewer, and no second one;
 *   - a volume with no registered delivery gets nothing;
 *   - the workspace's standing capture project is made once, by the
 *     program's user, with no Lead;
 *   - each reviewer is a person of their volume's review afterwards, and
 *     nobody else is.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { captureWorld, currentDelivery, deliver, manifest, rows, volume, writeSet } from "../helpers/capture-world";
import { fileQcTask } from "../../app/lib/capture/qc-tasks.server";
import { isQcPersonOf } from "../../app/lib/capture/qc-people.server";
import { PROGRAM_USER_ID } from "../../app/lib/program-user";

const M = "0159_capture_qc_reviewers_to_tasks.sql";
const CODES = ["co-test-001", "co-test-002", "co-test-003", "co-test-004", "co-test-005", "co-test-006"];
/** The five rows production holds: each on a registered delivery. */
const FIVE = CODES.slice(0, 5);

describe("migration 0159", () => {
  const vol: Record<string, string> = {};
  const people: Record<string, string> = {};
  let assigner: string;

  beforeAll(async () => {
    await applyMigrations();
    expect(migrationNames()).toContain(M);
    const world = await captureWorld(CODES);
    assigner = world.admin.id;
    for (const [i, code] of CODES.entries()) {
      vol[code] = (await deliver(world, manifest([volume(code)]))).volumeId;
      people[code] = (await world.person({ name: `Test Reviewer ${i + 1}` })).id;
      await env.DB.prepare(
        "INSERT INTO capture_qc_reviewers (tenant_id, pipeline_volume_id, reviewer_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(T, vol[code], people[code], assigner, 1_800_000_000_000 + i)
        .run();
    }
    await writeSet(world, vol["co-test-001"], [{ captuaRecordId: 11, decision: "approved" }]);
    await writeSet(world, vol["co-test-004"], [{ captuaRecordId: 12, decision: "rejected", reason: "blur", side: "left" }]);
    expect((await fileQcTask(drizzle(env.DB), world.tenant, await currentDelivery(vol["co-test-003"]), world.clock.now)).ok).toBe(true);
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'refused' WHERE pipeline_volume_id = ?").bind(vol["co-test-006"]).run();
    await env.DB.batch(migrationBatch(M));
  });

  const taskOf = async (code: string) =>
    rows(
      "SELECT k.* FROM tasks k JOIN capture_deliveries d ON d.id = k.subject_id WHERE k.kind = 'capture.qc' AND d.pipeline_volume_id = ?",
      vol[code],
    );

  it("gives a volume with decisions a review in progress, covering the delivery and the volume", async () => {
    const [task, ...more] = await taskOf("co-test-001");
    expect(more).toEqual([]);
    const deliveryId = await currentDelivery(vol["co-test-001"]);
    expect(task).toMatchObject({
      id: `capture-qc-${T}-${deliveryId}`,
      state: "in_progress",
      assignee_id: people["co-test-001"],
      assigned_by: assigner,
      origin_kind: "program",
      origin_label: "Fisqua (bot)",
    });
    expect(await rows("SELECT record_type, record_id, access FROM task_records WHERE task_id = ? ORDER BY record_type", task.id)).toEqual([
      { record_type: "capture-delivery", record_id: deliveryId, access: "work" },
      { record_type: "pipeline-volume", record_id: vol["co-test-001"], access: "work" },
    ]);
    expect((await rows("SELECT event FROM task_events WHERE task_id = ? ORDER BY event", task.id)).map((e) => e.event)).toEqual([
      "assigned",
      "filed",
      "started",
    ]);
  });

  it("gives a volume with no decision an assigned review", async () => {
    expect(await taskOf("co-test-002")).toEqual([expect.objectContaining({ state: "assigned", assignee_id: people["co-test-002"] })]);
  });

  it("gives a review already in the backlog to the reviewer, and files no second one", async () => {
    const tasks = await taskOf("co-test-003");
    expect(tasks).toEqual([expect.objectContaining({ state: "assigned", assignee_id: people["co-test-003"], assigned_by: assigner })]);
    expect(tasks[0].id).not.toMatch(/^capture-qc-/);
    expect((await rows("SELECT event FROM task_events WHERE task_id = ? ORDER BY event", tasks[0].id)).map((e) => e.event)).toEqual([
      "assigned",
      "filed",
    ]);
  });

  it("gives nothing to a volume with no registered delivery", async () => {
    expect(await taskOf("co-test-006")).toEqual([]);
  });

  it("turns each of the five rows into one review of its current delivery, for the same person, at the row's time", async () => {
    const expected: Record<string, string> = {
      "co-test-001": "in_progress",
      "co-test-002": "assigned",
      "co-test-003": "assigned",
      "co-test-004": "in_progress",
      "co-test-005": "assigned",
    };
    for (const [i, code] of FIVE.entries()) {
      const tasks = await taskOf(code);
      expect(tasks, code).toHaveLength(1);
      expect(tasks[0], code).toMatchObject({
        subject_type: "delivery",
        subject_id: await currentDelivery(vol[code]),
        state: expected[code],
        assignee_id: people[code],
        assigned_by: assigner,
        assigned_at: 1_800_000_000_000 + i,
      });
    }
    expect(await rows("SELECT COUNT(*) AS n FROM tasks WHERE kind = 'capture.qc' AND assignee_id IS NOT NULL")).toEqual([{ n: 5 }]);
  });

  it("makes the standing capture project once, by the program's user, with no Lead", async () => {
    const projects = await rows("SELECT id, name, created_by FROM projects WHERE settings = '{\"standing\":\"capture\"}'");
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ created_by: PROGRAM_USER_ID });
    expect(projects[0].name).toMatch(/^Captur(a|e): /);
    expect(await rows("SELECT * FROM project_members WHERE project_id = ?", projects[0].id)).toEqual([]);
  });

  it("makes each reviewer a person of their own volume's review, and of no other", async () => {
    const db = drizzle(env.DB);
    for (const code of FIVE) {
      for (const other of CODES) {
        expect(await isQcPersonOf(db, T, vol[other], people[code]), `${code} on ${other}`).toBe(other === code);
      }
    }
    expect(await isQcPersonOf(db, T, vol["co-test-006"], people["co-test-006"])).toBe(false);
  });
});

// @version v0.12.0
