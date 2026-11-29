/**
 * Tests — stewardship journal and run-envelope helpers
 *
 * This suite pins the helpers in `app/lib/stewardship.server.ts` that
 * journalled writes compose their rows with:
 *
 *   - the per-kind diff shapers (pure): createSnapshotDiff,
 *     deleteSnapshotDiff, linkDiff, unlinkDiff — asserting the payload
 *     each kind of journal row carries;
 *   - batch atomicity: a mutation and its journal row, composed into
 *     one `db.batch([...])`, land together or not at all;
 *   - DB-level immutability: the migration-0063 RAISE(ABORT) triggers
 *     reject UPDATE and DELETE on a journal row (the harness installs
 *     the production triggers);
 *   - run minting: composeRunInsert validates a non-empty message at
 *     the helper level (not only the DB CHECK) and mints a `pending`
 *     run row;
 *   - the stored-row composers: `composeStoredLinkJournal` writes one
 *     `link` or `unlink` row per matching junction row, its diff the
 *     stored row as `linkDiff` shapes a `select()` row, `attributes`
 *     kept as the stored JSON text; `composeGuardedJournalEntry` writes
 *     its row only when the guard holds;
 *   - `composeMatchedRecordJournal` writes one `update` row per record a
 *     condition matches, each under its own id, read from the record's
 *     own table; `storedRowOf` gives the row an insert stores, defaults
 *     and NULLs included.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import {
  applyMigrations,
  cleanDatabase,
  seedOperatorUser,
  OPERATOR_TEST_USER_ID,
  DEFAULT_TEST_TENANT_ID,
  DEFAULT_TEST_FEDERATION_ID,
} from "../helpers/db";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import {
  composeJournalEntry,
  composeRunInsert,
  createSnapshotDiff,
  deleteSnapshotDiff,
  linkDiff,
  unlinkDiff,
  computeDiff,
  StewardshipRunValidationError,
  composeStoredLinkJournal,
  composeGuardedJournalEntry,
  composeMatchedRecordJournal,
  storedRowOf,
} from "../../app/lib/stewardship.server";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { sql } from "drizzle-orm";

const db = () => drizzle(env.DB, { schema });

// ---------------------------------------------------------------------------
// Diff shapers (pure — no DB)
// ---------------------------------------------------------------------------

describe("stewardship diff shapers", () => {
  it("createSnapshotDiff wraps every field as { old: null, new }", () => {
    const diff = createSnapshotDiff({ title: "Fondo A", position: 3, notes: null });
    expect(diff).toEqual({
      title: { old: null, new: "Fondo A" },
      position: { old: null, new: 3 },
      notes: { old: null, new: null },
    });
  });

  it("deleteSnapshotDiff wraps every field as { old, new: null }", () => {
    const diff = deleteSnapshotDiff({ title: "Fondo A", position: 3, notes: null });
    expect(diff).toEqual({
      title: { old: "Fondo A", new: null },
      position: { old: 3, new: null },
      notes: { old: null, new: null },
    });
  });

  it("createSnapshotDiff of an empty row is an empty diff", () => {
    expect(createSnapshotDiff({})).toEqual({});
  });

  it("linkDiff returns the junction row's content verbatim (copy, not reference)", () => {
    const junction = {
      id: "de-1",
      descriptionId: "desc-1",
      entityId: "ent-1",
      role: "author",
      roleNote: null,
      sequence: 0,
    };
    const diff = linkDiff(junction);
    expect(diff).toEqual(junction);
    // A copy: mutating the source must not change the shaped diff.
    junction.role = "subject";
    expect((diff as { role: string }).role).toBe("author");
  });

  it("unlinkDiff returns the removed junction row's full content", () => {
    const junction = {
      id: "dp-9",
      descriptionId: "desc-1",
      placeId: "place-2",
      role: "creation",
      roleNote: "verbatim",
    };
    expect(unlinkDiff(junction)).toEqual(junction);
  });

  it("computeDiff (re-exported) drives the 'update' payload - changed fields only", () => {
    const diff = computeDiff(
      { title: "old", scopeContent: "same" },
      { title: "new", scopeContent: "same" },
    );
    expect(diff).toEqual({ title: { old: "old", new: "new" } });
  });
});

// ---------------------------------------------------------------------------
// Run minting — validation (pure)
// ---------------------------------------------------------------------------

describe("composeRunInsert - message validation", () => {
  it("rejects an empty message before touching the DB", () => {
    expect(() =>
      composeRunInsert(db(), {
        tenantId: DEFAULT_TEST_TENANT_ID,
        kind: "import",
        message: "",
        userId: OPERATOR_TEST_USER_ID,
      }),
    ).toThrow(StewardshipRunValidationError);
  });

  it("rejects a whitespace-only message", () => {
    expect(() =>
      composeRunInsert(db(), {
        tenantId: DEFAULT_TEST_TENANT_ID,
        kind: "revert",
        message: "   \t\n  ",
        userId: OPERATOR_TEST_USER_ID,
      }),
    ).toThrow(StewardshipRunValidationError);
  });

  it("accepts a non-empty message and returns a fresh id", () => {
    const a = composeRunInsert(db(), {
      tenantId: DEFAULT_TEST_TENANT_ID,
      kind: "import",
      message: "SBMAL master catalogue, batch 1",
      userId: OPERATOR_TEST_USER_ID,
    });
    const b = composeRunInsert(db(), {
      tenantId: DEFAULT_TEST_TENANT_ID,
      kind: "import",
      message: "SBMAL master catalogue, batch 1",
      userId: OPERATOR_TEST_USER_ID,
    });
    expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.id).not.toBe(b.id);
  });
});

// ---------------------------------------------------------------------------
// Journal composition — batch atomicity (DB)
// ---------------------------------------------------------------------------

describe("composeJournalEntry - batch atomicity", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
  });

  async function seedDescription() {
    const repo = await createTestRepository();
    const desc = await createTestDescription({
      repositoryId: repo.id,
      title: "Original title",
    });
    return desc;
  }

  it("mutation + journal row commit together in one db.batch", async () => {
    const desc = await seedDescription();
    const now = Date.now();

    await db().batch([
      db()
        .update(schema.descriptions)
        .set({ title: "Edited title", updatedAt: now })
        .where(eq(schema.descriptions.id, desc.id)),
      composeJournalEntry(db(), {
        recordId: desc.id,
        recordType: "description",
        userId: OPERATOR_TEST_USER_ID,
        kind: "update",
        diff: computeDiff({ title: "Original title" }, { title: "Edited title" })!,
        note: "fixing a typo",
        now,
      }),
    ]);

    const row = await db()
      .select()
      .from(schema.descriptions)
      .where(eq(schema.descriptions.id, desc.id))
      .get();
    expect(row!.title).toBe("Edited title");

    const journal = await db()
      .select()
      .from(schema.changelog)
      .where(eq(schema.changelog.recordId, desc.id))
      .all();
    expect(journal).toHaveLength(1);
    expect(journal[0].kind).toBe("update");
    expect(journal[0].note).toBe("fixing a typo");
    expect(journal[0].runId).toBeNull();
    expect(JSON.parse(journal[0].diff)).toEqual({
      title: { old: "Original title", new: "Edited title" },
    });
  });

  it("a failing statement rolls back BOTH the mutation and the journal row", async () => {
    const desc = await seedDescription();
    const dupId = "collision-journal-id";

    // The batch's last two statements both claim the same PK; the
    // second violates it, so D1 aborts the whole batch. The title
    // update and the (valid) journal row must not survive.
    await expect(
      db().batch([
        db()
          .update(schema.descriptions)
          .set({ title: "SHOULD_NOT_PERSIST" })
          .where(eq(schema.descriptions.id, desc.id)),
        db().insert(schema.changelog).values({
          id: dupId,
          recordId: desc.id,
          recordType: "description",
          userId: OPERATOR_TEST_USER_ID,
          diff: "{}",
          kind: "update",
          createdAt: Date.now(),
        }),
        db().insert(schema.changelog).values({
          id: dupId,
          recordId: desc.id,
          recordType: "description",
          userId: OPERATOR_TEST_USER_ID,
          diff: "{}",
          kind: "update",
          createdAt: Date.now(),
        }),
      ]),
    ).rejects.toThrow();

    const row = await db()
      .select()
      .from(schema.descriptions)
      .where(eq(schema.descriptions.id, desc.id))
      .get();
    expect(row!.title).toBe("Original title");

    const journal = await db().select().from(schema.changelog).all();
    expect(journal).toHaveLength(0);
  });

  it("stamps runId when the write is caused by a run", async () => {
    const desc = await seedDescription();
    const runId = "run-abc";

    await db().batch([
      composeJournalEntry(db(), {
        recordId: desc.id,
        recordType: "description",
        userId: OPERATOR_TEST_USER_ID,
        kind: "create",
        diff: createSnapshotDiff({ title: "Original title" }),
        runId,
      }),
    ]);

    const journal = await db()
      .select()
      .from(schema.changelog)
      .where(eq(schema.changelog.recordId, desc.id))
      .get();
    expect(journal!.runId).toBe(runId);
    expect(journal!.kind).toBe("create");
    expect(JSON.parse(journal!.diff)).toEqual({
      title: { old: null, new: "Original title" },
    });
  });
});

// ---------------------------------------------------------------------------
// Journal immutability — the append-only triggers (DB)
// ---------------------------------------------------------------------------

describe("changelog journal - immutability", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
  });

  async function insertJournalRow() {
    await db().batch([
      composeJournalEntry(db(), {
        recordId: "rec-immutable",
        recordType: "description",
        userId: OPERATOR_TEST_USER_ID,
        kind: "update",
        diff: { title: { old: "a", new: "b" } },
        now: 1000,
      }),
    ]);
    const row = await db()
      .select()
      .from(schema.changelog)
      .where(eq(schema.changelog.recordId, "rec-immutable"))
      .get();
    return row!.id;
  }

  it("rejects UPDATE (BEFORE UPDATE trigger fires)", async () => {
    const id = await insertJournalRow();
    await expect(
      db()
        .update(schema.changelog)
        .set({ note: "tampered" })
        .where(eq(schema.changelog.id, id)),
    ).rejects.toThrow();
    const row = await db()
      .select()
      .from(schema.changelog)
      .where(eq(schema.changelog.id, id))
      .get();
    expect(row!.note).toBeNull();
  });

  it("rejects DELETE (BEFORE DELETE trigger fires)", async () => {
    const id = await insertJournalRow();
    await expect(
      db().delete(schema.changelog).where(eq(schema.changelog.id, id)),
    ).rejects.toThrow();
    const rows = await db()
      .select()
      .from(schema.changelog)
      .where(eq(schema.changelog.id, id))
      .all();
    expect(rows).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Run minting — persistence (DB)
// ---------------------------------------------------------------------------

describe("composeRunInsert - persistence", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
  });

  it("mints an import run as pending with the required message and attribution", async () => {
    const { id, statement } = composeRunInsert(db(), {
      tenantId: DEFAULT_TEST_TENANT_ID,
      federationId: DEFAULT_TEST_FEDERATION_ID,
      kind: "import",
      message: "SBMAL master catalogue, batch 1",
      justification: "Initial migration from FileMaker",
      userId: OPERATOR_TEST_USER_ID,
      profileId: "profile-x",
      profileVersion: 2,
      sourceArtifact: "b2://staging/sbmal.csv",
    });
    await db().batch([statement]);

    const run = await db()
      .select()
      .from(schema.stewardshipRuns)
      .where(eq(schema.stewardshipRuns.id, id))
      .get();
    expect(run).toBeTruthy();
    expect(run!.kind).toBe("import");
    expect(run!.status).toBe("pending");
    expect(run!.message).toBe("SBMAL master catalogue, batch 1");
    expect(run!.justification).toBe("Initial migration from FileMaker");
    expect(run!.userId).toBe(OPERATOR_TEST_USER_ID);
    expect(run!.tenantId).toBe(DEFAULT_TEST_TENANT_ID);
    expect(run!.profileVersion).toBe(2);
    expect(run!.revertsRunId).toBeNull();
    expect(run!.revertedByRunId).toBeNull();
  });

  it("minting alone writes NOTHING - the row exists only after the statement lands in a batch", async () => {
    // Contract pin for the two-part { id, statement } return: the id is
    // for the Workflow launch and revert linkage, but an un-batched
    // Drizzle insert builder is a no-op. A caller that uses the id and
    // drops the statement has minted a run that does not exist.
    const { id, statement } = composeRunInsert(db(), {
      tenantId: DEFAULT_TEST_TENANT_ID,
      kind: "import",
      message: "Minted but not yet batched",
      userId: OPERATOR_TEST_USER_ID,
    });

    const before = await db()
      .select()
      .from(schema.stewardshipRuns)
      .where(eq(schema.stewardshipRuns.id, id))
      .get();
    expect(before).toBeUndefined();

    await db().batch([statement]);

    const after = await db()
      .select()
      .from(schema.stewardshipRuns)
      .where(eq(schema.stewardshipRuns.id, id))
      .get();
    expect(after).toBeTruthy();
    expect(after!.message).toBe("Minted but not yet batched");
  });

  it("mints a revert run linked to its target", async () => {
    const { id, statement } = composeRunInsert(db(), {
      tenantId: DEFAULT_TEST_TENANT_ID,
      kind: "revert",
      message: "Reverting batch 1 — wrong date parsing",
      userId: OPERATOR_TEST_USER_ID,
      revertsRunId: "target-run-id",
    });
    await db().batch([statement]);

    const run = await db()
      .select()
      .from(schema.stewardshipRuns)
      .where(eq(schema.stewardshipRuns.id, id))
      .get();
    expect(run!.kind).toBe("revert");
    expect(run!.revertsRunId).toBe("target-run-id");
  });
});


// ---------------------------------------------------------------------------
// Stored-row composers
// ---------------------------------------------------------------------------

describe("composeStoredLinkJournal", () => {
  const userId = OPERATOR_TEST_USER_ID;
  let descId: string;
  let entityId: string;
  let placeId: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
    const repo = await createTestRepository();
    descId = (await createTestDescription({ repositoryId: repo.id })).id;
    entityId = (await createTestEntity({ entityCode: "ne-sl0001" })).id;
    placeId = (await createTestPlace({ placeCode: "nl-sl0001" })).id;
  });

  const journalFor = (recordId: string) =>
    db().select().from(schema.changelog).where(eq(schema.changelog.recordId, recordId)).all();

  async function entityLink(id: string, extra: Partial<typeof schema.descriptionEntities.$inferInsert> = {}) {
    await db().insert(schema.descriptionEntities).values({
      id,
      descriptionId: descId,
      entityId,
      role: "creator",
      sequence: 2,
      honorific: "Don",
      attributes: '{"office":"Alcalde"}',
      createdAt: 900,
      ...extra,
    });
  }

  it("writes an entity link's stored content as linkDiff shapes it", async () => {
    await entityLink("de-1");
    await db().batch([
      composeStoredLinkJournal(db(), { junction: "entity", where: eq(schema.descriptionEntities.id, "de-1"), kind: "link", userId, now: 1000, id: "j-1" }),
    ]);
    const row = await db().select().from(schema.changelog).where(eq(schema.changelog.id, "j-1")).get();
    const link = await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.id, "de-1")).get();
    expect(row).toMatchObject({ recordId: descId, recordType: "description", kind: "link", userId, runId: null, actedAs: null, decisionId: null, note: null, createdAt: 1000 });
    expect(JSON.parse(row!.diff)).toEqual(linkDiff(link!));
    expect(JSON.parse(row!.diff).attributes).toBe('{"office":"Alcalde"}');
  });

  it("writes a place link's stored content as linkDiff shapes it", async () => {
    await db().insert(schema.descriptionPlaces).values({ id: "dp-1", descriptionId: descId, placeId, role: "mentioned", roleRaw: "mencionado", createdAt: 900 });
    await db().batch([
      composeStoredLinkJournal(db(), { junction: "place", where: eq(schema.descriptionPlaces.id, "dp-1"), kind: "unlink", userId, now: 1000, id: "j-p" }),
    ]);
    const row = await db().select().from(schema.changelog).where(eq(schema.changelog.id, "j-p")).get();
    const link = await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.id, "dp-1")).get();
    expect(row).toMatchObject({ recordId: descId, recordType: "description", kind: "unlink", userId, runId: null });
    expect(JSON.parse(row!.diff)).toEqual(unlinkDiff(link!));
  });

  it("writes one row per matching link, each under its own id", async () => {
    await entityLink("de-1");
    await entityLink("de-2", { role: "recipient", sequence: 0 });
    await entityLink("de-3", { role: "witness", sequence: 1 });
    await db().batch([
      composeStoredLinkJournal(db(), { junction: "entity", where: eq(schema.descriptionEntities.descriptionId, descId), kind: "unlink", userId, now: 1000 }),
    ]);
    const rows = await journalFor(descId);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    for (const r of rows) expect(r.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(rows.map((r) => JSON.parse(r.diff).id).sort()).toEqual(["de-1", "de-2", "de-3"]);
  });

  it("writes nothing when no link matches", async () => {
    await db().batch([
      composeStoredLinkJournal(db(), { junction: "entity", where: eq(schema.descriptionEntities.id, "absent"), kind: "link", userId, now: 1000 }),
    ]);
    expect(await journalFor(descId)).toEqual([]);
  });

  it("with onlyIfJournal, writes nothing unless that row exists", async () => {
    await entityLink("de-1");
    const p = { junction: "entity" as const, where: eq(schema.descriptionEntities.id, "de-1"), kind: "link" as const, userId, now: 1000 };
    await db().batch([composeStoredLinkJournal(db(), { ...p, id: "j-2", onlyIfJournal: "absent" })]);
    expect(await db().select().from(schema.changelog).where(eq(schema.changelog.id, "j-2")).get()).toBeUndefined();
    await db().batch([
      composeStoredLinkJournal(db(), { ...p, kind: "unlink", id: "j-before" }),
      composeStoredLinkJournal(db(), { ...p, id: "j-3", onlyIfJournal: "j-before" }),
    ]);
    expect((await journalFor(descId)).map((r) => r.id).sort()).toEqual(["j-3", "j-before"]);
  });

  it("carries decisionId when given", async () => {
    await entityLink("de-1");
    await db().batch([
      composeStoredLinkJournal(db(), { junction: "entity", where: eq(schema.descriptionEntities.id, "de-1"), kind: "link", userId, now: 1000, id: "j-d", decisionId: "d-1", note: "A note" }),
    ]);
    const row = await db().select().from(schema.changelog).where(eq(schema.changelog.id, "j-d")).get();
    expect(row!.decisionId).toBe("d-1");
    expect(row!.note).toBe("A note");
  });
});

describe("composeGuardedJournalEntry", () => {
  const userId = OPERATOR_TEST_USER_ID;
  let descId: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
    const repo = await createTestRepository();
    descId = (await createTestDescription({ repositoryId: repo.id, title: "Guarded" })).id;
  });

  const params = () => ({
    id: "g-1",
    recordId: descId,
    recordType: "description",
    userId,
    kind: "delete" as const,
    diff: deleteSnapshotDiff({ title: "Guarded" }),
    now: 2000,
  });
  const guard = (id: string) =>
    sql`EXISTS (SELECT 1 FROM ${schema.descriptions} WHERE ${eq(schema.descriptions.id, id)})`;

  it("writes the row when the guard holds", async () => {
    await db().batch([composeGuardedJournalEntry(db(), params(), guard(descId))]);
    const row = await db().select().from(schema.changelog).where(eq(schema.changelog.id, "g-1")).get();
    expect(row).toMatchObject({ recordId: descId, kind: "delete", runId: null, actedAs: null, decisionId: null, note: null, createdAt: 2000, userId });
    expect(JSON.parse(row!.diff)).toEqual({ title: { old: "Guarded", new: null } });
  });

  it("writes nothing when the guard fails", async () => {
    await db().batch([composeGuardedJournalEntry(db(), params(), guard("absent"))]);
    const row = await db().select().from(schema.changelog).where(eq(schema.changelog.id, "g-1")).get();
    expect(row).toBeUndefined();
  });
});

describe("composeMatchedRecordJournal", () => {
  const userId = OPERATOR_TEST_USER_ID;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
  });

  const updates = () => db().select().from(schema.changelog).where(eq(schema.changelog.kind, "update")).all();
  const diff = { displayName: { old: "Uno", new: "Dos" } };

  it("writes one update row per matching record, each under its own id", async () => {
    const e1 = (await createTestEntity({ entityCode: "ne-mr0001", displayName: "Uno" })).id;
    const e2 = (await createTestEntity({ entityCode: "ne-mr0002", displayName: "Uno" })).id;
    const e3 = (await createTestEntity({ entityCode: "ne-mr0003", displayName: "Uno" })).id;
    await createTestEntity({ entityCode: "ne-mr0004", displayName: "Otro" });
    await db().batch([
      composeMatchedRecordJournal(db(), { recordType: "entity", where: eq(schema.entities.displayName, "Uno"), diff, userId, now: 900 }),
    ]);
    const rows = await updates();
    expect(rows.map((r) => r.recordId).sort()).toEqual([e1, e2, e3].sort());
    for (const r of rows) {
      expect(r).toMatchObject({ recordType: "entity", userId, runId: null, actedAs: null, decisionId: null, note: null, createdAt: 900 });
      expect(JSON.parse(r.diff)).toEqual(diff);
      expect(r.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
  });

  it("writes nothing when no record matches", async () => {
    await createTestEntity({ entityCode: "ne-mr0005", displayName: "Otro" });
    await db().batch([
      composeMatchedRecordJournal(db(), { recordType: "entity", where: eq(schema.entities.displayName, "Uno"), diff, userId, now: 900 }),
    ]);
    expect(await updates()).toEqual([]);
  });

  it("reads descriptions, places and repositories by their own tables", async () => {
    const repo = await createTestRepository({ code: "MR" });
    const desc = await createTestDescription({ repositoryId: repo.id, referenceCode: "MR-1" });
    const place = await createTestPlace({ placeCode: "nl-mr0001" });
    await db().batch([
      composeMatchedRecordJournal(db(), { recordType: "description", where: eq(schema.descriptions.id, desc.id), diff, userId, now: 901, note: "n" }),
      composeMatchedRecordJournal(db(), { recordType: "place", where: eq(schema.places.id, place.id), diff, userId, now: 901 }),
      composeMatchedRecordJournal(db(), { recordType: "repository", where: eq(schema.repositories.id, repo.id), diff, userId, now: 901 }),
    ]);
    const rows = await updates();
    expect(rows.map((r) => [r.recordType, r.recordId]).sort()).toEqual(
      [["description", desc.id], ["place", place.id], ["repository", repo.id]].sort(),
    );
    expect(rows.find((r) => r.recordType === "description")!.note).toBe("n");
  });
});

describe("storedRowOf", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
  });

  it("fills plain defaults and NULLs as the insert stores them", async () => {
    const row = storedRowOf(schema.repositories, { id: "r-1", tenantId: DEFAULT_TEST_TENANT_ID, code: "R", name: "N", createdAt: 1, updatedAt: 1 });
    await db().insert(schema.repositories).values(row as any);
    expect(await db().select().from(schema.repositories).where(eq(schema.repositories.id, "r-1")).get()).toEqual(row);
  });

  it("does the same for a description", async () => {
    const repo = await createTestRepository({ code: "SR" });
    const row = storedRowOf(schema.descriptions, {
      id: "d-1",
      tenantId: DEFAULT_TEST_TENANT_ID,
      repositoryId: repo.id,
      descriptionLevel: "file",
      referenceCode: "SR-1",
      title: "T",
      createdAt: 1,
      updatedAt: 1,
    });
    expect(row).toMatchObject({ genre: "[]", isPublished: false, legacyIds: "[]", position: 0, parentId: null });
    await db().insert(schema.descriptions).values(row as any);
    expect(await db().select().from(schema.descriptions).where(eq(schema.descriptions.id, "d-1")).get()).toEqual(row);
  });
});

// @version v0.10.0
