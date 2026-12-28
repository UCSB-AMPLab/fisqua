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
 *   - a survivor's link that is already the less certain is left as it is;
 *   - both workbenches send as many statements for 2 moved links as for
 *     40, every statement counted, a batch's included, each moved link
 *     journalled;
 *   - a merge of 166 collisions and one move, more than one request may
 *     write, is refused on either workbench before anything is written
 *     (`too_large`);
 *   - a merge whose chosen link is gone since the read is refused as a
 *     conflict, and nothing moves.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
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
  it("the place and entity workbenches send the same number of statements for 2 moved links as for 40", async () => {
    const user = await createTestUser({ isAdmin: true });
    const repo = await createTestRepository();
    const counted = () => {
      // Every statement prepared counts, a batch's included: D1 counts each one against the request.
      const box = { n: 0 };
      const DB = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") return (q: string) => ((box.n += 1), target.prepare(q));
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return { box, DB };
    };
    const run = async (kind: "place" | "entity", n: number, tag: string) => {
      const loser = kind === "place" ? await createTestPlace({ placeCode: `nl-gr-l${tag}` }) : await createTestEntity({ entityCode: `ne-gr-l${tag}` });
      const survivor = kind === "place" ? await createTestPlace({ id: crypto.randomUUID(), placeCode: `nl-gr-s${tag}` }) : await createTestEntity({ entityCode: `ne-gr-s${tag}` });
      const ids: string[] = [];
      for (let i = 0; i < n; i += 1) {
        const d = await description(repo.id);
        ids.push(kind === "place" ? await placeLink(d, loser.id, "created", null) : await entityLink(d, loser.id, "creator", null));
      }
      const { box, DB } = counted();
      const ctx = buildContext(makeUserContext({ id: user.id, isAdmin: true }));
      (ctx as any).cloudflare = { env: { ...env, DB } };
      const action = kind === "place" ? (await import("../../app/routes/_auth.admin.places.$id.merge")).action : withEvidence((await import("../../app/routes/_auth.admin.entities.$id.merge")).action);
      const fields: Record<string, string> = {
        _action: "merge",
        reason: "same record",
        loserId: loser.id,
        survivorId: survivor.id,
        linkIds: JSON.stringify(ids),
        _updatedAt: String(loser.updatedAt),
      };
      const res: any = await action({
        request: form(`/admin/${kind === "place" ? "places" : "entities"}/${loser.id}/merge`, fields),
        context: ctx,
        params: { id: loser.id },
      } as any);
      expect(res.status).toBe(302);
      // Every chosen link moved, each with its unlink and link rows.
      const table = kind === "place" ? "description_places" : "description_entities";
      const pointer = kind === "place" ? "place_id" : "entity_id";
      const chosen = JSON.stringify(ids);
      expect((await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE id IN (SELECT value FROM json_each(?)) AND ${pointer} = ?`).bind(chosen, survivor.id).first<{ n: number }>())!.n).toBe(n);
      for (const k of ["unlink", "link"]) {
        const rows = await env.DB.prepare("SELECT count(*) AS n FROM changelog WHERE kind = ? AND json_extract(diff, '$.id') IN (SELECT value FROM json_each(?))").bind(k, chosen).first<{ n: number }>();
        expect(rows!.n).toBe(n);
      }
      return box.n;
    };
    for (const kind of ["place", "entity"] as const) {
      expect(await run(kind, 40, `${kind[0]}b`)).toBe(await run(kind, 2, `${kind[0]}a`));
    }
  });

  it("refuses a merge of 166 collisions and one move on either workbench, weighed before anything is written", async () => {
    const user = await createTestUser({ isAdmin: true });
    const repo = await createTestRepository();
    for (const kind of ["place", "entity"] as const) {
      const loser = kind === "place" ? await createTestPlace({ placeCode: "nl-big-l" }) : await createTestEntity({ entityCode: "ne-big-l" });
      const survivor = kind === "place" ? await createTestPlace({ id: crypto.randomUUID(), placeCode: "nl-big-s" }) : await createTestEntity({ entityCode: "ne-big-s" });
      const link = (d: string, record: string) => (kind === "place" ? placeLink(d, record, "created", null) : entityLink(d, record, "creator", null));
      const ids: string[] = [];
      // 166 descriptions linked to both records in the same role: each loser link collides and is dropped.
      for (let i = 0; i < 166; i += 1) {
        const d = await description(repo.id);
        await link(d, survivor.id);
        ids.push(await link(d, loser.id));
      }
      // One more that moves.
      ids.push(await link(await description(repo.id), loser.id));
      const ctx = buildContext(makeUserContext({ id: user.id, isAdmin: true }));
      const action = kind === "place" ? (await import("../../app/routes/_auth.admin.places.$id.merge")).action : withEvidence((await import("../../app/routes/_auth.admin.entities.$id.merge")).action);
      const res: any = await action({
        request: form(`/admin/${kind === "place" ? "places" : "entities"}/${loser.id}/merge`, {
          _action: "merge",
          reason: "same record",
          loserId: loser.id,
          survivorId: survivor.id,
          linkIds: JSON.stringify(ids),
          _updatedAt: String(loser.updatedAt),
        }),
        context: ctx,
        params: { id: loser.id },
      } as any);
      expect(res).toEqual({ ok: false, error: "too_large" });
      const table = kind === "place" ? "description_places" : "description_entities";
      const pointer = kind === "place" ? "place_id" : "entity_id";
      expect((await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${pointer} = ?`).bind(loser.id).first<{ n: number }>())!.n).toBe(167);
      expect((await env.DB.prepare(`SELECT merged_into AS m FROM ${kind === "place" ? "places" : "entities"} WHERE id = ?`).bind(loser.id).first<{ m: string | null }>())!.m).toBeNull();
      expect((await env.DB.prepare("SELECT count(*) AS n FROM changelog WHERE record_id = ?").bind(loser.id).first<{ n: number }>())!.n).toBe(0);
    }
  });

  it("refuses a merge as a conflict when a chosen link is gone, and moves nothing", async () => {
    const user = await createTestUser({ isAdmin: true });
    const repo = await createTestRepository();
    const { action } = await import("../../app/routes/_auth.admin.places.$id.merge");
    const loser = await createTestPlace({ placeCode: "nl-gone-l" });
    const survivor = await createTestPlace({ id: crypto.randomUUID(), placeCode: "nl-gone-s" });
    const kept = await placeLink(await description(repo.id), loser.id, "created", null);
    const gone = await placeLink(await description(repo.id), loser.id, "created", null);
    await env.DB.prepare("DELETE FROM description_places WHERE id = ?").bind(gone).run();
    const res: any = await action({
      request: form(`/admin/places/${loser.id}/merge`, { _action: "merge", reason: "same place", loserId: loser.id, survivorId: survivor.id, linkIds: JSON.stringify([kept, gone]), _updatedAt: String(loser.updatedAt) }),
      context: buildContext(makeUserContext({ id: user.id, isAdmin: true })),
      params: { id: loser.id },
    } as any);
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect(await env.DB.prepare("SELECT place_id AS p FROM description_places WHERE id = ?").bind(kept).first()).toEqual({ p: loser.id });
    expect(await env.DB.prepare("SELECT merged_into AS m FROM places WHERE id = ?").bind(loser.id).first()).toEqual({ m: null });
  });
});

/* @version v0.12.0 */
