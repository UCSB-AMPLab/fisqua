/**
 * Tests — journal rows carry the task
 *
 * This suite pins that the three journal composers in
 * `app/lib/stewardship.server.ts` write `changelog.task_id` and
 * `changelog.reviewed_by` when they are given them and NULL when they
 * are not, and that `journalFor` turns a task's journal facts into the
 * fields a hook spreads into any composer, so a kind names neither
 * column by hand.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:test";
import { eq, sql } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, seedOperatorUser, OPERATOR_TEST_USER_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import {
  composeJournalEntry,
  composeStoredLinkJournal,
  composeGuardedJournalEntry,
  journalFor,
} from "../../app/lib/stewardship.server";

const db = () => drizzle(env.DB, { schema });

describe("journal rows carry the task", () => {
  const userId = OPERATOR_TEST_USER_ID;
  let reviewerId: string;
  let descId: string;
  let entityId: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
    reviewerId = (await createTestUser({ email: "reviewer-taskid@example.test" })).id;
    const repo = await createTestRepository();
    descId = (await createTestDescription({ repositoryId: repo.id })).id;
    entityId = (await createTestEntity({ entityCode: "ne-tk0001" })).id;
  });

  const journalRows = (recordId: string) =>
    db().select().from(schema.changelog).where(eq(schema.changelog.recordId, recordId)).all();
  const p = () => ({
    recordId: descId,
    recordType: "description",
    userId,
    kind: "update" as const,
    diff: { title: { old: "A", new: "B" } },
    now: 1000,
  });

  it("composeJournalEntry writes the task id and reviewer it is given, and NULL without them", async () => {
    await db().batch([composeJournalEntry(db(), { ...p(), taskId: "t-1", reviewedBy: reviewerId }), composeJournalEntry(db(), p())]);
    const pairs = (await journalRows(descId)).map((r) => [r.taskId, r.reviewedBy]);
    expect(pairs).toHaveLength(2);
    expect(pairs).toEqual(expect.arrayContaining([["t-1", reviewerId], [null, null]]));
  });

  it("composeStoredLinkJournal carries the task id and reviewer onto every row it writes", async () => {
    const secondEntityId = (await createTestEntity({ entityCode: "ne-tk0002" })).id;
    for (const [id, e, sequence] of [["de-1", entityId, 1], ["de-2", secondEntityId, 2]] as const) {
      await db().insert(schema.descriptionEntities).values({ id, descriptionId: descId, entityId: e, role: "creator", sequence, createdAt: 900 });
    }
    await db().batch([
      composeStoredLinkJournal(db(), {
        junction: "entity",
        where: eq(schema.descriptionEntities.descriptionId, descId),
        kind: "unlink",
        userId,
        now: 1000,
        taskId: "t-1",
        reviewedBy: reviewerId,
      }),
    ]);
    expect((await journalRows(descId)).map((r) => [r.taskId, r.reviewedBy])).toEqual([
      ["t-1", reviewerId],
      ["t-1", reviewerId],
    ]);
  });

  it("composeStoredLinkJournal writes NULL for both without them", async () => {
    await db().insert(schema.descriptionEntities).values({ id: "de-1", descriptionId: descId, entityId, role: "creator", sequence: 1, createdAt: 900 });
    await db().batch([composeStoredLinkJournal(db(), { junction: "entity", where: eq(schema.descriptionEntities.id, "de-1"), kind: "link", userId, now: 1000 })]);
    expect((await journalRows(descId)).map((r) => [r.taskId, r.reviewedBy])).toEqual([[null, null]]);
  });

  it("composeGuardedJournalEntry carries the task id and reviewer when the guard holds", async () => {
    const guard = sql`EXISTS (SELECT 1 FROM ${schema.descriptions} WHERE ${eq(schema.descriptions.id, descId)})`;
    await db().batch([
      composeGuardedJournalEntry(db(), { ...p(), id: "g-1", taskId: "t-1", reviewedBy: null }, guard),
      composeGuardedJournalEntry(db(), { ...p(), id: "g-2", taskId: "t-2", reviewedBy: reviewerId }, guard),
    ]);
    const rows = await journalRows(descId);
    expect(rows.map((r) => [r.id, r.taskId, r.reviewedBy]).sort()).toEqual([
      ["g-1", "t-1", null],
      ["g-2", "t-2", reviewerId],
    ]);
  });

  it("journalFor gives userId, taskId, reviewedBy and now that both composers accept", async () => {
    const fields = journalFor({ taskId: "t-1", userId, reviewedBy: reviewerId, now: 9 });
    expect(fields).toEqual({ taskId: "t-1", userId, reviewedBy: reviewerId, now: 9 });
    await db().insert(schema.descriptionEntities).values({ id: "de-1", descriptionId: descId, entityId, role: "creator", sequence: 1, createdAt: 900 });
    await db().batch([
      composeJournalEntry(db(), { ...p(), ...fields }),
      composeStoredLinkJournal(db(), { junction: "entity", where: eq(schema.descriptionEntities.id, "de-1"), kind: "link", ...fields }),
    ]);
    for (const row of await journalRows(descId)) expect(row).toMatchObject({ taskId: "t-1", userId, reviewedBy: reviewerId, createdAt: 9 });
  });
});

// @version v0.10.0
