/**
 * Tests — pair merge, attribution certainty on the links it moves and drops
 *
 * This suite covers what `composeLinkMoves` (app/lib/pair-merge.server.ts)
 * does with a link's `attribution_certainty` (migration 0143) when a
 * pair is merged, for entities and for places:
 *
 *   - a moved link keeps its value, since only the record it names
 *     changes;
 *   - when the survivor already holds the same description in the same
 *     role, the kept link takes the less certain of the two values
 *     (null, then `probable`, then `possible`) and the loser's link is
 *     dropped;
 *   - a kept link whose value changes is journaled as an `unlink` of its
 *     content before and a `link` of its content after, against the
 *     description; a kept link whose value does not change is not
 *     journaled;
 *   - an entity link's `relation_certainty` is not touched.
 *
 * Fixtures follow tests/db/pair-merge.test.ts. Every value here is a
 * test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import {
  NEOGRANADINA_TENANT_ID,
  NEOGRANADINA_FEDERATION_ID,
} from "../../app/lib/tenant";
import { mergePair } from "../helpers/pair-merge";
import { mergeWithEvidence } from "../helpers/merge-evidence";
import type { Tenant, User } from "../../app/context";

type Certainty = "probable" | "possible" | null;

const ALPHA_TENANT_ID = "2a2a0000-0000-4000-8000-00000000000a";
const BETA_TENANT_ID = "2b2b0000-0000-4000-8000-00000000000b";

const LEAD_ADMIN_ID = "2c000000-0000-4000-8000-000000000001";
const ALPHA_ADMIN_ID = "2c000000-0000-4000-8000-000000000002";
const BETA_ADMIN_ID = "2c000000-0000-4000-8000-000000000003";

function makeUser(
  overrides: Partial<User> & Pick<User, "id" | "tenantId">,
): User {
  return {
    email: `${overrides.id}@test.local`,
    name: null,
    isAdmin: false,
    isSuperAdmin: false,
    isCollabAdmin: false,
    isArchiveUser: false,
    isUserManager: false,
    standing: null,
    standingSource: "workspace",
    pronouns: null,
    isRecordsAdmin: false,
    isAuthoritiesAdmin: false,
    isImportsAdmin: false,
    isDigitizationAdmin: false,
    lastActiveAt: null,
    githubId: null,
    ...overrides,
  };
}

async function seedTenant(id: string, slug: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO tenants (id, slug, name, kind, descriptive_standard, status, " +
      "crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, " +
      "quota_storage_bytes, federation_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  )
    .bind(
      id, slug, slug, "tenant", "isadg", "active",
      0, 1, 0, 0, null, NEOGRANADINA_FEDERATION_ID, now, now,
    )
    .run();
}

async function seedFixtures(): Promise<void> {
  const now = Date.now();
  await seedTenant(ALPHA_TENANT_ID, "pm-alpha-tenant");
  await seedTenant(BETA_TENANT_ID, "pm-beta-tenant");

  await env.DB.prepare(
    "UPDATE federations SET shared_authorities_enabled = 0 WHERE id = ?",
  )
    .bind(NEOGRANADINA_FEDERATION_ID)
    .run();

  const users: Array<[string, string, boolean]> = [
    [LEAD_ADMIN_ID, NEOGRANADINA_TENANT_ID, true],
    [ALPHA_ADMIN_ID, ALPHA_TENANT_ID, true],
    [BETA_ADMIN_ID, BETA_TENANT_ID, true],
  ];
  for (const [id, tenantId, isAdmin] of users) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO users (id, tenant_id, email, is_admin, created_at, updated_at) VALUES (?,?,?,?,?,?)",
    )
      .bind(id, tenantId, `${id}@test.local`, isAdmin ? 1 : 0, now, now)
      .run();
  }
}

async function loadTenant(id: string): Promise<Tenant> {
  const db = drizzle(env.DB, { schema });
  const row = await db
    .select()
    .from(schema.tenants)
    .where(eq(schema.tenants.id, id))
    .get();
  if (!row) throw new Error(`tenant ${id} not seeded`);
  return row as Tenant;
}

async function seedEntity(
  id: string,
  tenantId: string | null,
  opts: { displayName?: string; nameVariants?: string[]; sources?: string } = {},
): Promise<void> {
  const db = drizzle(env.DB);
  const now = Date.now();
  await db.insert(schema.entities).values({
    id,
    federationId: NEOGRANADINA_FEDERATION_ID,
    tenantId,
    entityCode: `ne-${id.slice(-8)}`,
    displayName: opts.displayName ?? `Entity ${id.slice(-4)}`,
    sortName: (opts.displayName ?? `Entity ${id.slice(-4)}`).toLowerCase(),
    entityType: "person",
    nameVariants: JSON.stringify(opts.nameVariants ?? []),
    sources: opts.sources ?? null,
    createdAt: now,
    updatedAt: now,
  });
}

async function seedPlace(
  id: string,
  tenantId: string | null,
  opts: { displayName?: string; nameVariants?: string[] } = {},
): Promise<void> {
  const db = drizzle(env.DB);
  const now = Date.now();
  const name = opts.displayName ?? `Place ${id.slice(-4)}`;
  await db.insert(schema.places).values({
    id,
    federationId: NEOGRANADINA_FEDERATION_ID,
    tenantId,
    placeCode: `nl-${id.slice(-8)}`,
    label: name,
    displayName: name,
    nameVariants: JSON.stringify(opts.nameVariants ?? []),
    createdAt: now,
    updatedAt: now,
  });
}

/** A description Alpha owns, for the junction rows a merge repoints. */
async function seedDescription(): Promise<string> {
  const repoId = crypto.randomUUID();
  await createTestRepository({
    id: repoId,
    tenantId: ALPHA_TENANT_ID,
    code: `PM-${repoId.slice(0, 4)}`,
  });
  const descId = crypto.randomUUID();
  await createTestDescription({
    id: descId,
    tenantId: ALPHA_TENANT_ID,
    repositoryId: repoId,
  });
  return descId;
}

