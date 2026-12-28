/**
 * Tests — related descriptions in the description editor
 *
 * This suite pins, through the description editor's loader and action
 * against the test D1, the links between related descriptions:
 *
 *   - a link added on A is listed by the loader of B, and removed from
 *     B, it is gone from both;
 *   - a description of another workspace, posted as the target, is not
 *     found, and nothing is written; a link to the description itself
 *     and a second link for the pair are refused with their messages;
 *   - a person without the records area's work gets 403 on every
 *     intent; with the authorities capability off, the intents work;
 *   - the search answers at most 20, never the description itself nor
 *     another workspace's;
 *   - the read-only list shows each related description by code and
 *     title, opening it, without the add and remove controls, which the
 *     editing list shows.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider, createRoutesStub } from "react-router";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, seedFederations, seedTenants, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as T2 } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action, loader } from "../../app/routes/_auth.admin.descriptions.$id";
import { RelatedDescriptions } from "../../app/components/descriptions/related-descriptions";
import enDescriptions from "../../app/locales/en/descriptions";
import enCommon from "../../app/locales/en/common";

const db = () => drizzle(env.DB, { schema });

let editor: User;
let A: string;
let B: string;
let OTHER: string;

function context(user: User, authoritiesEnabled = true): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, authoritiesEnabled }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function post(id: string, fields: Record<string, string>, user: User = editor, authoritiesEnabled = true): Promise<any> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const out = await action({
    request: new Request(`http://neogranadina.fisqua.test/admin/descriptions/${id}`, { method: "POST", body: form }),
    context: context(user, authoritiesEnabled),
    params: { id },
  } as any).catch((thrown: unknown) => thrown);
  if (out instanceof Response) return out.headers.get("content-type")?.includes("json") ? await out.json() : out;
  return out;
}

async function load(id: string): Promise<any> {
  return loader({ request: new Request(`http://neogranadina.fisqua.test/admin/descriptions/${id}`), context: context(editor), params: { id } } as any);
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  await seedFederations();
  await seedTenants();
  const row = await createTestUser({ tenantId: T });
  editor = makeUserContext({ id: row.id, tenantId: T, isRecordsAdmin: true });
  const repo = await createTestRepository({ tenantId: T, code: "repo-rel" });
  const repo2 = await createTestRepository({ tenantId: T2, code: "repo-rel2" });
  A = (await createTestDescription({ tenantId: T, repositoryId: repo.id, referenceCode: "co-r-1", title: "Pleito uno" })).id;
  B = (await createTestDescription({ tenantId: T, repositoryId: repo.id, referenceCode: "co-r-2", title: "Pleito dos" })).id;
  OTHER = (await createTestDescription({ tenantId: T2, repositoryId: repo2.id, referenceCode: "co-r-3", title: "Pleito ajeno" })).id;
});

describe("adding and removing", () => {
  it("a link added on A is listed on B, and removed from B it is gone from both", async () => {
    expect(await post(A, { _action: "link_description", toId: B })).toEqual({ ok: true, message: "description_linked" });
    const onB = await load(B);
    expect(onB.descriptionLinks.map((l: any) => [l.id, l.referenceCode, l.title])).toEqual([[A, "co-r-1", "Pleito uno"]]);
    expect(await post(B, { _action: "remove_description_link", linkId: onB.descriptionLinks[0].linkId })).toEqual({ ok: true, message: "description_link_removed" });
    expect((await load(A)).descriptionLinks).toEqual([]);
    expect((await load(B)).descriptionLinks).toEqual([]);
    expect(await db().select().from(schema.descriptionLinks).all()).toEqual([]);
  });

  it("refuses another workspace's description, the description itself, a second link, and a removal of nothing", async () => {
    expect(await post(A, { _action: "link_description", toId: OTHER })).toEqual({ ok: false, error: "not_found" });
    expect(await post(A, { _action: "link_description", toId: A })).toEqual({ ok: false, error: "self" });
    await post(A, { _action: "link_description", toId: B });
    expect(await post(B, { _action: "link_description", toId: A })).toEqual({ ok: false, error: "duplicate" });
    expect(await post(A, { _action: "remove_description_link", linkId: "no-such" })).toEqual({ ok: false, error: "not_linked" });
    expect(await post(A, { _action: "link_description" })).toEqual({ ok: false, error: "generic" });
    expect(await db().select().from(schema.descriptionLinks).all()).toHaveLength(1);
  });

  it("refuses an editor page of another workspace's description", async () => {
    const out = await post(OTHER, { _action: "link_description", toId: A });
    expect(out).toBeInstanceOf(Response);
    expect((out as Response).status).toBe(404);
    expect(await db().select().from(schema.descriptionLinks).all()).toEqual([]);
  });

  it("works with the authorities capability off", async () => {
    expect(await post(A, { _action: "link_description", toId: B }, editor, false)).toEqual({ ok: true, message: "description_linked" });
    const [row] = await db().select().from(schema.descriptionLinks).all();
    expect(await post(A, { _action: "search_related_descriptions", q: "Pleito" }, editor, false)).toEqual({ q: "Pleito", results: [] });
    expect(await post(A, { _action: "remove_description_link", linkId: row.id }, editor, false)).toEqual({ ok: true, message: "description_link_removed" });
  });

  it("answers 403 on every intent to a person without the records area's work", async () => {
    const row = await createTestUser({ tenantId: T });
    const outsider = makeUserContext({ id: row.id, tenantId: T, isAuthoritiesAdmin: true });
    const intents: Array<Record<string, string>> = [
      { _action: "link_description", toId: B },
      { _action: "remove_description_link", linkId: "x" },
      { _action: "search_related_descriptions", q: "Pleito" },
    ];
    for (const fields of intents) {
      const out = await post(A, fields, outsider);
      expect(out).toBeInstanceOf(Response);
      expect((out as Response).status).toBe(403);
    }
    expect(await db().select().from(schema.descriptionLinks).all()).toEqual([]);
  });
});

describe("search", () => {
  it("answers at most 20, never the description itself nor another workspace's", async () => {
    const repo = (await db().select().from(schema.repositories).all()).find((r) => r.code === "repo-rel")!;
    for (let i = 0; i < 24; i += 1) await createTestDescription({ tenantId: T, repositoryId: repo.id, referenceCode: `co-s-${String(i).padStart(2, "0")}`, title: "Pleito" });
    const { results } = await post(A, { _action: "search_related_descriptions", q: "Pleito" });
    expect(results).toHaveLength(20);
    expect(results.map((r: any) => r.id)).not.toContain(A);
    expect(results.map((r: any) => r.id)).not.toContain(OTHER);
    expect(Object.keys(results[0]).sort()).toEqual(["descriptionLevel", "id", "referenceCode", "title"]);
    expect(await post(A, { _action: "search_related_descriptions", q: "P" })).toEqual({ q: "P", results: [] });
    // The answer names the query it answers, trimmed.
    expect((await post(A, { _action: "search_related_descriptions", q: "  Pleito " })).q).toBe("Pleito");
  });
});

describe("the list", () => {
  async function render(props: Record<string, unknown>): Promise<string> {
    const inst = i18next.createInstance();
    await (inst.init as (opts: unknown) => Promise<unknown>)({
      lng: "en",
      defaultNS: "common",
      resources: { en: { descriptions_admin: enDescriptions, common: enCommon } },
      interpolation: { escapeValue: false },
    });
    const Stub = createRoutesStub([{ path: "/admin/descriptions/:id", Component: () => React.createElement(RelatedDescriptions, props as never) }]);
    return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/admin/descriptions/d-1"] })));
  }
  const links = [{ linkId: "l-1", id: "d-2", referenceCode: "co-r-2", title: "Pleito dos" }];

  it("read-only, lists each related description by code and title, opening it, without controls", async () => {
    const html = await render({ descriptionId: "d-1", links, isEditing: false, label: "Related descriptions" });
    expect(html).toContain("co-r-2");
    expect(html).toContain("Pleito dos");
    expect(html).toContain('href="/admin/descriptions/d-2"');
    expect(html).not.toContain(enDescriptions.related_description_add);
    expect(html).not.toContain(enDescriptions.remove_link_button);
  });

  it("editing, offers the add control and Remove on each row", async () => {
    const html = await render({ descriptionId: "d-1", links, isEditing: true, label: "Related descriptions" });
    expect(html).toContain(enDescriptions.related_description_add);
    expect(html).toContain(enDescriptions.remove_link_button);
  });
});

// @version v0.12.0
