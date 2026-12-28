/**
 * Test helper — a cited description for the new-record forms
 *
 * Every new authority record cites a description, with the name as
 * written there and the role (`app/lib/authority-minimum.ts`). This
 * helper writes one description in the default test tenant and approves
 * one entity role and one place role in its federation, and returns the
 * form fields that cite it, for a suite that posts to the new-entity or
 * new-place form. `personFields` adds the surname, given names and
 * office a person needs; `placeFields` the type and coordinates a place
 * needs. Call it after `cleanDatabase()`.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { DEFAULT_TEST_FEDERATION_ID } from "./db";
import { createTestRepository } from "./repositories";
import { createTestDescription } from "./descriptions";
import { seedRoleLists } from "./vocabulary";

export const CITED_REFERENCE = "co-test-cited-0001";

export async function seedCitedDescription(): Promise<{ id: string }> {
  const repo = await createTestRepository({ code: "co-test-cited" });
  const d = await createTestDescription({ repositoryId: repo.id, referenceCode: CITED_REFERENCE, title: "Escritura citada" });
  await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, [
    { list: "entity_role", code: "mentioned", position: 1 },
    { list: "place_role", code: "mentioned", position: 1 },
  ]);
  return { id: d.id };
}

/** The cited description's fields of a new-record form. */
export const citedFields = (nameAsWritten: string): Record<string, string> => ({
  citedReference: CITED_REFERENCE,
  citedNameAsWritten: nameAsWritten,
  citedRole: "mentioned",
});

/** A person's minimum beyond name and type: surname, given names and office, and the cited description. */
export const personFields = (surname: string, givenName: string, office = "escribano"): Record<string, string> => ({
  surname,
  givenName,
  primaryFunction: office,
  ...citedFields(`${givenName} ${surname}`),
});

/** A place's minimum beyond its name: type, coordinates and the cited description. */
export const placeFields = (name: string): Record<string, string> => ({
  placeType: "town",
  latitude: "5.2",
  longitude: "-74.73",
  coordinatePrecision: "approximate",
  ...citedFields(name),
});

// @version v0.12.0