async function linkEntity(
  descriptionId: string,
  entityId: string,
  role: (typeof schema.descriptionEntities.$inferInsert)["role"],
  attributionCertainty: Certainty = null,
): Promise<string> {
  const db = drizzle(env.DB);
  const id = crypto.randomUUID();
  await db.insert(schema.descriptionEntities).values({
    id,
    descriptionId,
    entityId,
    role,
    attributionCertainty,
    createdAt: Date.now(),
  });
  return id;
}

async function linkPlace(
  descriptionId: string,
  placeId: string,
  role: (typeof schema.descriptionPlaces.$inferInsert)["role"],
  attributionCertainty: Certainty = null,
): Promise<string> {
  const db = drizzle(env.DB);
  const id = crypto.randomUUID();
  await db.insert(schema.descriptionPlaces).values({
    id,
    descriptionId,
    placeId,
    role,
    attributionCertainty,
    createdAt: Date.now(),
  });
  return id;
}

function db() {
  return drizzle(env.DB, { schema });
}

/**
 * The merge's journal rows, diffs parsed. Deliberately unordered: every
 * row in one merge shares the batch's single `now`, so `created_at`
 * cannot sequence them and tests select by `kind` instead.
 */
async function journalRows() {
  const rows = await db().select().from(schema.changelog).all();
  return rows.map((r) => ({ ...r, diff: JSON.parse(r.diff) as any }));
}

function alphaAdmin(): User {
  return makeUser({
    id: ALPHA_ADMIN_ID,
    tenantId: ALPHA_TENANT_ID,
    isAdmin: true,
  });
}

/** Pairs of (kept, dropped) values and the value the kept link ends with. */
const COLLISIONS: Array<[Certainty, Certainty, Certainty]> = [
  [null, null, null],
  [null, "probable", "probable"],
  [null, "possible", "possible"],
  ["probable", null, "probable"],
  ["probable", "possible", "possible"],
  ["possible", "probable", "possible"],
  ["possible", null, "possible"],
];

const ENTITY_ROLES_USED = ["scribe", "witness", "creator", "sender", "recipient", "mentioned", "subject"] as const;

