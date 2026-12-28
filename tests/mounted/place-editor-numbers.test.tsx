/**
 * Tests — the place editor posts what was typed, and invalid numbers stay invalid
 *
 * This suite mounts the place page (`_auth.admin.places.$id`) in a
 * LinkeDOM document, opens its editor, types into the latitude,
 * longitude and radius inputs, and reads the fields the editor's form
 * would submit. It pins that:
 *
 *   - a tiny value is posted digit for digit as a plain decimal: a
 *     latitude of -0.0000001 and a radius of 0.0004 km (0.4 m);
 *   - an overflowing entry (`1e309`, or digits past what a number holds)
 *     and trailing text (`12abc`) are posted as `invalid`, never as a
 *     blank field, which the action would take as a removal; the place
 *     action answers each with a field error;
 *   - the editor's form, submitted, reaches the place action with the
 *     fields it generated: the route's action captures the request and
 *     passes it to the real `action` of `_auth.admin.places.$id`, on a
 *     D1 database that Miniflare holds in memory, built from every file
 *     in `drizzle/`. A tiny latitude and radius are saved as typed; an
 *     overflowing latitude is refused with a field error and nothing is
 *     saved.
 *
 * Miniflare is stopped when the suite ends.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import React, { act } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub, RouterContextProvider } from "react-router";
import { Miniflare } from "miniflare";
import { drizzle } from "drizzle-orm/d1";
import { mount, mountDom, settle, submit, typeInto } from "./dom";

// The test helpers read the database from `cloudflare:test`; here it is Miniflare's, set once it starts.
const testEnv = vi.hoisted(() => ({ DB: undefined as unknown as D1Database }));
vi.mock("cloudflare:test", () => ({ env: testEnv }));

// The maps draw nothing here (MapLibre needs a browser); the inputs beside them are what is tested.
vi.mock("../../app/components/admin/place-maps", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PlaceMapPreview: () => null,
  CoordinateMapEditor: () => null,
  NoCoordinatesWell: () => null,
}));

let Page: React.ComponentType<any>;
let resources: any;

const place = {
  id: "6a0c3c1e-5b7d-4c55-9a64-3f2a1d9e8b70",
  tenantId: "t-1",
  label: "Tunja",
  displayName: "Tunja",
  placeCode: "nl-aaaa01",
  placeType: "city",
  nameVariants: "[]",
  parentId: null,
  latitude: 5.5353,
  longitude: -73.3678,
  coordinatePrecision: "approximate",
  uncertaintyM: 2000,
  locationText: null,
  tgnId: null,
  hgisId: null,
  whgId: null,
  notes: null,
  internalNotes: null,
  mergedInto: null,
  updatedAt: 1,
};

const loaderData = {
  proposeChange: false,
  changeProposals: [],
  queriesEnabled: false,
  place,
  holdingHandlists: 0,
  descLinkCount: 0,
  entryLinkCount: 0,
  mergeTarget: null,
  mergeBand: null,
  splitIntoBand: null,
  splitFromBand: null,
  links: [],
  total: 0,
  allCount: 0,
  roleCounts: [],
  repoCounts: [],
  repoSpan: null,
  roles: { placeOptions: [{ value: "created", label: "Created" }], labels: {}, options: [] },
  wl: { dq: "", role: "", repo: "", sort: "ref", size: 25, page: 1 },
  conflictDraft: null,
  maptilerKey: "",
};

let miniflare: Miniflare | null = null;

beforeAll(async () => {
  mountDom("http://localhost/admin/places/6a0c3c1e-5b7d-4c55-9a64-3f2a1d9e8b70");
  // LinkeDOM has no constraint validation; the message a field is given is kept on it.
  (globalThis as any).HTMLInputElement.prototype.setCustomValidity ??= function (this: any, message: string) {
    this.validationMessage = message;
  };
  Page = (await import("../../app/routes/_auth.admin.places.$id")).default as React.ComponentType<any>;
  resources = (await import("../../app/locales")).default;
});

afterAll(async () => {
  await miniflare?.dispose();
});

/** Mounts the page, opens the editor, and gives its form's fields; a submitted form goes to `action` when one is given. */
async function openEditor(action?: (request: Request) => Promise<unknown>) {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([
    {
      path: "/admin/places/:id",
      Component: () => React.createElement(Page, { loaderData, params: { id: "6a0c3c1e-5b7d-4c55-9a64-3f2a1d9e8b70" }, matches: [] }),
      ...(action ? { action: ({ request }: { request: Request }) => action(request) } : {}),
    },
  ]);
  const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/admin/places/6a0c3c1e-5b7d-4c55-9a64-3f2a1d9e8b70"] })));
  await settle();
  const edit = (Array.from(page.container.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.trim() === "Edit place");
  expect(edit).toBeDefined();
  await act(async () => edit!.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
  await settle();
  const input = (id: string) => page.container.querySelector(`#${id}`) as HTMLInputElement;
  const posted = () => {
    const form = page.container.querySelector('input[name="_action"][value="update"]')!.closest("form")!;
    const data = new FormData(form as any);
    return { latitude: data.get("latitude"), longitude: data.get("longitude"), uncertaintyM: data.get("uncertaintyM") };
  };
  const form = () => page.container.querySelector('input[name="_action"][value="update"]')!.closest("form")!;
  return { page, input, posted, form };
}

/**
 * The place of `loaderData` in a workspace of a Miniflare D1 database
 * built from every migration file, and an action that captures each
 * update the page submits and passes it to the place route's action as
 * an authorities admin of the workspace.
 */
async function placeAction() {
  miniflare = new Miniflare({ modules: true, script: "export default { fetch() { return new Response(null); } };", d1Databases: { DB: "place-editor" } });
  const DB = (await miniflare.getD1Database("DB")) as unknown as D1Database;
  testEnv.DB = DB;
  const { migrationBatch, migrationNames } = await import("../helpers/migration-file");
  for (const file of migrationNames()) await DB.batch(migrationBatch(file));
  const { DEFAULT_TEST_TENANT_ID, DEFAULT_TEST_FEDERATION_ID } = await import("../helpers/db");
  const { makeTenantContext, makeUserContext } = await import("../helpers/context");
  const schema = await import("../../app/db/schema");
  const db = drizzle(DB);
  await db.insert(schema.users).values({ id: "u-admin", tenantId: DEFAULT_TEST_TENANT_ID, email: "admin@example.test", isAdmin: true, isAuthoritiesAdmin: true, createdAt: 1, updatedAt: 1 } as any);
  const { mergedInto: _merged, internalNotes: _internal, ...columns } = place;
  await db.insert(schema.places).values({ ...columns, tenantId: DEFAULT_TEST_TENANT_ID, federationId: DEFAULT_TEST_FEDERATION_ID, createdAt: 1 } as any);
  const { userContext, tenantContext } = await import("../../app/context");
  const { action } = await import("../../app/routes/_auth.admin.places.$id");
  const updates: Array<{ fields: Record<string, string>; result: any }> = [];
  const capture = async (request: Request) => {
    const fields = Object.fromEntries((await request.clone().formData()).entries()) as Record<string, string>;
    const ctx = new RouterContextProvider();
    ctx.set(userContext, makeUserContext({ id: "u-admin", isAdmin: true, isAuthoritiesAdmin: true, standing: "cataloguer" } as any));
    ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID }));
    (ctx as any).cloudflare = { env: testEnv };
    const result = await (action as any)({ request, context: ctx, params: { id: place.id } });
    if (fields._action === "update") updates.push({ fields, result });
    return result;
  };
  // Miniflare answers in its own process: wait, for at most ten seconds, until the action has answered `n` updates.
  const answered = async (n: number) => {
    for (let i = 0; i < 200 && updates.length < n; i += 1) await settle(50);
  };
  const stored = async () => (await DB.prepare("SELECT latitude, longitude, uncertainty_m AS r FROM places WHERE id = '6a0c3c1e-5b7d-4c55-9a64-3f2a1d9e8b70'").first())!;
  return { capture, updates, stored, answered };
}

