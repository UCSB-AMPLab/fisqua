/**
 * Tests — attribution certainty shown on a link, and sent by its forms
 *
 * This suite renders the surfaces that show a description's links and
 * pins that a link marked `probable` or `possible` shows the qualifier,
 * and a link the source states shows none:
 *
 *   - the record page's entity and place linkers, next to the name;
 *   - the entity and place pages' linked-descriptions worklist, before
 *     the row's role chip.
 *
 * It also pins what the link forms send: an edit sends the certainty
 * only when the person changed it from the value read when the editor
 * opened, so a save that left it alone keeps what is stored, even after
 * the page reloads its links; the entity and place pages' new
 * link sends the certainty chosen, from the same labelled select the
 * edit dialog shows.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import resources from "../../app/locales";
import { EntityLinker } from "../../app/components/descriptions/entity-linker";
import { PlaceLinker } from "../../app/components/descriptions/place-linker";
import { LinkedDescriptionsWorklist, type WorklistLink } from "../../app/components/admin/linked-descriptions-worklist";
import { NO_ROLE_PICKERS } from "../../app/lib/role-options";
import {
  AttributionCertaintyField,
  certaintyEditField,
  changedCertaintyField,
  startCertaintyEdit,
} from "../../app/components/descriptions/attribution-certainty";
import { linkDescriptionFields } from "../../app/components/admin/link-description-dialog";

async function html(element: React.ReactElement, lng = "en"): Promise<string> {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({
    lng, fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false },
  });
  const Stub = createRoutesStub([{ path: "/", Component: () => element }]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/"] })));
}

const marks = (out: string) => [...out.matchAll(/data-attribution-certainty="([a-z]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]);

const entityLink = (id: string, name: string, attributionCertainty: string | null) => ({
  id, descriptionId: "d1", entityId: `e-${id}`, role: "creator", roleNote: null, sequence: 0, honorific: null, function: null,
  nameAsRecorded: null, attributionCertainty, createdAt: 1, entityDisplayName: name, entityCode: null, relationSide: false,
});
const placeLink = (id: string, label: string, attributionCertainty: string | null) => ({
  id, descriptionId: "d1", placeId: `p-${id}`, role: "created", roleNote: null, attributionCertainty, createdAt: 1, placeLabel: label, placeCode: null,
});

describe("attribution certainty on the record page", () => {
  it("shows Probable and Possible next to the linked names, and nothing for a stated link", async () => {
    const entities = await html(React.createElement(EntityLinker, {
      descriptionId: "d1", roles: NO_ROLE_PICKERS, isEditing: false,
      links: [entityLink("a", "Test One", "probable"), entityLink("b", "Test Two", null), entityLink("c", "Test Three", "possible")],
    }));
    expect(marks(entities)).toEqual([["probable", "Probable"], ["possible", "Possible"]]);
    const places = await html(React.createElement(PlaceLinker, {
      descriptionId: "d1", roles: NO_ROLE_PICKERS, isEditing: false,
      links: [placeLink("a", "Test Place", "possible"), placeLink("b", "Other Place", null)],
    }), "es");
    expect(marks(places)).toEqual([["possible", "Posible"]]);
  });
});

describe("attribution certainty in the linked-descriptions worklist", () => {
  const row = (id: string, attributionCertainty: string | null): WorklistLink => ({
    id, descriptionId: `d-${id}`, role: "mentioned", roleNote: null, attributionCertainty, descriptionTitle: `Title ${id}`,
    referenceCode: `co-test-${id}`, descriptionLevel: "item", dateExpression: null, dateStart: null, dateEnd: null,
  });

  it("shows the qualifier on a row marked probable or possible, and nothing on a stated one", async () => {
    const out = await html(React.createElement(LinkedDescriptionsWorklist, {
      links: [row("1", "probable"), row("2", null), row("3", "possible")],
      total: 3, allCount: 3, recordTotal: 3, roleCounts: [], repoCounts: [], repoSpan: 1, dq: "", role: null, repo: null,
      sort: "code", size: 25, page: 1, isMerged: false, roleOptions: [], recordId: "p-1", recordType: "place", showEntityFields: false,
      roleLabel: (r: string) => r, placeRoleLabel: (r: string) => r, t: ((k: string) => k) as any, ta: (k: string) => k,
    } as any));
    expect(marks(out)).toEqual([["probable", "attribution_probable"], ["possible", "attribution_possible"]]);
  });
});

describe("the certainty a link form sends", () => {
  it("an edit sends the certainty only when it changed from the value read", () => {
    expect(changedCertaintyField(null, "")).toEqual({});
    expect(changedCertaintyField(undefined, "")).toEqual({});
    expect(changedCertaintyField("probable", "probable")).toEqual({});
    expect(changedCertaintyField(null, "possible")).toEqual({ attributionCertainty: "possible" });
    expect(changedCertaintyField("probable", "")).toEqual({ attributionCertainty: "" });
  });

  it("an inline edit compares with the certainty read when it opened, whatever the link shows later", () => {
    // Opened on a probable link; another person then makes it possible and the page reloads its links.
    const edit = startCertaintyEdit("probable");
    expect(certaintyEditField(edit)).toEqual({});
    expect(certaintyEditField({ ...edit, draft: "possible" })).toEqual({ attributionCertainty: "possible" });
    expect(certaintyEditField({ ...edit, draft: "" })).toEqual({ attributionCertainty: "" });
    expect(certaintyEditField(startCertaintyEdit(null))).toEqual({});
  });

  it("a new link from an entity or place page sends the certainty chosen", () => {
    expect(linkDescriptionFields({ descriptionId: "d1", role: "creator", attributionCertainty: "probable" })).toEqual({
      _action: "link_description", descriptionId: "d1", role: "creator", attributionCertainty: "probable",
    });
    expect(linkDescriptionFields({ descriptionId: "d1", role: "creator", attributionCertainty: "" }).attributionCertainty).toBe("");
  });

  it("the link dialogs' certainty select offers stated, probable and possible under its label", async () => {
    const out = await html(React.createElement(AttributionCertaintyField, {
      id: "test-certainty", value: "possible", onChange: () => {}, t: ((k: string) => k) as any,
    }));
    expect(out).toContain('<label for="test-certainty"');
    expect(out).toContain("attribution_certainty_label");
    expect([...out.matchAll(/<option value="([a-z]*)"/g)].map((m) => m[1])).toEqual(["", "probable", "possible"]);
  });
});

/* @version v0.11.0 */