describe("pair merge — attribution certainty", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    await seedFixtures();
  });

  it("an entity link that moves keeps its attribution certainty", async () => {
    const alpha = await loadTenant(ALPHA_TENANT_ID);
    const survivorId = crypto.randomUUID();
    const loserId = crypto.randomUUID();
    await seedEntity(survivorId, ALPHA_TENANT_ID);
    await seedEntity(loserId, ALPHA_TENANT_ID);
    const descId = await seedDescription();
    const probable = await linkEntity(descId, loserId, "witness", "probable");
    const possible = await linkEntity(descId, loserId, "scribe", "possible");
    const stated = await linkEntity(descId, loserId, "sender");

    const result = await mergeWithEvidence(db(), alphaAdmin(), alpha, "entity", survivorId, loserId, "Same person");
    expect(result).toMatchObject({ droppedLinks: 0 });
    const rows = await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.descriptionId, descId)).all();
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[probable]).toMatchObject({ entityId: survivorId, attributionCertainty: "probable" });
    expect(byId[possible]).toMatchObject({ entityId: survivorId, attributionCertainty: "possible" });
    expect(byId[stated]).toMatchObject({ entityId: survivorId, attributionCertainty: null });
    // The journal's link row for a move carries the value.
    const journal = await journalRows();
    const movedIn = journal.find((r) => r.kind === "link" && r.diff.id === probable)!;
    expect(movedIn.diff).toMatchObject({ entityId: survivorId, attributionCertainty: "probable" });
  });

  it("a place link that moves keeps its attribution certainty", async () => {
    const alpha = await loadTenant(ALPHA_TENANT_ID);
    const survivorId = crypto.randomUUID();
    const loserId = crypto.randomUUID();
    await seedPlace(survivorId, ALPHA_TENANT_ID);
    await seedPlace(loserId, ALPHA_TENANT_ID);
    const descId = await seedDescription();
    const probable = await linkPlace(descId, loserId, "created", "probable");
    const possible = await linkPlace(descId, loserId, "mentioned", "possible");

    const result = await mergePair(db(), alphaAdmin(), alpha, "place", survivorId, loserId, "One place");
    expect(result).toMatchObject({ movedLinks: 2, droppedLinks: 0 });
    const rows = await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.descriptionId, descId)).all();
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[probable]).toMatchObject({ placeId: survivorId, attributionCertainty: "probable" });
    expect(byId[possible]).toMatchObject({ placeId: survivorId, attributionCertainty: "possible" });
  });

  it("on an entity link collision the kept link takes the less certain value, journaled only when it changes", async () => {
    const alpha = await loadTenant(ALPHA_TENANT_ID);
    const survivorId = crypto.randomUUID();
    const loserId = crypto.randomUUID();
    await seedEntity(survivorId, ALPHA_TENANT_ID);
    await seedEntity(loserId, ALPHA_TENANT_ID);
    const descId = await seedDescription();
    const cases = [];
    for (const [i, [kept, dropped, expected]] of COLLISIONS.entries()) {
      const role = ENTITY_ROLES_USED[i];
      const keptId = await linkEntity(descId, survivorId, role, kept);
      const droppedId = await linkEntity(descId, loserId, role, dropped);
      cases.push({ keptId, droppedId, kept, expected });
    }
    // A relation certainty on a kept link stays as it is.
    await env.DB.prepare("UPDATE description_entities SET relation_certainty = 'doubtful' WHERE id = ?").bind(cases[1].keptId).run();

    const result = await mergeWithEvidence(db(), alphaAdmin(), alpha, "entity", survivorId, loserId, "Same person");
    expect(result).toMatchObject({ movedLinks: 0, droppedLinks: COLLISIONS.length });

    const rows = await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.descriptionId, descId)).all();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const journal = await journalRows();
    for (const c of cases) {
      expect(byId.has(c.droppedId)).toBe(false);
      expect(byId.get(c.keptId)!.attributionCertainty).toBe(c.expected);
      const keptRows = journal.filter((r) => r.diff.id === c.keptId);
      if (c.expected === c.kept) {
        expect(keptRows).toEqual([]);
      } else {
        expect(keptRows.map((r) => r.kind).sort()).toEqual(["link", "unlink"]);
        for (const r of keptRows) {
          expect(r.recordType).toBe("description");
          expect(r.recordId).toBe(descId);
        }
        expect(keptRows.find((r) => r.kind === "unlink")!.diff).toMatchObject({ entityId: survivorId, attributionCertainty: c.kept });
        expect(keptRows.find((r) => r.kind === "link")!.diff).toMatchObject({ entityId: survivorId, attributionCertainty: c.expected });
      }
    }
    expect(byId.get(cases[1].keptId)!.relationCertainty).toBe("doubtful");
  });

  it("on a place link collision the kept link takes the less certain value, journaled only when it changes", async () => {
    const alpha = await loadTenant(ALPHA_TENANT_ID);
    const survivorId = crypto.randomUUID();
    const loserId = crypto.randomUUID();
    await seedPlace(survivorId, ALPHA_TENANT_ID);
    await seedPlace(loserId, ALPHA_TENANT_ID);
    const cases = [];
    for (const [kept, dropped, expected] of COLLISIONS) {
      // One description per case: a place link's key is (description, role).
      const descId = await seedDescription();
      const keptId = await linkPlace(descId, survivorId, "created", kept);
      const droppedId = await linkPlace(descId, loserId, "created", dropped);
      cases.push({ descId, keptId, droppedId, kept, expected });
    }

    const result = await mergePair(db(), alphaAdmin(), alpha, "place", survivorId, loserId, "One place");
    expect(result).toMatchObject({ movedLinks: 0, droppedLinks: COLLISIONS.length });

    const rows = await db().select().from(schema.descriptionPlaces).all();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const journal = await journalRows();
    for (const c of cases) {
      expect(byId.has(c.droppedId)).toBe(false);
      expect(byId.get(c.keptId)!.attributionCertainty).toBe(c.expected);
      const keptRows = journal.filter((r) => r.diff.id === c.keptId);
      if (c.expected === c.kept) {
        expect(keptRows).toEqual([]);
      } else {
        expect(keptRows.map((r) => r.kind).sort()).toEqual(["link", "unlink"]);
        expect(keptRows.every((r) => r.recordId === c.descId)).toBe(true);
        expect(keptRows.find((r) => r.kind === "unlink")!.diff).toMatchObject({ placeId: survivorId, attributionCertainty: c.kept });
        expect(keptRows.find((r) => r.kind === "link")!.diff).toMatchObject({ placeId: survivorId, attributionCertainty: c.expected });
      }
    }
  });
});

/* @version v0.12.0 */
