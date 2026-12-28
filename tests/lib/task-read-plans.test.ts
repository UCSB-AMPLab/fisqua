/**
 * Tests — tasks looked up by id are read by id
 *
 * This suite takes the statements `cardsForTasks` and `openableTasks`
 * run for a full batch of tasks, of every kind a record's history or a
 * volume's list can link, and reads the plan SQLite makes for each. No
 * statistics are collected here, as none may be counted on in
 * production, and without them SQLite can take the index of the
 * workspace instead of the ids it is given, and read every task the
 * workspace has. The suite pins that no table is read through its
 * workspace alone, and that each read of the tasks is by their ids,
 * or by the entries they are on.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestEntity } from "../helpers/entities";
import { holdVolume, seedEntry, seedProject, seedVolume } from "../helpers/project-volumes";
import { recordingD1, type RecordedStatement } from "../helpers/recording-d1";
import { seedTaskRow } from "../helpers/task-envelope";
import { insertRow } from "../helpers/media-pipeline";
import { grantContext, tenantContext, userContext } from "../../app/context";
import { cardsForTasks } from "../../app/lib/tasks/board.server";
import { openableTasks } from "../../app/lib/tasks/open.server";

/** The ids bound in one read (`READ_CHUNK`). */
const BATCH = 90;

const plansOf = async (statements: RecordedStatement[]) => {
  const out: { sql: string; lines: string[] }[] = [];
  for (const s of statements) {
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...Array(s.binds).fill(null)).all<{ detail: string }>();
    out.push({ sql: s.sql, lines: plan.results.map((p) => p.detail) });
  }
  return out;
};

describe("the reads of tasks chosen by their ids", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDatabase);

  it("go through the ids, for a full batch of them", async () => {
    const row = await createTestUser({ name: "Admin", isAdmin: true });
    const user = makeUserContext({ id: row.id, email: row.email, standing: "reviewer", isAdmin: true });
    const projectId = await seedProject(user.id);
    const volumeId = await seedVolume({ projectId });
    await holdVolume(projectId, volumeId, 1);
    const entryId = await seedEntry(volumeId, 0);
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001" });
    await createTestEntity({ id: "ent-b", entityCode: "ne-b00001" });
    const kinds = [
      { kind: "authorities.split", subjectType: "entity", subjectId: "ent-a" },
      { kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: "ent-a|ent-b" },
      { kind: "authorities.proposal", subjectType: "proposal" },
      { kind: "authorities.heading", subjectType: "heading" },
      { kind: "records.reading", subjectType: "description" },
      { kind: "cataloguing.promotion", subjectType: "volume", subjectId: volumeId },
      { kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId },
      { kind: "cataloguing.description", subjectType: "entry", subjectId: entryId },
    ];
    const chosen: { id: string; tenantId: string }[] = [];
    for (let i = 0; i < BATCH; i += 1) {
      const kind = kinds[i % kinds.length];
      const id = await seedTaskRow({ projectId, originUserId: user.id, state: "withdrawn", closedAt: 1, ...kind });
      if (kind.subjectId === volumeId || kind.subjectId === entryId) await insertRow("task_records", { task_id: id, record_type: "volume", record_id: volumeId, access: "work" });
      chosen.push({ id, tenantId: T });
    }
    const tenant = makeTenantContext({ id: T, authoritiesEnabled: true });
    const scope = { userId: user.id, workspaces: [{ id: T, slug: tenant.slug, name: tenant.name, origin: "", current: true, seesAll: true }] };

    const cardReads = recordingD1();
    const cards = await cardsForTasks(drizzle(cardReads.db), scope, chosen, { now: 1 });
    expect(cards).toHaveLength(BATCH);
    const openReads = recordingD1();
    const values = new Map<unknown, unknown>([[userContext, user], [tenantContext, tenant], [grantContext, null]]);
    const open = await openableTasks(drizzle(openReads.db), { get: (key) => values.get(key) }, cards);
    // Each kind's reads ran: those with their records there open.
    expect(new Set(cards.filter((c) => open.has(c.task.id)).map((c) => c.task.kind))).toEqual(
      new Set(["authorities.split", "authorities.duplicate-pair", "cataloguing.promotion", "cataloguing.segmentation", "cataloguing.description"]),
    );

    for (const statements of [cardReads.statements, openReads.statements]) {
      const plans = await plansOf(statements);
      // The person's own standing is read from the federation's projects, whatever the tasks.
      expect(plans.filter((p) => p.lines.some((l) => /\(tenant_id=\?\)|SCAN (?!json_each|CONSTANT|projects)/.test(l)))).toEqual([]);
      const ofTasks = plans.filter((p) => /from "tasks"/i.test(p.sql));
      expect(ofTasks.length).toBeGreaterThan(0);
      for (const p of ofTasks) expect(p.lines).toContainEqual(expect.stringMatching(/^SEARCH tasks USING INDEX (sqlite_autoindex_tasks_1 \(id=\?\)|tasks_subject_idx \(subject_type=\? AND subject_id=\?\))/));
    }
  });
});

// @version v0.12.0
