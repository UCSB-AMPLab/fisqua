/**
 * Tests — the Digitization screens, rendered
 *
 * This suite renders the Volumes page and the Capture QC queue from
 * fixed loader data, in English and Spanish, and pins what a person
 * sees: the page titles and the section eyebrow; the state filters,
 * with the states the module's design leaves out listed only while a
 * volume is in one; the badge, a refusal's problem and each next step,
 * with Continue review linking to the capture QC viewer; the empty states, for no
 * volumes and for a filter nothing matches; and in the queue the
 * reviewer or "Not assigned", the decided count, the days waited, the
 * Retakes received mark with the count of replaced openings to review
 * again when a retake's approvals were carried over, the assignment
 * control for a manager only, and Open linking to the viewer; and each
 * volume's readiness, with Open only on a volume ready to review and a
 * waiting note in its place on the others. Prepare review images is a
 * button for everyone who opens Volumes. After capture QC, a steward is
 * given each volume's button or its wait in words, and the selection and
 * the row menu; other staff see the same rows without them.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import enCapture from "../../app/locales/en/capture";
import esCapture from "../../app/locales/es/capture";
import enSidebar from "../../app/locales/en/sidebar";
import esSidebar from "../../app/locales/es/sidebar";
import enCommon from "../../app/locales/en/common";
import esCommon from "../../app/locales/es/common";
import VolumesPage from "../../app/routes/_auth.admin.capture.volumes";
import QueuePage from "../../app/routes/_auth.admin.capture.qc";
import type { CaptureQueueRow, CaptureVolumeRow, ReviewerCandidates } from "../../app/lib/capture/screens.server";
import type { QueueReadiness } from "../../app/lib/capture/screens";

const T0 = Date.UTC(2026, 9, 20, 12);
const DAY = 24 * 60 * 60 * 1000;

function row(
  overrides: Partial<CaptureVolumeRow> & { readiness?: QueueReadiness; reviewAgain?: number | null },
): CaptureVolumeRow & { readiness?: QueueReadiness; reviewAgain: number | null } {
  return {
    referenceCode: "co-test-0001",
    volumeId: "v-1",
    descriptionId: "d-1",
    title: "Test volume one",
    openings: 4,
    handedOverAt: T0 - 3 * DAY,
    linkState: "in_capture_qc",
    state: "in_capture_qc",
    nextStep: "continue_review",
    problem: null,
    reviewer: { id: "u-1", name: "Test Reviewer" },
    hasEarlierDelivery: false,
    approved: 2,
    rejected: 0,
    excluded: 0,
    decided: 2,
    reviewAgain: null,
    ...overrides,
  };
}

const ROWS: Array<ReturnType<typeof row>> = [
  row({}),
  row({
    referenceCode: "co-test-0002",
    volumeId: "v-2",
    linkState: "registered",
    state: "received",
    nextStep: "assign_reviewer",
    reviewer: null,
    approved: 0,
    decided: 0,
    hasEarlierDelivery: true,
  }),
  row({ referenceCode: "co-test-0003", linkState: "retakes_requested", state: "retakes_requested", nextStep: "waiting_for_scanner", rejected: 1, decided: 3, approved: 2 }),
  row({
    referenceCode: "co-test-0004",
    volumeId: null,
    descriptionId: null,
    title: null,
    linkState: "refused",
    state: "refused",
    nextStep: null,
    problem: { kind: "refusal", rule: "description" },
  }),
  row({
    referenceCode: "co-test-0005",
    linkState: "failed",
    state: "failed",
    nextStep: null,
    problem: { kind: "pipeline", message: "The media pipeline stopped the volume (timeout)" },
  }),
  row({
    referenceCode: "co-test-0006",
    volumeId: null,
    descriptionId: null,
    title: null,
    linkState: "refused",
    state: "refused",
    nextStep: null,
    problem: { kind: "refusal", rule: "a-rule-fisqua-does-not-know" },
  }),
];

async function i18n(lang: "en" | "es") {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({
    lng: lang,
    fallbackLng: "es",
    defaultNS: "common",
    resources: {
      en: { capture: enCapture, sidebar: enSidebar, common: enCommon },
      es: { capture: esCapture, sidebar: esSidebar, common: esCommon },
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

const volumes = (lang: "en" | "es", rows: CaptureVolumeRow[], query = "") =>
  render(lang, "/admin/capture/volumes", `/admin/capture/volumes${query}`, VolumesPage, { volumes: rows });

const CANDIDATES: ReviewerCandidates = {
  staff: [{ id: "u-1", name: "Test Reviewer" }],
  federationName: "Test Federation",
  federation: [{ id: "u-9", name: "Test Steward" }],
};

/** Queue rows are ready to review unless a test says otherwise. */
const queue = (lang: "en" | "es", manager: boolean, rows: Array<ReturnType<typeof row>>, worker = manager) =>
  render(lang, "/admin/capture/qc", "/admin/capture/qc", QueuePage, {
    volumes: rows.map((r): CaptureQueueRow => ({ ...r, readiness: r.readiness ?? "ready" })),
    candidates: manager ? CANDIDATES : null,
    federationName: "Test Federation",
    canAssign: manager,
    worker,
    now: T0,
  });

