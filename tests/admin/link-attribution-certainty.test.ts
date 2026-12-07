/**
 * Tests — attribution certainty on a link, from the link forms
 *
 * This suite pins that each link form of the description page, the
 * entity page and the place page sets and clears a link's
 * `attribution_certainty` (migration 0143):
 *
 *   - a new link takes `probable` or `possible` from the form, and NULL
 *     when the form sends the empty string or no such field;
 *   - an edit sets the value, and clears it with the empty string;
 *   - an edit whose form sends no such field keeps the stored value;
 *   - any other value, `relation_certainty`'s among them, is refused
 *     with the generic error and nothing is written;
 *   - an entity link's `relation_certainty` is never touched.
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
import {
  applyMigrations,
  cleanDatabase,
  seedFederations,
  seedTenants,
  DEFAULT_TEST_TENANT_ID,
  DEFAULT_TEST_FEDERATION_ID,
} from "../helpers/db";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { createTestUser } from "../helpers/auth";
import { roleSetRows, seedRoleLists } from "../helpers/vocabulary";
import { tenantContext, userContext } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action as descriptionAction } from "../../app/routes/_auth.admin.descriptions.$id";
import { action as entityAction } from "../../app/routes/_auth.admin.entities.$id";
import { action as placeAction } from "../../app/routes/_auth.admin.places.$id";
import { NEOGRANADINA_ROLES } from "../../scripts/data/vocabularies/neogranadina-roles";

const A = DEFAULT_TEST_TENANT_ID;
const F = DEFAULT_TEST_FEDERATION_ID;
const db = () => drizzle(env.DB, { schema });

let userId: string;
let world: { desc: string; entity: string; other: string; place: string; otherPlace: string };

function context(): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, makeUserContext({ id: userId, tenantId: A, isAdmin: true }));
  ctx.set(tenantContext, makeTenantContext({ id: A }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function post(action: (args: any) => Promise<unknown>, id: string, fields: Record<string, string>): Promise<any> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return action({
    request: new Request("http://neogranadina.fisqua.test/admin/x", { method: "POST", body: form }),
    context: context(),
    params: { id },
  });
}

const entityLinks = () => db().select().from(schema.descriptionEntities).all();
const placeLinks = () => db().select().from(schema.descriptionPlaces).all();

async function entityLink(role: string, entityId = world.entity): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO description_entities (id, description_id, entity_id, role, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 0, '{}', ?)",
  ).bind(id, world.desc, entityId, role, Date.now()).run();
  return id;
}

async function placeLink(role: string, placeId = world.place): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO description_places (id, description_id, place_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(id, world.desc, placeId, role, Date.now()).run();
  return id;
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  await seedFederations();
  await seedTenants();
  await seedRoleLists(F, [
    ...roleSetRows(NEOGRANADINA_ROLES),
  ]);
  userId = (await createTestUser({ tenantId: A, isAdmin: true })).id;
  const repo = await createTestRepository({ tenantId: A, code: "repo-link-certainty" });
  world = {
    desc: (await createTestDescription({ tenantId: A, repositoryId: repo.id })).id,
    entity: (await createTestEntity({ entityCode: "ne-ac-1" })).id,
    other: (await createTestEntity({ entityCode: "ne-ac-2" })).id,
    place: (await createTestPlace({ placeCode: "nl-ac-1" })).id,
    otherPlace: (await createTestPlace({ placeCode: "nl-ac-2" })).id,
  };
});

const certaintyOf = async (table: "description_entities" | "description_places", id: string) =>
  (await env.DB.prepare(`SELECT attribution_certainty AS v FROM ${table} WHERE id = ?`).bind(id).first<{ v: string | null }>())?.v;

describe("attribution certainty from the link forms", () => {
  it("creates links with the certainty the form gives, from each page", async () => {
    expect(await post(descriptionAction, world.desc, {
      _action: "link_entity", descriptionId: world.desc, entityId: world.entity, role: "creator", attributionCertainty: "probable",
    })).toMatchObject({ ok: true });
    expect(await post(entityAction, world.other, {
      _action: "link_description", descriptionId: world.desc, role: "creator", attributionCertainty: "possible",
    })).toMatchObject({ ok: true });
    expect(await post(descriptionAction, world.desc, {
      _action: "link_place", descriptionId: world.desc, placeId: world.place, role: "created", attributionCertainty: "possible",
    })).toMatchObject({ ok: true });
    expect(await post(placeAction, world.otherPlace, {
      _action: "link_description", descriptionId: world.desc, role: "created", attributionCertainty: "",
    })).toMatchObject({ ok: true });
    const entity = Object.fromEntries((await entityLinks()).map((l) => [l.entityId, l.attributionCertainty]));
    expect(entity).toEqual({ [world.entity]: "probable", [world.other]: "possible" });
    const place = Object.fromEntries((await placeLinks()).map((l) => [l.placeId, l.attributionCertainty]));
    expect(place).toEqual({ [world.place]: "possible", [world.otherPlace]: null });
  });

  it("creates a link with no certainty when the form sends none", async () => {
    expect(await post(descriptionAction, world.desc, {
      _action: "link_entity", descriptionId: world.desc, entityId: world.entity, role: "creator",
    })).toMatchObject({ ok: true });
    expect(await post(descriptionAction, world.desc, {
      _action: "link_place", descriptionId: world.desc, placeId: world.place, role: "created",
    })).toMatchObject({ ok: true });
    expect((await entityLinks())[0].attributionCertainty).toBeNull();
    expect((await placeLinks())[0].attributionCertainty).toBeNull();
  });

  it("sets and clears the certainty from the description page's edits", async () => {
    const e = await entityLink("creator");
    const p = await placeLink("created");
    await env.DB.prepare("UPDATE description_entities SET relation_certainty = 'doubtful' WHERE id = ?").bind(e).run();
    expect(await post(descriptionAction, world.desc, { _action: "update_entity_link", linkId: e, role: "creator", attributionCertainty: "possible" }))
      .toMatchObject({ ok: true });
    expect(await post(descriptionAction, world.desc, { _action: "update_place_link", linkId: p, role: "created", attributionCertainty: "probable" }))
      .toMatchObject({ ok: true });
    expect(await certaintyOf("description_entities", e)).toBe("possible");
    expect(await certaintyOf("description_places", p)).toBe("probable");
    // An edit that sends no such field keeps the value.
    expect(await post(descriptionAction, world.desc, { _action: "update_entity_link", linkId: e, role: "creator", honorific: "Don" }))
      .toMatchObject({ ok: true });
    expect(await post(descriptionAction, world.desc, { _action: "update_place_link", linkId: p, role: "created" }))
      .toMatchObject({ ok: true });
    expect(await certaintyOf("description_entities", e)).toBe("possible");
    expect(await certaintyOf("description_places", p)).toBe("probable");
    // The empty string clears it.
    expect(await post(descriptionAction, world.desc, { _action: "update_entity_link", linkId: e, role: "creator", attributionCertainty: "" }))
      .toMatchObject({ ok: true });
    expect(await post(descriptionAction, world.desc, { _action: "update_place_link", linkId: p, role: "created", attributionCertainty: "" }))
      .toMatchObject({ ok: true });
    expect(await certaintyOf("description_entities", e)).toBeNull();
    expect(await certaintyOf("description_places", p)).toBeNull();
    expect((await entityLinks())[0].relationCertainty).toBe("doubtful");
  });

  it("sets and clears the certainty from the entity and place pages' edits", async () => {
    const e = await entityLink("creator");
    const p = await placeLink("created");
    expect(await post(entityAction, world.entity, { _action: "edit_description_link", linkId: e, role: "creator", attributionCertainty: "probable" }))
      .toMatchObject({ ok: true });
    expect(await post(placeAction, world.place, { _action: "edit_description_link", linkId: p, role: "created", attributionCertainty: "possible" }))
      .toMatchObject({ ok: true });
    expect(await certaintyOf("description_entities", e)).toBe("probable");
    expect(await certaintyOf("description_places", p)).toBe("possible");
    expect(await post(entityAction, world.entity, { _action: "edit_description_link", linkId: e, role: "creator", roleNote: "a note" }))
      .toMatchObject({ ok: true });
    expect(await certaintyOf("description_entities", e)).toBe("probable");
    expect(await post(entityAction, world.entity, { _action: "edit_description_link", linkId: e, role: "creator", attributionCertainty: "" }))
      .toMatchObject({ ok: true });
    expect(await post(placeAction, world.place, { _action: "edit_description_link", linkId: p, role: "created", attributionCertainty: "" }))
      .toMatchObject({ ok: true });
    expect(await certaintyOf("description_entities", e)).toBeNull();
    expect(await certaintyOf("description_places", p)).toBeNull();
  });

  it("refuses any other value with the generic error, and writes nothing", async () => {
    const refused = { ok: false, error: "generic" };
    for (const bad of ["doubtful", "certain", "Probable"]) {
      expect(await post(descriptionAction, world.desc, {
        _action: "link_entity", descriptionId: world.desc, entityId: world.entity, role: "creator", attributionCertainty: bad,
      })).toMatchObject({ ok: false });
      expect(await post(descriptionAction, world.desc, {
        _action: "link_place", descriptionId: world.desc, placeId: world.place, role: "created", attributionCertainty: bad,
      })).toMatchObject({ ok: false });
      expect(await post(entityAction, world.entity, { _action: "link_description", descriptionId: world.desc, role: "creator", attributionCertainty: bad }))
        .toMatchObject(refused);
      expect(await post(placeAction, world.place, { _action: "link_description", descriptionId: world.desc, role: "created", attributionCertainty: bad }))
        .toMatchObject(refused);
    }
    expect(await entityLinks()).toHaveLength(0);
    expect(await placeLinks()).toHaveLength(0);
    const e = await entityLink("creator");
    const p = await placeLink("created");
    expect(await post(descriptionAction, world.desc, { _action: "update_entity_link", linkId: e, role: "creator", honorific: "Don", attributionCertainty: "doubtful" }))
      .toMatchObject({ ok: false });
    expect(await post(descriptionAction, world.desc, { _action: "update_place_link", linkId: p, role: "created", attributionCertainty: "doubtful" }))
      .toMatchObject({ ok: false });
    expect(await post(entityAction, world.entity, { _action: "edit_description_link", linkId: e, role: "creator", roleNote: "x", attributionCertainty: "doubtful" }))
      .toMatchObject(refused);
    expect(await post(placeAction, world.place, { _action: "edit_description_link", linkId: p, role: "created", roleNote: "x", attributionCertainty: "doubtful" }))
      .toMatchObject(refused);
    const [link] = await entityLinks();
    expect(link.honorific).toBeNull();
    expect(link.roleNote).toBeNull();
    expect(link.attributionCertainty).toBeNull();
    expect((await placeLinks())[0]).toMatchObject({ roleNote: null, attributionCertainty: null });
  });
});

// @version v0.11.0