describe("the place editor's numbers", () => {
  it("posts what the editor read, and a tiny value digit for digit", async () => {
    const { page, input, posted } = await openEditor();
    expect(posted()).toEqual({ latitude: "5.5353", longitude: "-73.3678", uncertaintyM: "2000" });
    await typeInto(input("coord-lat"), "-0.0000001");
    await typeInto(input("coord-radius"), "0.0004");
    expect(posted()).toEqual({ latitude: "-0.0000001", longitude: "-73.3678", uncertaintyM: "0.4" });
    // A comma as the decimal mark reads too.
    await typeInto(input("coord-lng"), "-74,0817");
    expect(posted().longitude).toBe("-74.0817");
    await page.unmount();
  });

  it("posts an overflowing or mistyped number as invalid, never as a blank field", async () => {
    const { page, input, posted } = await openEditor();
    await typeInto(input("coord-lat"), "1e309");
    await typeInto(input("coord-lng"), `1${"0".repeat(400)}`);
    await typeInto(input("coord-radius"), "1e309");
    expect(posted()).toEqual({ latitude: "invalid", longitude: "invalid", uncertaintyM: "invalid" });
    await typeInto(input("coord-lat"), "12abc");
    expect(posted().latitude).toBe("invalid");
    expect(page.container.textContent).toContain("Type a decimal number");
    // The browser holds the form back too.
    expect((input("coord-lat") as any).validationMessage).toBe("Type a decimal number, such as 4.6097 or -74.0817.");
    // Cleared, a coordinate is posted blank: that, and only that, removes it.
    await typeInto(input("coord-lat"), "");
    expect(posted().latitude).toBe("");
    await page.unmount();
  });

  it("submits the editor's own fields to the place action: a tiny value is saved as typed, an overflowing one refused", async () => {
    const { capture, updates, stored, answered } = await placeAction();
    const first = await openEditor(capture);
    await typeInto(first.input("coord-lat"), "-0.0000001");
    await typeInto(first.input("coord-radius"), "0.0004");
    await submit(first.form());
    await answered(1);
    expect(updates).toHaveLength(1);
    expect(updates[0].fields).toMatchObject({ latitude: "-0.0000001", longitude: "-73.3678", uncertaintyM: "0.4" });
    expect(updates[0].result).toMatchObject({ ok: true });
    expect(await stored()).toEqual({ latitude: -0.0000001, longitude: -73.3678, r: 0.4 });
    await first.page.unmount();

    // The same editor, opened on what was saved, with an overflowing latitude typed.
    const saved = (await testEnv.DB.prepare("SELECT updated_at AS u FROM places WHERE id = ?").bind(place.id).first<{ u: number }>())!.u;
    Object.assign(place, { latitude: -0.0000001, uncertaintyM: 0.4, updatedAt: saved });
    const second = await openEditor(capture);
    await typeInto(second.input("coord-lat"), "1e309");
    await submit(second.form());
    await answered(2);
    expect(updates).toHaveLength(2);
    expect(updates[1].fields.latitude).toBe("invalid");
    expect(updates[1].result.ok).toBe(false);
    expect(Object.keys(updates[1].result.errors)).toContain("latitude");
    expect(await stored()).toEqual({ latitude: -0.0000001, longitude: -73.3678, r: 0.4 });
    await second.page.unmount();
  });
});

// @version v0.12.0