describe("Volumes, rendered", () => {
  it("shows the title, the eyebrow, the columns and each row's state and next step", async () => {
    const html = await volumes("en", ROWS);
    expect(html).toContain("Scanner volumes");
    expect(html).toContain("Digitization");
    expect(html).toContain("Every volume the scanner has handed over.");
    for (const col of ["Reference code", "Title", "Openings", "Handed over", "State", "Next step"]) expect(html).toContain(col);
    expect(html).not.toContain(">Runs<");
    expect(html).toContain("In capture QC");
    expect(html).toContain("Retakes requested (1)");
    expect(html).toContain("The reference code matches no description in this workspace.");
    expect(html).toContain("The delivery was refused.");
    expect(html).toContain(">Pipeline error</summary>");
    expect(html).toMatch(/<code[^>]*>The media pipeline stopped the volume \(timeout\)<\/code>/);
    expect(html).toContain("An opening is what you see with the volume open: two facing pages, or a single page.");
    expect(html).toContain('href="/admin/capture/qc"');
    expect(html).toContain("Assign a reviewer");
    expect(html).toContain("Waiting for the scanner");
    expect(html).toMatch(/<a[^>]*href="\/admin\/capture\/qc\/v-1"[^>]*>Continue review<\/a>/);
    expect(html).not.toContain("aria-disabled");
    expect(html).toContain("A volume goes on to processing only when every opening is approved or excluded.");
  });

  it("draws each state in its colour pair, Images published in sage", async () => {
    const html = await volumes("en", [
      row({ referenceCode: "co-a", linkState: "published", state: "published", nextStep: "open_volume" }),
      row({ referenceCode: "co-b", linkState: "approved", state: "approved", nextStep: null }),
      row({ referenceCode: "co-c", linkState: "running", state: "processing", nextStep: "running" }),
    ]);
    expect(html).toMatch(/bg-sage-tint text-sage-deep">Images published</);
    expect(html).toMatch(/bg-verdigris-tint text-verdigris-deep">Approved</);
    expect(html).toMatch(/bg-indigo-tint text-indigo">Processing</);
  });

  it("links each volume's title to its own page, and a published volume's next step too", async () => {
    const html = await volumes("en", [
      row({ referenceCode: "co-a", linkState: "published", state: "published", nextStep: "open_volume" }),
      row({ referenceCode: "co-b", volumeId: null, title: "Never registered", linkState: "refused", state: "refused", nextStep: null }),
    ]);
    expect(html).toMatch(/<a[^>]*href="\/admin\/capture\/volumes\/v-1"[^>]*>Test volume one<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/admin\/capture\/volumes\/v-1"[^>]*>Open volume<\/a>/);
    expect(html).not.toContain("/admin/descriptions/");
    expect(html).toContain("Never registered</td>");
  });

  it("cuts a long pipeline error to 200 characters and keeps the whole text in its title", async () => {
    const long = "E".repeat(250);
    const html = await volumes("en", [
      row({ linkState: "failed", state: "failed", nextStep: null, problem: { kind: "pipeline", message: long } }),
    ]);
    expect(html).toContain(`title="${long}"`);
    expect(html).toContain(`>${"E".repeat(200)}\u2026</code>`);
  });

  it("lists the drawn states as filters, and a left-out state only while a volume is in it", async () => {
    const html = await volumes("en", ROWS);
    for (const label of ["All states", "Received", "Preparing review images", "Approved", "Processing", "Images published", "Refused"]) {
      expect(html).toContain(`>${label}</option>`);
    }
    for (const label of ["Pages to check", "To process again", "Waiting for the sample", "Ready to publish"]) expect(html).toContain(`>${label}</option>`);
    expect(html).not.toContain(">Superseded</option>");
    expect(html).toContain(">Processing failed</option>");
  });

  it("filters by the state parameter, and says when nothing matches", async () => {
    const filtered = await volumes("en", ROWS, "?state=refused");
    expect(filtered).toContain("co-test-0004");
    expect(filtered).not.toContain("co-test-0001");
    expect(filtered).toMatch(/<option[^>]*selected=""[^>]*>Refused</);
    const none = await volumes("en", ROWS, "?state=published");
    expect(none).toContain("No volumes are in this state.");
  });

  it("shows the empty state when the scanner has handed nothing over", async () => {
    const html = await volumes("en", []);
    expect(html).toContain("No volumes yet");
    expect(html).not.toContain("<table");
  });

  it("renders in Spanish", async () => {
    const html = await volumes("es", ROWS);
    expect(html).toContain("Volúmenes del escáner");
    expect(html).toContain("Digitalización");
    expect(html).toContain("Capturas por repetir (1)");
    expect(html).toContain("Asignar la revisión");
    expect(html).toContain("El código de referencia no corresponde a ninguna descripción de este espacio de trabajo.");
    expect(html).toContain("Fisqua no aceptó la entrega.");
    expect(html).toContain(">Detalle técnico</summary>");
  });

  it("offers Prepare review images and Retry as buttons", async () => {
    const html = await volumes("en", [
      row({ linkState: "registered", state: "received", nextStep: "prepare_review" }),
      row({ referenceCode: "co-test-0009", volumeId: "v-9", linkState: "registered", state: "received", nextStep: "retry_review" }),
    ]);
    expect(html).toMatch(/<button[^>]*>Prepare review images<\/button>/);
    expect(html).toMatch(/<button[^>]*>Retry<\/button>/);
  });
});

describe("Volumes after capture QC, rendered", () => {
  const level = { id: "s-1", title: "Test section" };
  const step = (code: string, over: Record<string, unknown>) => ({
    ...row({ referenceCode: code, volumeId: `v-${code}`, linkState: "review_pending", nextStep: null, reviewer: null }),
    collection: level, restricted: false, flagged: 0, pages: 4, startedAt: null, publishFrom: null, runId: "r-1", held: false, checkId: null, checkWait: null, deliveryId: "d", carried: false, checker: null, sampleOnly: false,
    ...over,
  });
  const STEPS = [
    step("co-approved", { linkState: "approved", state: "approved", sampleOnly: true }),
    step("co-unset", { linkState: "approved", state: "approved", collection: null }),
    step("co-processing", { linkState: "running", state: "processing", startedAt: Date.UTC(2026, 9, 20, 9, 10) }),
    step("co-check", { state: "pages_to_check", checkId: "c-1", flagged: 16, pages: 206, checker: { id: "u-1", name: "Test Reviewer" } }),
    step("co-again", { state: "process_again" }),
    step("co-sample", { state: "waiting_sample" }),
    step("co-ready", { state: "ready" }),
    step("co-wait", { state: "ready", publishFrom: Date.UTC(2026, 9, 20, 11, 30) }),
    step("co-open", { state: "ready", publishFrom: "run_open" }),
    step("co-restricted", { state: "ready", restricted: true }),
  ];
  const page = (lang: "en" | "es", steward: boolean, query = "") =>
    render(lang, "/admin/capture/volumes", `/admin/capture/volumes${query}`, VolumesPage, { volumes: STEPS, steward, candidates: steward ? CANDIDATES : null });
  const rowOf = (html: string, code: string) => html.split("<tr").find((r) => r.includes(`>${code}<`))!;

  it("gives a steward each volume's button or its wait in words", async () => {
    const html = await page("en", true);
    expect(rowOf(html, "co-approved")).toMatch(/<button[^>]*>Process<\/button>/);
    expect(rowOf(html, "co-approved")).toContain("As part of the sample");
    expect(rowOf(html, "co-unset")).toContain("No settings yet");
    expect(rowOf(html, "co-unset")).not.toContain(">Process<");
    expect(rowOf(html, "co-processing")).toContain("Since ");
    expect(rowOf(html, "co-check")).toContain("16 of 206 pages flagged");
    expect(rowOf(html, "co-check")).toContain("Test Reviewer");
    expect(rowOf(html, "co-check")).toContain('href="/admin/capture/qc/v-co-check?view=check"');
    expect(rowOf(html, "co-again")).toMatch(/<button[^>]*>Process again<\/button>/);
    expect(rowOf(html, "co-sample")).toContain("Waiting for the sample");
    expect(rowOf(html, "co-ready")).toMatch(/<button[^>]*>Publish<\/button>/);
    expect(rowOf(html, "co-wait")).toContain("You can publish it from ");
    expect(rowOf(html, "co-wait")).not.toContain(">Publish<");
    expect(rowOf(html, "co-open")).toContain("Other volumes sent with it are still being processed.");
    expect(rowOf(html, "co-restricted")).not.toContain(">Publish<");
    expect(html).toContain('aria-label="Select co-ready"');
    expect(html).toContain('aria-label="More actions for co-ready"');
  });

  it("gives other staff the same rows without the steward's actions", async () => {
    const html = await page("en", false);
    for (const text of [">Process<", ">Process again<", ">Publish<", ">Assign<", 'type="checkbox"', 'aria-haspopup="menu"']) expect(html).not.toContain(text);
    expect(rowOf(html, "co-check")).toContain(">Open</a>");
    expect(rowOf(html, "co-ready")).toContain("Ready to publish");
  });

  it("filters by collection, and by the volumes without settings", async () => {
    const some = await page("en", true, "?collection=none");
    expect(some).toContain(">co-unset<");
    expect(some).not.toContain(">co-ready<");
    expect(await page("en", true, "?collection=s-1&state=ready")).not.toContain(">co-approved<");
    expect(await page("en", true, "?collection=nowhere")).toContain("No volumes match these filters.");
  });

  it("renders in Spanish", async () => {
    const html = await page("es", true);
    for (const text of ["Páginas por revisar", "16 de 206 páginas marcadas", "Volver a procesar", "Se podrá publicar a partir ", "Listo para publicar"]) expect(html).toContain(text);
  });
});

describe("the Capture QC queue, rendered", () => {
  const waiting = ROWS.slice(0, 2);

  it("shows reviewers, progress, days waited and Open linking to the viewer", async () => {
    const html = await queue("en", true, waiting);
    expect(html).toContain("Capture QC");
    expect(html).toContain("from the archive&#x27;s staff or from Test Federation.");
    expect(html).toContain("Test Reviewer");
    expect(html).toContain("Not assigned");
    expect(html).toContain("2 of 4 openings decided");
    expect(html).toContain("0 of 4 openings decided");
    expect(html).toContain("3 days");
    expect(html).toContain("Retakes received");
    expect(html).toMatch(/<a[^>]*href="\/admin\/capture\/qc\/v-1"[^>]*>Open<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/admin\/capture\/qc\/v-2"[^>]*>Open<\/a>/);
    expect(html).not.toContain("disabled=\"\"");
    expect(html).toContain("Approved");
    expect(html).toContain("Rejected for retake");
    expect(html).toContain("Excluded");
    expect(html).toContain("Undecided");
  });

  it("links the title to the volume's page for those who work in capture, and not for a reviewer", async () => {
    const link = /<a[^>]*href="\/admin\/capture\/volumes\/v-1"[^>]*>Test volume one<\/a>/;
    expect(await queue("en", false, waiting, true)).toMatch(link);
    expect(await queue("en", false, waiting)).not.toMatch(link);
  });

  it("draws a volume's excluded openings in the progress bar", async () => {
    const html = await queue("en", true, [row({ approved: 2, excluded: 1, decided: 3 })]);
    expect(html).toContain('<div class="bg-stone-500" style="width:25%"></div>');
    expect(html).toContain("3 of 4 openings decided");
  });

  it("gives a manager Reassign and Assign, and a reviewer neither", async () => {
    const managed = await queue("en", true, waiting);
    expect(managed).toContain(">Reassign</button>");
    expect(managed).toMatch(/>Assign<svg/);
    const reviewed = await queue("en", false, waiting.slice(0, 1));
    expect(reviewed).not.toContain("Reassign");
    expect(reviewed).not.toMatch(/>Assign</);
  });

  it("counts a retake's replaced openings to review again in place of the openings decided", async () => {
    const html = await queue("en", true, [
      row({ hasEarlierDelivery: true, approved: 3, decided: 3, reviewAgain: 1 }),
      row({ referenceCode: "co-test-0007", hasEarlierDelivery: true, approved: 1, decided: 1, reviewAgain: 3 }),
    ]);
    expect(html).toContain("Retakes received");
    expect(html).toContain("1 replaced opening to review again");
    expect(html).toContain("3 replaced openings to review again");
    expect(html).not.toContain("openings decided");
    const es = await queue("es", true, [row({ hasEarlierDelivery: true, reviewAgain: 2 })]);
    expect(es).toContain("2 pares de páginas con captura repetida por revisar");
  });

  it("shows the empty state when nothing waits for review", async () => {
    const html = await queue("en", true, []);
    expect(html).toContain("No volumes waiting for review");
  });

  it("renders in Spanish, with one day in the singular", async () => {
    const html = await queue("es", true, [row({ handedOverAt: T0 - DAY })]);
    expect(html).toContain("Revisión de capturas");
    expect(html).toContain("2 de 4 pares de páginas resueltos");
    expect(html).toContain("1 día");
    expect(html).toContain("Reasignar");
  });

  const mixed = [
    row({ volumeId: "v-ready", referenceCode: "co-ready" }),
    row({ volumeId: "v-prep", referenceCode: "co-prep", linkState: "preparing_review", state: "preparing_review", readiness: "preparing" }),
    row({ volumeId: "v-none", referenceCode: "co-none", linkState: "registered", state: "received", readiness: "not_prepared" }),
    row({ volumeId: "v-fail", referenceCode: "co-fail", linkState: "registered", state: "review_failed", readiness: "failed" }),
  ];

  it("says which volumes are ready to review, and links Open only from those", async () => {
    const html = await queue("en", true, mixed);
    expect(html).toContain(">State</th>");
    expect(html).toMatch(/text-saffron-deep">Ready to review</);
    expect(html).toMatch(/text-indigo">Preparing review images</);
    expect(html).toMatch(/text-stone-600">Review images not prepared yet</);
    expect(html).toMatch(/text-madder-deep">Review images failed</);
    expect(html).toMatch(/<a[^>]*href="\/admin\/capture\/qc\/v-ready"[^>]*>Open<\/a>/);
    for (const id of ["v-prep", "v-none", "v-fail"]) expect(html).not.toContain(`href="/admin/capture/qc/${id}"`);
    expect(html.match(/Review opens when the images are ready/g)).toHaveLength(3);
    // Assigning a reviewer does not wait for the images.
    expect(html.match(/>Reassign<\/button>/g)).toHaveLength(4);
  });

  it("says the same in Spanish", async () => {
    const html = await queue("es", true, mixed);
    expect(html).toContain(">Estado</th>");
    expect(html).toContain("Listo para revisar");
    expect(html).toContain("Preparando imágenes para revisión");
    expect(html).toContain("Imágenes para revisión por preparar");
    expect(html).toContain("Error al preparar las imágenes para revisión");
    expect(html.match(/Se podrá revisar cuando las imágenes estén listas/g)).toHaveLength(3);
  });
});

// @version v0.12.0
