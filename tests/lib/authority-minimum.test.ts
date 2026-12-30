/**
 * Tests — the minimum for a new authority record, and creation with its link
 *
 * This suite pins `app/lib/authority-minimum.ts` and the create-with-link
 * composers of `app/lib/authority-create.server.ts` against the test D1:
 *
 *   - every record needs a name, a type and a cited description with the
 *     name as written and the role, and each missing field is refused
 *     under its own name;
 *   - a person needs surname, given names and office; a family and a
 *     corporate body need nothing more;
 *   - a place needs its type and coordinates with a precision, or, with
 *     its coordinates marked unknown, a written location (and then no
 *     coordinates); "exact" takes no radius;
 *   - "fl." dates come from a description with one year and with a range;
 *   - a person is created with its link (role, name as written, office)
 *     and "fl." dates, and a place with its link and the name as written
 *     among its variants, each in one batch; a role the federation does
 *     not approve fails the batch and leaves neither record nor row.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, seedOperatorUser, OPERATOR_TEST_USER_ID, DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { seedRoleLists } from "../helpers/vocabulary";
import { entityMinimum, flDates, minimumErrors, placeMinimum, recordMinimum, sortNameOf } from "../../app/lib/authority-minimum";
import { composeEntityCreateWithLink, composePlaceCreateWithLink, readCitedDescription } from "../../app/lib/authority-create.server";

const db = () => drizzle(env.DB, { schema });
const cited = { descriptionId: "d-1", nameAsWritten: "Pedro Dias", role: "notary" };
const person = { type: "person", name: "Pedro Díaz", surname: "Díaz", givenName: "Pedro", office: "escribano", cited };
const place = { type: "place", name: "Honda", placeType: "town", latitude: 5.2, longitude: -74.7, precision: "approximate", uncertaintyM: 2000, cited: { ...cited, role: "created" } };

const errorsOf = (schemaToUse: { safeParse(v: unknown): any }, v: unknown) => {
  const r = schemaToUse.safeParse(v);
  return r.success ? {} : minimumErrors(r.error);
};

describe("the minimum for a new authority record", () => {
  it("takes a complete person, family, corporate body and place", () => {
    expect(entityMinimum.safeParse(person).success).toBe(true);
    expect(entityMinimum.safeParse({ type: "family", name: "Los Caicedo", cited }).success).toBe(true);
    expect(entityMinimum.safeParse({ type: "corporate", name: "Cabildo de Rionegro", cited }).success).toBe(true);
    expect(placeMinimum.safeParse(place).success).toBe(true);
    expect(recordMinimum.safeParse(place).success).toBe(true);
  });

  it("refuses each missing field of every record under its own name", () => {
    for (const field of ["name", "type"]) {
      const { [field]: _gone, ...rest } = person as Record<string, unknown>;
      expect(entityMinimum.safeParse(rest).success, field).toBe(false);
    }
    expect(Object.keys(errorsOf(entityMinimum, { ...person, cited: undefined }))).toContain("cited");
    for (const field of ["descriptionId", "nameAsWritten", "role"]) {
      const errors = errorsOf(entityMinimum, { ...person, cited: { ...cited, [field]: "" } });
      expect(Object.keys(errors), field).toContain(`cited.${field}`);
    }
  });

  it("refuses a person without surname, given names or office", () => {
    for (const field of ["surname", "givenName", "office"]) {
      expect(Object.keys(errorsOf(entityMinimum, { ...person, [field]: "" })), field).toEqual([field]);
    }
  });

  it("refuses a place without type or coordinates, and takes a written location only with coordinates marked unknown", () => {
    expect(Object.keys(errorsOf(placeMinimum, { ...place, placeType: undefined }))).toContain("placeType");
    for (const field of ["latitude", "longitude", "precision"]) {
      expect(Object.keys(errorsOf(placeMinimum, { ...place, [field]: null })), field).toContain(field);
    }
    const unknown = { ...place, latitude: null, longitude: null, precision: null, uncertaintyM: null, coordinatesUnknown: true };
    expect(Object.keys(errorsOf(placeMinimum, unknown))).toEqual(["locationText"]);
    expect(placeMinimum.safeParse({ ...unknown, locationText: "Between Rionegro and Marinilla, on the old road" }).success).toBe(true);
    // A written location without coordinates marked unknown is not enough.
    expect(placeMinimum.safeParse({ ...place, latitude: null, longitude: null, locationText: "Near the river" }).success).toBe(false);
    // Coordinates marked unknown take none.
    expect(placeMinimum.safeParse({ ...unknown, latitude: 5, longitude: -74, locationText: "x" }).success).toBe(false);
    expect(Object.keys(errorsOf(placeMinimum, { ...place, precision: "exact" }))).toEqual(["uncertaintyM"]);
  });

  it("derives fl. dates from one year and from a range, and the sort form of a person", () => {
    expect(flDates({ dateStart: "1733-04-02", dateEnd: null })).toEqual({ datesOfExistence: "fl. 1733", dateStart: "1733", dateEnd: "1733" });
    expect(flDates({ dateStart: "1733", dateEnd: "1779-12" })).toEqual({ datesOfExistence: "fl. 1733–1779", dateStart: "1733", dateEnd: "1779" });
    expect(flDates({ dateStart: null, dateEnd: null })).toBeNull();
    expect(sortNameOf({ type: "person", name: "Pedro Díaz", surname: "Díaz", givenName: "Pedro" })).toBe("Díaz, Pedro");
    expect(sortNameOf({ type: "corporate", name: "Cabildo" })).toBe("Cabildo");
  });
});

describe("creating a record with its cited description", () => {
  let descId: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    await seedOperatorUser();
    const repo = await createTestRepository();
    descId = (await createTestDescription({ repositoryId: repo.id, title: "Libro capitular" })).id;
    await env.DB.prepare("UPDATE descriptions SET date_start = '1733-01-01', date_end = '1779-06-30' WHERE id = ?").bind(descId).run();
    await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, [
      { list: "entity_role", code: "notary", position: 1 },
      { list: "place_role", code: "created", position: 1 },
    ]);
  });

  it("creates a person with its link, office and fl. dates in one batch", async () => {
    const desc = await readCitedDescription(db(), descId, [(await db().select().from(schema.descriptions).where(eq(schema.descriptions.id, descId)).get())!.tenantId]);
    expect(desc).toMatchObject({ id: descId });
    await db().batch(
      composeEntityCreateWithLink(db(), {
        values: { id: "e-1", federationId: DEFAULT_TEST_FEDERATION_ID, entityCode: "ne-mn0001", displayName: "Pedro Díaz", sortName: "Díaz, Pedro", entityType: "person", createdAt: 1, updatedAt: 1 },
        federationId: DEFAULT_TEST_FEDERATION_ID,
        cited: { descriptionId: descId, nameAsWritten: "Pedro Dias", role: "notary", office: "escribano" },
        citedDates: desc,
        journal: { userId: OPERATOR_TEST_USER_ID, now: 1, taskId: null },
      }) as any,
    );
    expect(await db().select().from(schema.entities).where(eq(schema.entities.id, "e-1")).get()).toMatchObject({ datesOfExistence: "fl. 1733–1779", dateStart: "1733", dateEnd: "1779", createdBy: OPERATOR_TEST_USER_ID });
    const link = await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.entityId, "e-1")).get();
    expect(link).toMatchObject({ descriptionId: descId, role: "notary", nameAsRecorded: "Pedro Dias" });
    expect(JSON.parse(link!.attributes!)).toEqual({ office: "escribano" });
    const kinds = (await db().select().from(schema.changelog).all()).map((r) => r.kind).sort();
    expect(kinds).toEqual(["create", "link"]);
  });

  it("creates a place with its link and the name as written among its variants", async () => {
    await db().batch(
      composePlaceCreateWithLink(db(), {
        values: { id: "p-1", federationId: DEFAULT_TEST_FEDERATION_ID, placeCode: "nl-mn0001", label: "Honda", displayName: "Honda", placeType: "town", latitude: 5.2, longitude: -74.7, coordinatePrecision: "approximate", uncertaintyM: 2000, createdAt: 1, updatedAt: 1 },
        federationId: DEFAULT_TEST_FEDERATION_ID,
        cited: { descriptionId: descId, nameAsWritten: "Villa de Honda", role: "created" },
        citedDates: null,
        journal: { userId: OPERATOR_TEST_USER_ID, now: 1 },
      }) as any,
    );
    const row = await db().select().from(schema.places).where(eq(schema.places.id, "p-1")).get();
    expect(row).toMatchObject({ uncertaintyM: 2000, nameVariants: JSON.stringify(["Villa de Honda"]) });
    expect(await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.placeId, "p-1")).get()).toMatchObject({ descriptionId: descId, role: "created" });
  });

  it("refuses the whole batch when the role is not approved", async () => {
    await expect(
      db().batch(
        composeEntityCreateWithLink(db(), {
          values: { id: "e-2", federationId: DEFAULT_TEST_FEDERATION_ID, entityCode: "ne-mn0002", displayName: "X", sortName: "X", entityType: "corporate", createdAt: 1, updatedAt: 1 },
          federationId: DEFAULT_TEST_FEDERATION_ID,
          cited: { descriptionId: descId, nameAsWritten: "X", role: "witness" },
          citedDates: null,
          journal: { userId: OPERATOR_TEST_USER_ID, now: 1 },
        }) as any,
      ),
    ).rejects.toThrow();
    expect(await db().select().from(schema.entities).where(eq(schema.entities.id, "e-2")).get()).toBeUndefined();
    expect(await db().select().from(schema.changelog).all()).toEqual([]);
  });
});

// @version v0.12.0
