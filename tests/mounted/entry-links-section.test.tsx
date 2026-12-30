/**
 * Tests — the people and places section of the project description editor
 *
 * The project description editor's form (`DescriptionForm`) shows the
 * people and places linked to the entry in its last section. This suite
 * mounts the form in a LinkeDOM document and pins that:
 *
 *   - the section lists the entry's people and places with their roles,
 *     in place of the old "available soon" line;
 *   - whoever may edit the links gets the linkers' add buttons, and the
 *     record search names the entry (`entryId`); with no match, "Propose
 *     a new record…" hands the typed name to the page, and the proposal
 *     window cites the entry (`citedEntryId`);
 *   - a removal sends back the link as the page read it (`asRead`), and
 *     its confirmation closes when the page reloads the link with other
 *     values;
 *   - a reorder sends the order shown and the order wanted, every link;
 *   - on an approved entry, a link with a refused role offers only its
 *     role to change, and nothing can be added; a link to a record no
 *     longer available in the workspace is shown unnamed, with only its removal,
 *     which sends it back as read, and whose confirmation closes when the
 *     page reloads the link with other values;
 *   - anyone else reads the links, with no add buttons, and an entry
 *     with no links says so;
 *   - a workspace without shared records shows no section.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import React, { act } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import { mount, mountDom, settle, typeInto } from "./dom";
import type { RolePickers } from "../../app/lib/role-options";

let Form: React.ComponentType<any>;
let resources: any;
const loads: string[] = [];
const posts: Array<Record<string, string>> = [];

const roles: RolePickers = {
  entityGroups: [{ key: null, label: "", options: [{ value: "creator", label: "Creator" }, { value: "subject", label: "Subject" }] }],
  placeOptions: [{ value: "created", label: "Place of creation" }],
  labels: { entity: { creator: "Creator", subject: "Subject" }, place: { created: "Place of creation" }, relation: {} },
};

const person = {
  id: "ee-1",
  entryId: "en-1",
  entityId: "e-1",
  role: "creator",
  roleNote: null,
  sequence: 0,
  honorific: null,
  function: "escribano",
  nameAsRecorded: "Ana R.",
  attributionCertainty: null,
  createdAt: 1,
  entityDisplayName: "Ana Ruiz",
  entityCode: "ne-a",
  asRead: '{"role":"creator","sequence":0}',
};
const place = {
  id: "ep-1",
  entryId: "en-1",
  placeId: "p-1",
  role: "created",
  roleNote: null,
  attributionCertainty: null,
  createdAt: 1,
  placeLabel: "Honda",
  placeDisplayName: "Honda",
  placeCode: "nl-a",
  asRead: '{"role":"created"}',
};

const entry = { id: "en-1", volumeId: "v-1", title: "Carta", descriptionLevel: "item", descriptionStatus: "in_progress" };

beforeAll(async () => {
  mountDom("http://localhost/projects/pr-1/describe/en-1");
  Form = (await import("../../app/components/description/description-form")).DescriptionForm as React.ComponentType<any>;
  resources = (await import("../../app/locales")).default;
  const g = globalThis as any;
  const real = g.fetch;
  g.fetch = async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (init?.method?.toUpperCase() === "POST" || input?.method === "POST") {
      const body = init?.body ?? (await input.formData?.());
      if (body && typeof body.entries === "function") posts.push(Object.fromEntries(body.entries()));
    } else loads.push(url);
    return real ? new Response("[]", { headers: { "Content-Type": "application/json" } }) : undefined;
  };
});

afterEach(() => {
  loads.length = 0;
  posts.length = 0;
});

/** Replaces the links the page shows, as a revalidation does; set by `render`. */
let showLinks: (links: unknown) => void = () => {};

