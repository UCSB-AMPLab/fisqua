/**
 * Tests — the preservation pages, rendered
 *
 * This suite renders the federation's preservation page, the page of
 * one OCFL object and the dashboard's count of copies that need a
 * check, from loader data built by `./pages.ts` over fixed registry
 * rows, in English and Spanish. It pins what a person sees: the
 * introduction, the summary strip and the copy policy box; the filters,
 * with "Fixity of any copy" and "Needs a check"; the rows grouped by
 * collection, with "No description" for an object without one and, with
 * a fixity filter set, the column of the copies in that state; on the
 * object page the heading (the title, or the OCFL id in mono for an
 * object with no description), the link to the description only in its
 * own workspace, versions with their stored messages, the copies with
 * the below-policy banner, the fixity explanation, the federation's
 * location types, each status with its reason and why it matters, and
 * the history; and the dashboard card's parts, with failing apart in the
 * madder tint, linking to the page filtered to the copies that need a
 * check, and nothing at a count of zero. No page has a form that posts.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import enPreservation from "../../app/locales/en/preservation";
import esPreservation from "../../app/locales/es/preservation";
import enDashboard from "../../app/locales/en/dashboard";
import esDashboard from "../../app/locales/es/dashboard";
import enCommon from "../../app/locales/en/common";
import esCommon from "../../app/locales/es/common";
import enSearch from "../../app/locales/en/search";
import esSearch from "../../app/locales/es/search";
import FederationPage from "../../app/routes/_auth.admin.preservation";
import ObjectPage from "../../app/routes/_auth.admin.preservation.objects.$objectId";
import { PreservationChecksCard } from "../../app/routes/_auth.dashboard";
import { DAY_MS } from "../../app/lib/preservation/ledger";
import { DEFAULT_PRESERVATION_POLICY } from "../../app/lib/preservation/policy";
import {
  buildFederationPage,
  buildObjectPage,
  parseFederationFilters,
  type RegistryCopy,
  type RegistryObject,
} from "../../app/lib/preservation/pages";

const NOW = Date.UTC(2026, 10, 29);
const policy = { ...DEFAULT_PRESERVATION_POLICY, minCopies: 2, minLocationTypes: 2 };

const object = (id: string, ocflId: string, extra: Partial<RegistryObject> = {}): RegistryObject => ({
  id,
  tenantId: "t-home",
  workspace: "test-ws",
  ocflId,
  referenceCode: ocflId.split("/")[1],
  descriptionId: `d-${id}`,
  descriptionTitle: `Test title ${id}`,
  unitKind: "tomo",
  headVersion: 1,
  state: "active",
  fileCount: 1487,
  byteCount: 7_092_825_712,
  digestAlgorithm: "sha256",
  inventorySha256: "c".repeat(64),
  ...extra,
});
const copy = (id: string, objectId: string, locationType: RegistryCopy["locationType"], extra: Partial<RegistryCopy> = {}): RegistryCopy => ({
  id,
  objectId,
  locationType,
  locator: `test-bucket/${objectId}/`,
  role: locationType === "b2" ? "canonical" : "offsite",
  state: "present",
  headVersionSeen: 1,
  objectLock: "none",
  retainUntil: null,
  latestCheck: null,
  ...extra,
});
const check = (copyId: string, result: "pass" | "partial", daysAgo: number) => ({
  id: `k-${copyId}`,
  copyId,
  result,
  method: "ocfl-validate",
  origin: "run",
  occurredAt: NOW - daysAgo * DAY_MS,
  recordedAt: NOW - daysAgo * DAY_MS,
  hashedScope: null,
  version: 1,
});

const OBJECTS = [
  object("o1", "co-tt/co-tt-001"),
  object("o2", "co-tt/co-tt-transition", { descriptionId: null, descriptionTitle: null, fileCount: 106, byteCount: 364_400_000 }),
  object("o3", "co-uu/co-uu-001", { tenantId: "t-other" }),
];
const COPIES = [
  copy("c1", "o1", "b2"),
  copy("c2", "o2", "b2", { latestCheck: check("c2", "pass", 10) }),
  copy("c3", "o2", "dropbox", { latestCheck: check("c3", "partial", 2) }),
  copy("c4", "o3", "b2", { latestCheck: check("c4", "pass", 10) }),
];

async function i18n(lang: "en" | "es") {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({
    lng: lang,
    fallbackLng: "es",
    defaultNS: "common",
    resources: {
      en: { preservation: enPreservation, dashboard: enDashboard, common: enCommon, search: enSearch },
      es: { preservation: esPreservation, dashboard: esDashboard, common: esCommon, search: esSearch },
    },
    interpolation: { escapeValue: false },
  });
  return inst;
}

async function render(lang: "en" | "es", path: string, url: string, Page: React.ComponentType<any>, loaderData: unknown) {
  const Stub = createRoutesStub([
    { path, Component: () => React.createElement(Page, { loaderData, actionData: undefined, params: {}, matches: [] }) },
  ]);
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: await i18n(lang) }, React.createElement(Stub, { initialEntries: [url] })),
  );
}

const federationData = (q = "") => {
  const filters = parseFederationFilters(new URLSearchParams(q));
  return {
    federation: { name: "Test Federation", policy, policyIsDefault: false },
    heldRoles: { local: false, offline: false },
    filters,
    page: buildFederationPage({ objects: OBJECTS, copies: COPIES }, policy, filters, NOW, "t-home", 50),
  };
};
const federation = (lang: "en" | "es", q = "") =>
  render(lang, "/admin/preservation", `/admin/preservation${q}`, FederationPage, federationData(q));

const objectData = (o: RegistryObject) => ({
  object: o,
  openDescription: o.descriptionId !== null && o.tenantId === "t-home",
  versions: [{ number: 1, created: "2026-07-15T10:00:00Z", message: "Test message as stored", userName: "Test Archive", fileCount: o.fileCount!, byteCount: o.byteCount! }],
  page: buildObjectPage(
    o,
    COPIES,
    [
      { id: "e1", kind: "fixity-check", version: 1, copyId: "c3", result: "partial", method: "ocfl-validate", origin: "run", source: null, actorName: "Test Person", occurredAt: NOW - 2 * DAY_MS, recordedAt: NOW - 2 * DAY_MS, hashedScope: null },
      { id: "e2", kind: "fixity-check", version: 1, copyId: "c2", result: "pass", method: "rclone-check", origin: "imported", source: "test-checks.tsv", actorName: null, occurredAt: NOW - 400 * DAY_MS, recordedAt: NOW - DAY_MS, hashedScope: null },
      { id: "e3", kind: "object-registered", version: 1, copyId: null, result: null, method: null, origin: "run", source: null, actorName: "Test Person", occurredAt: NOW - 500 * DAY_MS, recordedAt: NOW - 500 * DAY_MS, hashedScope: null },
    ],
    policy,
    NOW,
  ),
  policy: { minCopies: 2, minLocationTypes: 2 },
  withdrawnAt: null,
  locationTypes: ["b2", "dropbox"],
  history: { page: 1, total: 3, pageSize: 50 },
});
const objectPage = (lang: "en" | "es", o: RegistryObject) =>
  render(lang, "/admin/preservation/objects/:objectId", `/admin/preservation/objects/${o.id}`, ObjectPage, objectData(o));

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the federation page", () => {
  it("shows the introduction, the summary, the policy box and the filters, with no form that posts", async () => {
    const html = await federation("en");
    const t = text(html);
    expect(t).toContain("Preservation keeps the masters of every digitized volume safe for the long term");
    expect(t).toContain("Federation · Test Federation");
    expect(t).toContain("3 objects");
    expect(t).toContain("2 objects below the copy policy");
    expect(t).toContain("2 copies, in at least 2 kinds of location");
    expect(t).toContain("Copies in Dropbox: a check every 90 days");
    expect(t).toContain("Fixity of any copy");
    expect(t).toContain("Needs a check");
    expect(html).not.toMatch(/method="post"/i);
  });

  it("groups by collection and marks an object with no description", async () => {
    const t = text(await federation("en"));
    expect(t).toMatch(/co-tt 2 objects/);
    expect(t).toContain("No description");
    expect(t).toContain("1 of 2");
    expect(t).toContain("Below policy · 1 of 2 kinds of location");
    expect(t).toContain("7.09 GB");
    expect(t).toContain("364.4 MB");
    expect(t).toContain("1,487");
  });

  it("names the column after the filter and shows only the copies in that state", async () => {
    const html = await federation("en", "?fixity=failing");
    const t = text(html);
    expect(t).toContain("Copy in that state");
    expect(html.match(/data-status="/g)?.length).toBe(6 + 1);
    expect(t).toContain("1–1 of 1");
  });

  it("says, on both pages, when the stored policy cannot be read", async () => {
    for (const lang of ["en", "es"] as const) {
      const fed = text(await render(lang, "/admin/preservation", "/admin/preservation", FederationPage, { policyError: true }));
      const obj = text(await render(lang, "/admin/preservation/objects/:objectId", "/admin/preservation/objects/o1", ObjectPage, { policyError: true }));
      const expected = lang === "en" ? "copy policy could not be read" : "No se pudo leer la política de copias";
      expect(fed).toContain(expected);
      expect(obj).toContain(expected);
    }
  });

  it("renders in Spanish", async () => {
    const t = text(await federation("es"));
    expect(t).toContain("La preservación mantiene a salvo");
    expect(t).toContain("Integridad de alguna copia");
    expect(t).toContain("7,09 GB");
    expect(t).toContain("1.487");
  });
});

describe("the object page", () => {
  it("shows a titled object with its description link, versions, copies, banner and statuses", async () => {
    const html = await objectPage("en", OBJECTS[0]);
    const t = text(html);
    expect(t).toContain("Test title o1");
    expect(html).toContain('href="/admin/descriptions/d-o1"');
    expect(t).toContain("Test message as stored");
    expect(t).toContain("This federation keeps copies in: Backblaze B2, Dropbox.");
    expect(t).toContain("A fixity check reads every file of a copy");
    expect(t).toContain("Below the copy policy: 1 of 2 copies, 1 of 2 kinds of location.");
    expect(t).toContain("No fixity check of this copy is recorded. A check is due now. No check of this copy has run yet, so its files are not yet proven.");
  });

  it("heads an object with no description with its OCFL id, says why, and shows failing with its reason", async () => {
    const html = await objectPage("en", OBJECTS[1]);
    const t = text(html);
    expect(html).toMatch(/<h1 class="[^"]*font-mono[^"]*">co-tt\/co-tt-transition<\/h1>/);
    expect(t).toContain("No catalogue description is linked to this object.");
    expect(t).toContain("This object holds material that came in a delivery without a catalogue record of its own.");
    expect(t).toContain("did not pass (Partial). The last check found a file missing or changed.");
    expect(html).toContain("bg-madder-tint");
    expect(t).toContain("Source: test-checks.tsv");
    expect(t).toContain("Imported from records");
    expect(t).toContain("Recorded on");
  });

  it("does not link a description of another workspace", async () => {
    const html = await objectPage("en", OBJECTS[2]);
    expect(html).not.toContain("/admin/descriptions/");
  });

  it("renders in Spanish", async () => {
    const t = text(await objectPage("es", OBJECTS[1]));
    expect(t).toContain("Esta federación guarda copias en: Backblaze B2, Dropbox.");
    expect(t).toContain("Fallida");
    expect(t).toContain("Volver a Preservación");
  });
});

describe("the dashboard card", () => {
  const card = async (lang: "en" | "es", counts: Parameters<typeof PreservationChecksCard>[0]["counts"]) =>
    render(lang, "/", "/", () => React.createElement(PreservationChecksCard, { counts }), null);

  it("counts every copy that needs a check, failing apart in madder, and links to the filtered page", async () => {
    const html = await card("en", { total: 7, failing: 2, overdue: 1, neverChecked: 3, stale: 1 });
    const t = text(html);
    expect(t).toContain("7 copies need a fixity check");
    expect(t).toContain("2 failing");
    expect(t).toContain("1 overdue · 3 never checked · 1 out of date");
    expect(html).toContain("bg-madder-tint");
    expect(html).toContain('href="/admin/preservation?fixity=needs-check"');
  });

  it("shows only the parts above zero, in Spanish too", async () => {
    const t = text(await card("es", { total: 657, failing: 0, overdue: 0, neverChecked: 657, stale: 0 }));
    expect(t).toContain("657 copias necesitan una verificación de integridad");
    expect(t).toContain("657 sin verificar");
    expect(t).not.toContain("fallida");
  });

  it("renders nothing at zero", async () => {
    expect(text(await card("en", { total: 0, failing: 0, overdue: 0, neverChecked: 0, stale: 0 })).trim()).toBe("");
  });
});

// @version v0.11.0
