/**
 * Tests — merge workbenches, attribution certainty on the links they move and drop
 *
 * This suite drives the entity and place merge workbench actions with
 * links that carry an `attribution_certainty` (migration 0143) and pins:
 *
 *   - a moved link keeps its value;
 *   - when the survivor already holds the same description in the same
 *     role, the survivor's link takes the less certain of the two values
 *     (null, then `probable`, then `possible`) and the loser's link is
 *     dropped;
 *   - a survivor's link that is already the less certain is left as it is.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { withEvidence } from "../helpers/merge-evidence";

type Certainty = "probable" | "possible" | null;

function buildContext(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: user.tenantId }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

function form(path: string, fields: Record<string, string>): Request {
  return new Request(`http://neogranadina.fisqua.test${path}`, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
}

async function description(repositoryId: string): Promise<string> {
  return (await createTestDescription({ tenantId: DEFAULT_TEST_TENANT_ID, repositoryId })).id;
}

async function entityLink(descriptionId: string, entityId: string, role: string, certainty: Certainty): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO description_entities (id, description_id, entity_id, role, sequence, attributes, attribution_certainty, created_at) VALUES (?, ?, ?, ?, 0, '{}', ?, ?)",
  ).bind(id, descriptionId, entityId, role, certainty, Date.now()).run();
  return id;
}

async function placeLink(descriptionId: string, placeId: string, role: string, certainty: Certainty): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO description_places (id, description_id, place_id, role, attribution_certainty, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(id, descriptionId, placeId, role, certainty, Date.now()).run();
  return id;
}

const certaintyOf = async (table: string, id: string) =>
  (await env.DB.prepare(`SELECT attribution_certainty AS v FROM ${table} WHERE id = ?`).bind(id).first<{ v: string | null }>())?.v;
const exists = async (table: string, id: string) =>
  (await env.DB.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ?`).bind(id).first()) !== null;

describe("merge workbenches — attribution certainty", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
  });

  it("the entity workbench keeps a moved link's value and gives a kept link the less certain one", async () => {
    const user = await createTestUser({ isAdmin: true });
    const repo = await createTestRepository();
    const loser = await createTestEntity({ entityCode: "ne-ac-l" });
    const survivor = await createTestEntity({ id: crypto.randomUUID(), entityCode: "ne-ac-s" });
    const d1 = await description(repo.id);
    const d2 = await description(repo.id);
    const d3 = await description(repo.id);
    const moved = await entityLink(d1, loser.id, "creator", "probable");
    const keptRaised = await entityLink(d2, survivor.id, "sender", null);
    const droppedRaised = await entityLink(d2, loser.id, "sender", "possible");
    const keptKept = await entityLink(d3, survivor.id, "sender", "possible");
    const droppedKept = await entityLink(d3, loser.id, "sender", "probable");
    const action = withEvidence((await import("../../app/routes/_auth.admin.entities.$id.merge")).action);
    const res: any = await action({
      request: form(`/admin/entities/${loser.id}/merge`, {
        _action: "merge",
        reason: "same person",
        loserId: loser.id,
        survivorId: survivor.id,
        linkIds: JSON.stringify([moved, droppedRaised, droppedKept]),
        _updatedAt: String(loser.updatedAt),
      }),
      context: buildContext(makeUserContext({ id: user.id, isAdmin: true })),
      params: { id: loser.id },
    } as any);
    expect(res.status).toBe(302);
    expect(await certaintyOf("description_entities", moved)).toBe("probable");
    expect(await certaintyOf("description_entities", keptRaised)).toBe("possible");
    expect(await certaintyOf("description_entities", keptKept)).toBe("possible");
    expect(await exists("description_entities", droppedRaised)).toBe(false);
    expect(await exists("description_entities", droppedKept)).toBe(false);
  });

  it("the place workbench keeps a moved link's value and gives a kept link the less certain one", async () => {
    const user = await createTestUser({ isAdmin: true });
    const repo = await createTestRepository();
    const loser = await createTestPlace({ placeCode: "nl-ac-l" });
    const survivor = await createTestPlace({ id: crypto.randomUUID(), placeCode: "nl-ac-s" });
    const d1 = await description(repo.id);
    const d2 = await description(repo.id);
    const moved = await placeLink(d1, loser.id, "created", "possible");
    const kept = await placeLink(d2, survivor.id, "mentioned", "probable");
    const dropped = await placeLink(d2, loser.id, "mentioned", "possible");
    const { action } = await import("../../app/routes/_auth.admin.places.$id.merge");
    const res: any = await action({
      request: form(`/admin/places/${loser.id}/merge`, {
        _action: "merge",
        reason: "same place",
        loserId: loser.id,
        survivorId: survivor.id,
        linkIds: JSON.stringify([moved, dropped]),
        _updatedAt: String(loser.updatedAt),
      }),
      context: buildContext(makeUserContext({ id: user.id, isAdmin: true })),
      params: { id: loser.id },
    } as any);
    expect(res.status).toBe(302);
    expect(await certaintyOf("description_places", moved)).toBe("possible");
    expect(await certaintyOf("description_places", kept)).toBe("possible");
    expect(await exists("description_places", dropped)).toBe(false);
  });
});

/* @version v0.11.0 */