async function render(links: unknown) {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  function Page() {
    const [shown, setShown] = React.useState(links);
    showLinks = setShown;
    return React.createElement(Form, {
      entry,
      onFieldChange: () => {},
      sectionCompletion: {},
      standard: "isadg",
      links: shown,
    });
  }
  const Stub = createRoutesStub([
    {
      path: "/projects/:projectId/describe/:entryId",
      Component: Page,
      action: async ({ request }) => {
        posts.push(Object.fromEntries((await request.formData()).entries()) as Record<string, string>);
        return { ok: true };
      },
      loader: () => null,
    },
    // The record search: it answers nothing, so the section offers a proposal.
    { path: "/admin/entities", loader: ({ request }) => { loads.push(request.url); return []; } },
  ]);
  const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/projects/pr-1/describe/en-1"] })));
  const title = resources.en.description.sections.entities_places as string;
  const header = Array.from(page.container.querySelectorAll("button")).find((b) => b.textContent?.includes(title));
  if (header) await act(async () => (header as any).dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
  return page;
}

const click = async (el: Element) => act(async () => el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
const buttonWith = (root: Element, text: string) => Array.from(root.querySelectorAll("button")).find((b) => b.textContent?.trim() === text || b.getAttribute("aria-label") === text);

describe("the people and places section", () => {
  it("opens the proposal window with the entry cited", async () => {
    const { ProposalWindow } = await import("../../app/components/authorities/proposal-window");
    const inst = i18next.createInstance();
    await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
    const Stub = createRoutesStub([
      {
        path: "/projects/:projectId/describe/:entryId",
        Component: () => React.createElement(ProposalWindow, { recordType: "entity", initialName: "Ana", description: { id: "en-1", label: "co-ahr-con-caj002 · Carta" }, citesEntry: true, roles, maptilerKey: null, onClose: () => {} }),
      },
    ]);
    const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/projects/pr-1/describe/en-1"] })));
    expect((page.container.querySelector("input[name='citedEntryId']") as any)?.value).toBe("en-1");
    expect(page.container.querySelector("input[name='citedDescriptionId']")).toBeNull();
    expect(page.container.textContent).toContain(resources.en.proposals.citedEntry);
    expect(page.container.textContent).toContain("co-ahr-con-caj002 · Carta");
    await page.unmount();
  });

  it("lists the entry's people and places, and the editor adds through a search naming the entry", async () => {
    const proposed: Array<[string, string]> = [];
    const page = await render({ entryId: "en-1", entities: [person], places: [place], roles, canEdit: true, onPropose: (type: string, name: string) => proposed.push([type, name]) });
    const text = page.container.textContent ?? "";
    expect(text).not.toContain("available soon");
    expect(text).toContain("Ana Ruiz");
    expect(text).toContain("Creator");
    expect(text).toContain("Honda");
    expect(text).toContain("Place of creation");
    const add = buttonWith(page.container, resources.en.descriptions_admin.add_entity);
    expect(add).toBeTruthy();
    await click(add!);
    const search = page.container.querySelector(`input[placeholder="${resources.en.descriptions_admin.search_entity}"]`)!;
    expect(search).toBeTruthy();
    await typeInto(search, "Ana");
    await settle(400);
    expect(loads.some((u) => u.includes("/admin/entities?_search=true&q=Ana&entryId=en-1"))).toBe(true);
    // No record matches: "Propose a new record…" hands the typed name to the page, for the entry.
    const proposeNew = buttonWith(page.container, resources.en.proposals.proposeNew);
    expect(proposeNew).toBeTruthy();
    await click(proposeNew!);
    expect(proposed).toEqual([["entity", "Ana"]]);
    await page.unmount();
  });

  it("sends back the link as read with a removal", async () => {
    const page = await render({ entryId: "en-1", entities: [person], places: [], roles, canEdit: true });
    const remove = Array.from(page.container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "Remove link with Ana Ruiz");
    expect(remove).toBeTruthy();
    await click(remove!);
    const confirm = buttonWith(page.container, resources.en.descriptions_admin.remove_link_button);
    expect(confirm).toBeTruthy();
    await click(confirm!);
    await settle(10);
    expect(posts.at(-1)).toMatchObject({ _action: "remove_entity_link", linkId: "ee-1", asRead: person.asRead });
    await page.unmount();
  });

  it("closes a removal's confirmation when the page reloads the link with other values", async () => {
    const links = { entryId: "en-1", entities: [person], places: [place], roles, canEdit: true };
    const page = await render(links);
    const removePerson = Array.from(page.container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "Remove link with Ana Ruiz");
    await click(removePerson!);
    expect(buttonWith(page.container, resources.en.descriptions_admin.remove_link_button)).toBeTruthy();
    // A split repoints the link meanwhile, and the route revalidates.
    await act(async () => showLinks({ ...links, entities: [{ ...person, entityId: "e-9", asRead: '{"entityId":"e-9","role":"creator","sequence":0}' }] }));
    expect(buttonWith(page.container, resources.en.descriptions_admin.remove_link_button)).toBeFalsy();
    // The same for a place.
    const removePlace = Array.from(page.container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label")?.includes("Honda"));
    expect(removePlace).toBeTruthy();
    await click(removePlace!);
    expect(buttonWith(page.container, resources.en.descriptions_admin.remove_link_button)).toBeTruthy();
    await act(async () => showLinks({ ...links, entities: [person], places: [{ ...place, asRead: '{"placeId":"p-9","role":"created"}' }] }));
    expect(buttonWith(page.container, resources.en.descriptions_admin.remove_link_button)).toBeFalsy();
    expect(posts.filter((p) => p._action?.startsWith("remove_"))).toEqual([]);
    await page.unmount();
  });

  it("sends the whole order shown and the order wanted with a reorder", async () => {
    const second = { ...person, id: "ee-2", entityId: "e-2", entityDisplayName: "Bea Gómez", sequence: 1, asRead: '{"role":"creator","sequence":1}' };
    const page = await render({ entryId: "en-1", entities: [person, second], places: [], roles, canEdit: true });
    const down = Array.from(page.container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === resources.en.descriptions_admin.aria_move_down && !b.hasAttribute("disabled"));
    expect(down).toBeTruthy();
    await click(down!);
    await settle(10);
    expect(posts.at(-1)).toMatchObject({ _action: "reorder_entity_link", asReadOrder: JSON.stringify(["ee-1", "ee-2"]), order: JSON.stringify(["ee-2", "ee-1"]) });
    await page.unmount();
  });

  it("offers only a refused role's change on an approved entry", async () => {
    const page = await render({ entryId: "en-1", entities: [person], places: [], roles, canEdit: false, roleFixIds: ["ee-1"] });
    expect(buttonWith(page.container, resources.en.descriptions_admin.add_entity)).toBeUndefined();
    expect(Array.from(page.container.querySelectorAll("button")).some((b) => b.getAttribute("aria-label")?.startsWith("Remove link"))).toBe(false);
    const edit = Array.from(page.container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === resources.en.descriptions_admin.aria_edit_link);
    expect(edit).toBeTruthy();
    await click(edit!);
    // Only the role: no styling or name fields.
    expect(page.container.querySelector(`input[placeholder="${resources.en.descriptions_admin.honorific_label}"]`)).toBeNull();
    expect(page.container.querySelector("select")).toBeTruthy();
    await click(buttonWith(page.container, resources.en.descriptions_admin.save_changes)!);
    await settle(10);
    expect(posts.at(-1)).toMatchObject({ _action: "update_entity_link", linkId: "ee-1", asRead: person.asRead });
    await page.unmount();
  });

  it("shows a link to a record no longer available in the workspace unnamed, with only its removal, as read", async () => {
    const hiddenAsRead = '{"entityId":"e-9","role":"subject"}';
    const page = await render({ entryId: "en-1", entities: [person], places: [], roles, canEdit: false, roleFixIds: [], hidden: { entities: [{ id: "ee-9", asRead: hiddenAsRead }], places: [] } });
    const strings = resources.en.descriptions_admin;
    expect(page.container.textContent).toContain(strings.hidden_link_label);
    expect(page.container.textContent).not.toContain("e-9");
    // The visible link offers no removal; the hidden one does, after a confirmation.
    expect(Array.from(page.container.querySelectorAll("button")).some((b) => b.getAttribute("aria-label")?.startsWith("Remove link"))).toBe(false);
    const remove = Array.from(page.container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === strings.aria_remove_hidden_link)!;
    expect(remove).toBeTruthy();
    await click(remove);
    await click(buttonWith(page.container, strings.remove_link_button)!);
    await settle(10);
    expect(posts.at(-1)).toEqual({ _action: "remove_entity_link", linkId: "ee-9", asRead: hiddenAsRead });
    await page.unmount();
  });

  it("closes a hidden link's removal confirmation when the page reloads the link with other values", async () => {
    const strings = resources.en.descriptions_admin;
    const section = (asRead: string) => ({ entryId: "en-1", entities: [], places: [], roles, canEdit: false, roleFixIds: [], hidden: { entities: [{ id: "ee-9", asRead }], places: [] } });
    const page = await render(section('{"role":"subject"}'));
    await click(Array.from(page.container.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === strings.aria_remove_hidden_link)!);
    expect(buttonWith(page.container, strings.remove_link_button)).toBeTruthy();
    await act(async () => showLinks(section('{"role":"creator"}')));
    expect(buttonWith(page.container, strings.remove_link_button)).toBeUndefined();
    await page.unmount();
  });

  it("shows the links to a reader, with no add buttons, and says when there are none", async () => {
    let page = await render({ entryId: "en-1", entities: [person], places: [], roles, canEdit: false });
    expect(page.container.textContent).toContain("Ana Ruiz");
    expect(buttonWith(page.container, resources.en.descriptions_admin.add_entity)).toBeUndefined();
    expect(page.container.textContent).toContain(resources.en.description.links.no_places);
    await page.unmount();
    page = await render(undefined);
    expect(page.container.textContent).not.toContain(resources.en.description.sections.entities_places);
    await page.unmount();
  });
});

// @version v0.12.0
