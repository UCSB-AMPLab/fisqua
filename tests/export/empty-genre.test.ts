/**
 * Tests — an empty genre list in what an export prints
 *
 * `genre` holds a list as JSON text and is `[]` by default. This suite
 * pins that a finding aid has no Genre row for an empty list and keeps
 * one for a list with values, and that the loss report counts only the
 * records whose list has values.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { seedFederationFixture, NEO_CHILD_ID, type Db } from "../helpers/federation-fixture";
import { makeTenantContext } from "../helpers/context";
import { renderFindingAid } from "../../app/lib/export/finding-aid.server";
import { computeCrosswalkLoss } from "../../app/lib/export/loss.server";

const tenant = makeTenantContext({ id: DEFAULT_TEST_TENANT_ID });
let db: Db;

beforeAll(async () => {
  await applyMigrations();
});
beforeEach(async () => {
  await cleanDatabase();
  db = drizzle(env.DB, { schema });
  await seedFederationFixture(db);
});

const setGenre = (genre: string | null) =>
  db.update(schema.descriptions).set({ genre }).where(eq(schema.descriptions.id, NEO_CHILD_ID));

async function findingAid(): Promise<string> {
  const artifact = await renderFindingAid(
    {
      db, tenant, form: "isadg", locale: "en", runId: "run-1", now: () => 0,
      scope: { recordClass: "records", memberIds: [NEO_CHILD_ID], descriptor: { kind: "workspace" } },
    } as any,
    { checkpoint: async () => {} } as any,
  );
  return artifact.body as string;
}

describe("an empty genre list", () => {
  it.each(["[]", "[ ]", "", null])("has no row in a finding aid (%j)", async (genre) => {
    await setGenre(genre);
    const html = await findingAid();
    expect(html).not.toContain("Genre");
    expect(html).not.toMatch(/\[\s*\]/);
  });

  it("leaves a list with values in the finding aid", async () => {
    await setGenre('["actas"]');
    const html = await findingAid();
    expect(html).toContain("Genre");
    expect(html).toContain("actas");
  });

  it.each([["[]", 0], ["[ ]", 0], ["", 0], [null, 0], ['["actas"]', 1]] as const)("is not counted as a value a crosswalk drops (%j)", async (genre, count) => {
    await setGenre(genre);
    const loss = await computeCrosswalkLoss(db, tenant, [NEO_CHILD_ID], "dacs", "isadg");
    expect(loss?.dropped.find((d) => d.field === "genre")?.count ?? 0).toBe(count);
  });
});
