/**
 * Tests — entity and place creation, stamped and journalled
 *
 * This suite pins `app/lib/authority-create.server.ts` against the test
 * D1: `composeEntityCreate` and `composePlaceCreate` insert the record
 * with `createdBy` and `updatedBy` set to the actor and write its
 * `create` row in the same batch, the row's diff the snapshot of the
 * whole row as stored, defaults, NULLs and stamps included; an insert the database refuses
 * (a code another record of the federation holds) writes no row.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import {
  applyMigrations,
  cleanDatabase,
  seedOperatorUser,
  OPERATOR_TEST_USER_ID,
  DEFAULT_TEST_FEDERATION_ID,
} from "../helpers/db";
import { composeEntityCreate, composePlaceCreate } from "../../app/lib/authority-create.server";
import { createSnapshotDiff } from "../../app/lib/stewardship.server";

const db = () => drizzle(env.DB, { schema });
const userId = OPERATOR_TEST_USER_ID;
const journalFor = (recordId: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, recordId)).all();

const entityValues = (id: string) => ({
  id,
  federationId: DEFAULT_TEST_FEDERATION_ID,
  entityCode: "ne-ac0001",
  displayName: "Pedro Díaz",
  sortName: "Díaz, Pedro",
  entityType: "person" as const,
  createdAt: 5000,
  updatedAt: 5000,
});

const placeValues = (id: string) => ({
  id,
  federationId: DEFAULT_TEST_FEDERATION_ID,
  placeCode: "nl-ac0001",
  label: "Honda",
  displayName: "Honda",
  createdAt: 5000,
  updatedAt: 5000,
});

describe("authority creation", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
  });

  it("composeEntityCreate inserts the entity stamped and its create row in one batch", async () => {
    const values = entityValues("e-ac-1");
    await db().batch(composeEntityCreate(db(), values, { userId, now: 5000 }) as any);
    const entity = await db().select().from(schema.entities).where(eq(schema.entities.id, values.id)).get();
    expect(entity).toMatchObject({ createdBy: userId, updatedBy: userId });
    const rows = await journalFor(values.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "entity", kind: "create", userId, runId: null, note: null, createdAt: 5000 });
    // The snapshot is the whole row as stored, its defaults and NULLs included.
    expect(JSON.parse(rows[0].diff)).toEqual(createSnapshotDiff(entity!));
    expect(JSON.parse(rows[0].diff)).toMatchObject({ knownOnlyFromRelation: { old: null, new: false }, legacyIds: { old: null, new: "[]" }, honorific: { old: null, new: null } });
  });

  it("a refused insert (duplicate entity code) writes no create row", async () => {
    await db().batch(composeEntityCreate(db(), entityValues("e-ac-1"), { userId, now: 5000 }) as any);
    await expect(db().batch(composeEntityCreate(db(), entityValues("e-ac-2"), { userId, now: 5001 }) as any)).rejects.toThrow(/UNIQUE/);
    expect(await journalFor("e-ac-2")).toEqual([]);
  });

  it("composePlaceCreate does the same for a place", async () => {
    const values = placeValues("p-ac-1");
    await db().batch(composePlaceCreate(db(), values, { userId, now: 5000, note: "A note" }) as any);
    const place = await db().select().from(schema.places).where(eq(schema.places.id, values.id)).get();
    expect(place).toMatchObject({ createdBy: userId, updatedBy: userId });
    const rows = await journalFor(values.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "place", kind: "create", userId, runId: null, note: "A note", createdAt: 5000 });
    expect(JSON.parse(rows[0].diff)).toEqual(createSnapshotDiff(place!));
    expect(JSON.parse(rows[0].diff)).toMatchObject({ legacyIds: { old: null, new: "[]" }, nameVariants: { old: null, new: "[]" }, latitude: { old: null, new: null } });
    await expect(db().batch(composePlaceCreate(db(), placeValues("p-ac-2"), { userId, now: 5001 }) as any)).rejects.toThrow(/UNIQUE/);
    expect(await journalFor("p-ac-2")).toEqual([]);
  });
});

// @version v0.10.0
