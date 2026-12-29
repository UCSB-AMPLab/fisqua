/**
 * Tests — the capture QC viewer, rendered
 *
 * This suite renders the capture QC viewer from fixed loader data, in
 * English and Spanish, and pins what a person sees before any script
 * runs:
 *
 *   - windowing: of a long volume only the openings on screen and two
 *     either side are mounted, around the opening the address names;
 *   - each opening: a group named by its number and decision, the line
 *     above it with its page keys and a rejection's reason and image to
 *     retake, Approve as
 *     a toggle, and the rotate buttons, one for a single image;
 *   - the rail: the current opening, its rotation, a rejection's reason
 *     and image to retake in its details and its history, the hold
 *     sentence, led by the Retakes requested badge when the handover has
 *     a rejected record and every opening is approved, the live region,
 *     and no button to start processing;
 *   - the contact sheet: a rejection's reason and image to retake;
 *   - each banner: no review images, preparing, failed, locked (with
 *     no decision controls), a new handover, and a filter that matches
 *     nothing; and, for ready review images, a banner only when access
 *     to them could not be had;
 *   - the problem form: the shared vocabulary in two groups; each
 *     problem's decision (a rejection, asking which image on a pair, an
 *     exclusion, an approval with the problem noted, a missing page as
 *     verso or recto, or a request); a note required for Other; missing
 *     pages and requests offered only when the handover allows them,
 *     and why not otherwise; a pair's rejection recorded without a side
 *     opening with Both;
 *   - clearing a decision: Clear decision in the margin and the rail of
 *     a decided opening the unit has not fetched, none once it has or
 *     for someone who may not decide, and "Decision cleared." in the
 *     history with the rotation still held;
 *   - an earlier handover's images: the Earlier images toggle only on
 *     an opening with an earlier rejection, and, pressed, the rejected
 *     images in the same box with the handover, reason and side;
 *   - the contact sheet's thumbnails from the review tiles, at 96 or 200
 *     pixels, comma encoded, token in the query, lazy, contained and
 *     turned, and placeholders without access or token;
 *   - the purged banner, in English and Spanish;
 *   - a handover whose calibration shots were skipped: the rail says the
 *     volume has none, with the reason given, in English and Spanish, and
 *     says nothing for one with shots or with no statement;
 *   - the top bar: the back link to the capture QC queue, and Lucide's
 *     arrow, undo and redo icons in place of inline paths, as the
 *     segmentation viewer now draws them too.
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
import enViewer from "../../app/locales/en/viewer";
import esViewer from "../../app/locales/es/viewer";
import enCommon from "../../app/locales/en/common";
import esCommon from "../../app/locales/es/common";
import ViewerPage from "../../app/routes/_auth.admin.capture.qc.$volumeId";
import { CaptureQcBanners } from "../../app/components/capture/viewer/capture-qc-viewer";
import { ProblemForm } from "../../app/components/capture/viewer/problem-form";
import { CaptureQcRail } from "../../app/components/capture/viewer/capture-qc-rail";
import { OpeningRow } from "../../app/components/capture/viewer/opening-row";
import { ContactSheet } from "../../app/components/capture/viewer/contact-sheet";
import { ViewerTopBar } from "../../app/components/viewer/viewer-top-bar";
import { initialState, type CaptureQcVolume, type TilesState, type ViewerOpening } from "../../app/lib/capture/viewer";
import type { QueueRefusal } from "../../app/lib/capture/use-decision-queue";
import type { ReviewAccessState } from "../../app/lib/capture/use-review-access";

const T0 = Date.UTC(2026, 9, 20, 12);

function opening(i: number): ViewerOpening {
  const id = 1000 + i;
  const single = i === 3;
  return {
    captuaRecordId: id,
    sequence: i,
    scannerStatus: "in_review",
    images: single
      ? [{ captureId: `cap-${i}`, role: "single", pageKey: `co-test-img_${i}_c1` }]
      : [
          { captureId: `cap-${i}`, role: "left", pageKey: `co-test-img_${i}_c1` },
          { captureId: `cap-${i}`, role: "right", pageKey: `co-test-img_${i}_c2` },
        ],
    decision:
      i === 1
        ? { decision: "approved", reason: null, side: null, note: null, decidedBy: "Test Reviewer", decidedAt: T0 }
        : i === 2
          ? { decision: "rejected", reason: "glare", side: "left", note: "Lamp", decidedBy: "Test Reviewer", decidedAt: T0 }
          : null,
    rotations: i === 1 ? [{ captureId: "cap-1", role: "right", quarterTurns: 1 }] : [],
    earlier: null,
  };
}

function volume(count: number, overrides: Partial<CaptureQcVolume> = {}): CaptureQcVolume {
  const openings = Array.from({ length: count }, (_, k) => opening(k + 1));
  return {
    volume: { id: "v-1", referenceCode: "co-test-0001", title: "Test volume one" },
    reviewer: { id: "u-1", name: "Test Reviewer" },
    delivery: { manifestId: "delivery-1", handover: 1, receivedAt: T0, rejectedRecords: 0 },
    openings,
    counts: { openings: count, images: openings.reduce((n, o) => n + o.images.length, 0), approved: 1, rejected: 1, excluded: 0, decided: 2 },
    revision: 1,
    canDecide: true,
    locked: false,
    tiles: { state: "none" },
    ...overrides,
  };
}

async function i18n(lang: "en" | "es") {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({
    lng: lang,
    fallbackLng: "es",
    defaultNS: "common",
    resources: {
      en: { capture: enCapture, viewer: enViewer, common: enCommon },
      es: { capture: esCapture, viewer: esViewer, common: esCommon },
    },
    interpolation: { escapeValue: false },
  });
  return inst;
}

async function renderPage(data: CaptureQcVolume, query = "", lang: "en" | "es" = "en") {
  const Stub = createRoutesStub([
    {
      path: "/admin/capture/qc/:volumeId",
      Component: () => React.createElement(ViewerPage, { loaderData: data, actionData: undefined, params: { volumeId: "v-1" }, matches: [] } as any),
    },
  ]);
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: await i18n(lang) }, React.createElement(Stub, { initialEntries: [`/admin/capture/qc/v-1${query}`] })),
  );
}

async function renderNode(node: React.ReactElement, lang: "en" | "es" = "en") {
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: await i18n(lang) }, node));
}

/** A component that formats dates reads the root's time zone through the router. */
function inRouter(node: React.ReactElement) {
  const Stub = createRoutesStub([{ path: "/", Component: () => node }]);
  return React.createElement(Stub, { initialEntries: ["/"] });
}

const mounted = (html: string) => [...html.matchAll(/data-opening="(\d+)"/g)].map((m) => Number(m[1]));

describe("windowing", () => {
  it("mounts only the openings on screen and two either side", async () => {
    const html = await renderPage(volume(60));
    expect(mounted(html)).toEqual([1, 2, 3, 4]);
    expect(html.match(/role="group"/g)).toHaveLength(4 + 2);
  });

  it("mounts the window round the opening the address names", async () => {
    const html = await renderPage(volume(60), "?opening=30");
    expect(mounted(html)).toEqual([28, 29, 30, 31, 32, 33]);
    expect(html).toContain("Opening 30 of 60");
  });
});

describe("the openings", () => {
  it("draws each opening as a named group, with its line, controls and rotation", async () => {
    const html = await renderPage(volume(4));
    expect(html).toContain('aria-label="Opening 1, Approved"');
    expect(html).toContain('aria-label="Opening 2, Rejected for retake"');
    expect(html).toContain('aria-label="Opening 4, Undecided"');
    expect(html).toContain("co-test-img_2_c1 / co-test-img_2_c2");
    expect(html).toContain(">Glare/reflection</span>");
    expect(html).toMatch(/>Glare\/reflection<\/span><span class="[^"]*">Verso<\/span>/);
    expect(html).toMatch(/aria-pressed="true"[^>]*aria-label="Approve opening 1"/);
    expect(html).toMatch(/aria-pressed="false"[^>]*aria-label="Approve opening 4"/);
    expect(html).toContain('aria-label="Reject opening 2 for retake"');
    expect(html).toContain('aria-label="Rotate the verso of opening 1"');
    expect(html).toContain('aria-label="Rotate the recto of opening 1"');
    expect(html).toContain('aria-label="Rotate the single page of opening 3"');
    expect(html).not.toContain('aria-label="Rotate the recto of opening 3"');
    expect(html).toContain('aria-label="Verso of opening 1, unprocessed preview"');
  });

  it("shows the current opening in the rail, with the hold and the live region, and no processing button", async () => {
    const html = await renderPage(volume(4), "?opening=1");
    expect(html).toContain("Verso: none · Recto: 90° right");
    expect(html).toContain("by Test Reviewer · ");
    expect(html).toContain("Received from the scanner in handover 1.");
    expect(html).toContain("Processing waits until every opening is approved or excluded.");
    expect(html).toMatch(/aria-live="polite"[^>]*>Opening 1 of 4, Approved</);
    expect(html).not.toContain("Send to processing");
    expect(html).not.toContain("Request retakes");
  });

  it("leads the hold with Retakes requested when a rejected record is all that is left", async () => {
    const approved = (i: number): ViewerOpening => ({
      ...opening(i),
      decision: { decision: "approved", reason: null, side: null, note: null, decidedBy: "Test Reviewer", decidedAt: T0 },
    });
    const allApproved = (rejectedRecords: number) =>
      volume(2, {
        delivery: { manifestId: "delivery-1", handover: 1, receivedAt: T0, rejectedRecords },
        openings: [approved(1), approved(3)],
        counts: { openings: 2, images: 3, approved: 2, rejected: 0, excluded: 0, decided: 2 },
      });
    const held = await renderPage(allApproved(1));
    expect(held).toMatch(/>Retakes requested<\/span> Processing waits until every opening is approved or excluded\./);
    const es = await renderPage(allApproved(1), "", "es");
    expect(es).toMatch(/>Capturas por repetir<\/span> /);
    // No rejected record, or openings still undecided: the sentence alone.
    expect(await renderPage(allApproved(0))).not.toContain("Retakes requested");
    const undecided = volume(4, { delivery: { manifestId: "delivery-1", handover: 1, receivedAt: T0, rejectedRecords: 1 } });
    expect(await renderPage(undecided)).not.toContain("Retakes requested");
    // Locked by a run: processing has the volume, so no badge.
    expect(await renderPage({ ...allApproved(1), locked: true, canDecide: false })).not.toContain("Retakes requested");
  });

  it("shows a rejection's image to retake in the rail and its history", async () => {
    const html = await renderPage(volume(4), "?opening=2");
    expect(html).toMatch(/>Glare\/reflection<\/b> · <b class="[^"]*">Verso<\/b> · by Test Reviewer/);
    expect(html).toContain("Rejected for retake. Reason: Glare/reflection. Side: Verso. Lamp");
    const es = await renderPage(volume(4), "?opening=2", "es");
    expect(es).toContain("Rechazado para repetir. Motivo: Reflejo/Brillo. Lado: Verso. Lamp");
  });

  it("keeps the history sentence without an image for a single image's rejection", async () => {
    const data = volume(4);
    // Opening 3 is a single image.
    data.openings[2] = { ...data.openings[2], decision: { ...data.openings[1].decision!, side: null } };
    const html = await renderPage(data, "?opening=3");
    expect(html).toContain("Rejected for retake. Reason: Glare/reflection. Lamp");
    expect(html).not.toContain("Side: ");
  });

  it("shows a rejection's image to retake on the contact sheet", async () => {
    const html = await renderPage(volume(4), "?view=sheet");
    expect(html).toMatch(/>Glare\/reflection<\/span><span class="text-madder-deep">Verso<\/span>/);
  });

  it("draws an excluded opening with its badge and Exclude pressed, with no turn, and says why in the rail", async () => {
    const data = volume(4);
    data.openings[0] = {
      ...data.openings[0],
      decision: { decision: "excluded", reason: null, side: null, note: "Test shot", decidedBy: "Test Reviewer", decidedAt: T0 },
      rotations: [],
    };
    const html = await renderPage(data, "?opening=1");
    expect(html).toContain('aria-label="Opening 1, Excluded"');
    expect(html).toMatch(/aria-pressed="true"[^>]*aria-label="Exclude opening 1"/);
    expect(html).toMatch(/aria-pressed="false"[^>]*aria-label="Exclude opening 4"/);
    expect(html).toMatch(/aria-pressed="false"[^>]*aria-label="Approve opening 1"/);
    expect(html).not.toContain('aria-label="Rotate the verso of opening 1"');
    expect(html).not.toContain('aria-label="Rotate the recto of opening 1"');
    expect(html).toContain('aria-label="Rotate the verso of opening 4"');
    expect(html).toMatch(/>Excluded<\/span><span class="[^"]*rounded-full bg-stone-500/);
    expect(html).toContain("Not a page. It is left out of processing and publication.");
    expect(html).toContain("Excluded: not a page. Test shot");
    expect(html).toMatch(/aria-live="polite"[^>]*>Opening 1 of 4, Excluded</);
    expect(html).toContain(">Excluded <span class=\"tabular-nums\">1</span>");
    expect(html).toMatch(/aria-pressed="false"[^>]*>Excluded<\/button>/);

    const sheet = await renderPage(data, "?view=sheet");
    expect(sheet).toContain('<span class="text-stone-600">Excluded</span>');

    const es = await renderPage(data, "?opening=1", "es");
    expect(es).toContain('aria-label="Par de páginas 1, Excluido"');
    expect(es).toContain('aria-label="Excluir el par de páginas 1"');
    expect(es).toContain("Excluido: no es una página. Test shot");
  });

  it("shows only the excluded openings under the Excluded filter", async () => {
    const data = volume(4);
    data.openings[3] = {
      ...data.openings[3],
      decision: { decision: "excluded", reason: null, side: null, note: null, decidedBy: "Test Reviewer", decidedAt: T0 },
    };
    const html = await renderPage(data, "?show=excluded");
    expect(mounted(html)).toEqual([4]);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Excluded<\/button>/);
  });

  it("speaks Spanish", async () => {
    const html = await renderPage(volume(4), "?opening=2", "es");
    expect(html).toContain("Par de páginas 2 de 4");
    expect(html).toContain('aria-label="Par de páginas 2, Rechazado para repetir"');
    expect(html).toContain("Volver a Revisión de capturas");
    expect(html).toContain("Este volumen no tiene imágenes para revisión. Aun así, puedes aprobar, rechazar o excluir los pares de páginas.");
  });
});

describe("banners", () => {
  const banner = (props: {
    tiles?: TilesState;
    images?: ReviewAccessState["status"];
    locked?: boolean;
    deliveryChanged?: boolean;
    emptyFilter?: boolean;
  }) =>
    renderNode(
      React.createElement(CaptureQcBanners, {
        tiles: props.tiles ?? { state: "ready" },
        images: props.images,
        locked: props.locked ?? false,
        deliveryChanged: props.deliveryChanged ?? false,
        emptyFilter: props.emptyFilter ?? false,
      }),
    );

  it("says the review images were deleted once their purge started, and asks for no access", async () => {
    const purged = "The review images were deleted after processing.";
    expect(await banner({ tiles: { state: "purged" } })).toContain(purged);
    expect(await banner({ tiles: { state: "purged" }, images: "none" })).not.toContain("could not be loaded");
    // Processing locks the volume before its tiles are purged: both are said.
    const locked = await banner({ tiles: { state: "purged" }, locked: true });
    expect(locked).toContain(purged);
    expect(locked).toContain("Processing has started on this volume.");
    expect(await banner({ tiles: { state: "purged" }, locked: true, deliveryChanged: true })).not.toContain(purged);
    const html = await renderPage(volume(4, { tiles: { state: "purged" }, locked: true, canDecide: false }));
    expect(html).toContain(purged);
    const es = await renderPage(volume(4, { tiles: { state: "purged" } }), "", "es");
    expect(es).toContain("Las imágenes para revisión se borraron después del procesamiento.");
  });

  it("says each state", async () => {
    expect(await banner({ tiles: { state: "none" } })).toContain("This volume has no review images. You can still record decisions.");
    expect(await banner({ tiles: { state: "preparing" } })).toContain(
      "Review images are being prepared. You can still record decisions.",
    );
    expect(await banner({ tiles: { state: "failed" } })).toContain(
      "The review images could not be prepared. You can still record decisions.",
    );
    expect(await banner({ locked: true, tiles: { state: "none" } })).toBe(
      (await banner({ locked: true })).toString(),
    );
    expect(await banner({ locked: true })).toContain(
      "Processing has started on this volume. Its decisions can no longer be changed.",
    );
    const changed = await banner({ deliveryChanged: true, locked: true });
    expect(changed).toContain("A new handover of this volume arrived. Reload the page to review it.");
    expect(changed).not.toContain("Processing has started");
    expect(changed).toContain('role="alert"');
    expect(await banner({ emptyFilter: true })).toContain("No openings match this filter.");
    expect(await banner({})).toBe("");
  });

  it("follows access to the review tiles", async () => {
    const none = "This volume has no review images. You can still record decisions.";
    const unavailable = "The review images could not be loaded. You can still record decisions.";
    expect(await banner({ tiles: { state: "ready" }, images: "loading" })).toBe("");
    expect(await banner({ tiles: { state: "ready" }, images: "ready" })).toBe("");
    const failed = await banner({ tiles: { state: "ready" }, images: "unavailable" });
    expect(failed).toContain(unavailable);
    expect(failed).not.toContain(none);
    expect(failed).toContain('role="status"');
    // Access is asked for only when the tiles are ready.
    expect(await banner({ tiles: { state: "none" }, images: "none" })).toContain(none);
    expect(await banner({ tiles: { state: "failed" }, images: "none" })).not.toContain(unavailable);
    expect(await banner({ locked: true, tiles: { state: "ready" }, images: "unavailable" })).not.toContain(unavailable);
  });

  it("shows the locked banner and no decision controls on a locked volume", async () => {
    const html = await renderPage(volume(4, { locked: true, canDecide: false }));
    expect(html).toContain("Processing has started on this volume. Its decisions can no longer be changed.");
    expect(html).not.toContain("This volume has no review images.");
    expect(html).not.toContain("Approve opening");
    expect(html).not.toContain("Reject opening");
    expect(html).toContain('aria-label="Make opening 1 current"');
  });

  it("shows the empty filter when nothing matches", async () => {
    const html = await renderPage(volume(2), "?show=undecided");
    expect(html).toContain("No openings match this filter.");
    expect(mounted(html)).toEqual([]);
  });
});

describe("the way to the volume's page", () => {
  const link = /<a[^>]*href="\/admin\/capture\/volumes\/v-1"[^>]*>Open the volume<\/a>/;

  it("is offered to those who work in capture", async () => {
    expect(await renderPage(volume(2, { worker: true }))).toMatch(link);
    expect(await renderPage(volume(2))).not.toMatch(link);
  });

  it("comes with a line saying that nothing is left to do, once the images are published", async () => {
    const left = "There is nothing left to do here. The images of this volume are published.";
    const decided = volume(2, { published: true, worker: true, locked: true, canDecide: false });
    const html = await renderPage(decided, "?show=undecided");
    expect(html).toContain(left);
    expect(html).toMatch(link);
    expect(html).not.toContain("No openings match this filter.");
    expect(html).not.toContain("Processing has started on this volume.");
    const reviewer = await renderPage({ ...decided, worker: false }, "?show=undecided");
    expect(reviewer).toContain(left);
    expect(reviewer).not.toMatch(link);
    expect(await renderPage(decided, "?show=undecided", "es")).toContain("Aquí no queda nada por hacer.");
    // The decisions can still be looked at, under the same line.
    const all = await renderPage(decided);
    expect(all).toContain(left);
    expect(mounted(all)).toEqual([1, 2]);
    expect(await renderPage(decided, "?show=excluded")).toContain("No openings match this filter.");
  });
});

describe("the problem form", () => {
  const form = (props: Record<string, unknown> = {}) =>
    renderNode(React.createElement(ProblemForm, { n: 7, onDecide: () => {}, onCancel: () => {}, ...props }));
  const decided = (problem: string, extra: Partial<ViewerOpening["decision"] & object> = {}) => ({
    decision: "approved" as const,
    reason: null,
    side: null,
    note: null,
    decidedBy: null,
    decidedAt: null,
    problem: problem as never,
    ...extra,
  });

  it("offers the shared vocabulary in two groups, with other at the end, and nothing to record before a choice", async () => {
    const html = await form();
    expect(html).toContain("What&#x27;s wrong with this image?");
    expect(html).toContain("Image quality");
    expect(html).toContain("Sequence or content");
    expect(html.match(/type="radio"/g)).toHaveLength(14);
    expect(html.indexOf("Motion blur")).toBeLessThan(html.indexOf("Damaged"));
    expect(html.indexOf("Blank")).toBeLessThan(html.indexOf(">Other<"));
    expect(html).not.toContain("Reject for retake</button>");
  });

  it("turns an image-quality problem into a rejection, asking which image on a pair", async () => {
    const html = await form({ pair: true, initial: decided("glare", { decision: "rejected", reason: "glare" }) });
    expect(html).toContain("Side to retake");
    expect(html).toMatch(/<button type="button" disabled=""[^>]*>Reject for retake<\/button>/);
    expect(html).toContain("the rejection joins this pass");
    const single = await form({ initial: decided("glare", { decision: "rejected", reason: "glare" }) });
    expect(single).not.toContain("Side to retake");
    expect(single).toMatch(/<button type="button" class="[^"]*">Reject for retake<\/button>/);
  });

  it("requires a note for Other", async () => {
    const html = await form({ initial: decided("other", { decision: "rejected", reason: "other" }) });
    expect(html).toContain('aria-required="true"');
    expect(html).toMatch(/<button type="button" disabled=""[^>]*>Reject for retake<\/button>/);
  });

  it("turns repeated into an exclusion, and damaged, out of order and blank into approvals with the problem noted", async () => {
    expect(await form({ initial: decided("repeated", { decision: "excluded" }) })).toMatch(/>Exclude<\/button>/);
    for (const p of ["damaged", "out_of_order", "blank"]) {
      expect(await form({ initial: decided(p) })).toMatch(/>Approve, noting the problem<\/button>/);
    }
  });

  it("offers a missing page (verso or recto) and a request on a pair when the handover allows them", async () => {
    const html = await form({ pair: true, initial: decided("missing", { decision: "missing_page", side: "left" }), missing: { offered: true, why: null }, onRequest: () => {} });
    expect(html).toContain("Which page is missing?");
    expect(html).toContain(">Verso</label>");
    expect(html).toContain(">Recto</label>");
    expect(html).not.toMatch(/>Left<|>Right</);
    expect(html).toMatch(/>Mark the page missing<\/button>/);
    expect(html).toContain("Request openings that were never captured");
    expect(html).toContain("After opening 7");
  });

  it("offers only the request on an opening with one image", async () => {
    const html = await form({ initial: decided("missing", { decision: "missing_page" }), missing: { offered: true, why: null }, onRequest: () => {} });
    expect(html).not.toContain("Mark the page missing");
    expect(html).toContain("This opening has one image");
    expect(html).toContain("Request openings that were never captured");
  });

  it("offers no exclusion of a published opening, and only a side of it that is not published as missing", async () => {
    const missing = { offered: true, why: null };
    const both = await form({ pair: true, published: ["left", "right"], initial: decided("missing", { decision: "missing_page", side: "left" }), missing, onRequest: () => {} });
    expect(both).not.toContain('value="repeated"');
    expect(both).not.toContain("Mark the page missing");
    expect(both).toContain("Both pages of this opening are already published");
    expect(both).toContain("Request openings that were never captured");
    const one = await form({ pair: true, published: ["right"], initial: decided("missing", { decision: "missing_page", side: "right" }), missing, onRequest: () => {} });
    expect(one).toContain(">Verso</label>");
    expect(one).not.toContain(">Recto</label>");
    expect(one).toMatch(/<button type="button" disabled=""[^>]*>Mark the page missing<\/button>/);
  });

  it("says why missing pages and requests are not offered", async () => {
    const old = await form({ pair: true, initial: decided("missing", { decision: "missing_page", side: "left" }), missing: { offered: false, why: "contract" } });
    expect(old).toContain("older than 1.9");
    expect(old).not.toContain("Mark the page missing");
    const locked = await form({ pair: true, initial: decided("missing", { decision: "missing_page", side: "left" }), missing: { offered: false, why: "locked" } });
    expect(locked).toContain("Processing has started on this volume");
  });

  it("starts from a rejection recorded before problems were, by its reason", async () => {
    const html = await form({ initial: { decision: "rejected", reason: "blur", side: null, note: "Lamp", decidedBy: null, decidedAt: null } });
    expect(html).toMatch(/checked="" value="blur"/);
    expect(html).toMatch(/>Lamp<\/textarea>/);
  });

  it("opens on a pair's rejection recorded without a side with Both chosen, and shows Both", async () => {
    const legacy: ViewerOpening = { ...opening(2), decision: { ...opening(2).decision!, side: null } };
    const html = await renderNode(inRouter(
      React.createElement(CaptureQcRail, {
        referenceCode: "co-test-0001",
        reviewerName: "Test Reviewer",
        imageCount: 2,
        openingCount: 1,
        counts: { approved: 0, rejected: 1, excluded: 0, undecided: 0 },
        opening: legacy,
        state: initialState(legacy),
        handover: 1,
        receivedAt: T0,
        canDecide: true,
        rejectOpen: true,
        onDecide: () => {},
        onCancelReject: () => {},
        refusal: null,
        announcement: "",
        collapsed: false,
        onToggle: () => {},
      }),
    ));
    const checked = (html.match(/<input id="[^"]*-side-[a-z]+"[^>]*>/g) ?? []).filter((i) => i.includes('checked=""'));
    expect(checked).toHaveLength(1);
    expect(checked[0]).toContain('value="both"');
    expect(html).toContain("Rejected for retake. Reason: Glare/reflection. Side: Both pages. Lamp");
  });
});

describe("a decision refused while the opening's new image is still to come", () => {
  const rail = (refusal: QueueRefusal, lang?: "en" | "es") =>
    renderNode(
      inRouter(
        React.createElement(CaptureQcRail, {
          referenceCode: "co-test-0001", reviewerName: "Test Reviewer", imageCount: 2, openingCount: 3,
          counts: { approved: 0, rejected: 1, excluded: 0, undecided: 2 }, opening: opening(1), state: initialState(opening(1)), handover: 1, receivedAt: T0,
          canDecide: true, rejectOpen: false, onDecide: () => {}, onCancelReject: () => {}, refusal, announcement: "", collapsed: false, onToggle: () => {},
        }),
      ),
      lang,
    );

  it("names the opening by its number, for an approval and for a clearing, in both languages", async () => {
    const approval: QueueRefusal = { kind: "awaiting_retake", opening: 2, clearing: false };
    expect(await rail(approval)).toContain("A new image has been requested for opening 2, so it cannot be approved until the next handover arrives. The approval was not saved.");
    expect(await rail(approval, "es")).toContain(
      "Ya se solicitó una imagen nueva del par de páginas 2, así que no podrás aprobarlo hasta que llegue la siguiente entrega. No se guardó la aprobación.",
    );
    const clearing: QueueRefusal = { ...approval, clearing: true };
    expect(await rail(clearing)).toMatch(/A new image has been requested for opening 2, so its decision cannot be cleared until the next handover arrives\.</);
    expect(await rail(clearing, "es")).toMatch(/Ya se solicitó una imagen nueva del par de páginas 2, así que no podrás elegir “Dejar sin resolver” hasta que llegue la siguiente entrega\.</);
  });
});

describe("clearing a decision", () => {
  const rowOf = (html: string, n: number) => html.split('data-opening="').find((part) => part.startsWith(`${n}"`)) ?? "";

  it("offers Clear decision on a decided opening the unit has not fetched, in its margin and in the rail", async () => {
    const html = await renderPage(volume(4), "?opening=1");
    expect(rowOf(html, 1)).toContain('aria-label="Clear decision"');
    expect(rowOf(html, 2)).toContain('aria-label="Clear decision"');
    expect(rowOf(html, 4)).not.toContain('aria-label="Clear decision"');
    expect(html).toMatch(/<\/svg>Clear decision<\/button>/);
    const es = await renderPage(volume(4), "?opening=1", "es");
    expect(es).toContain('aria-label="Dejar sin resolver"');
  });

  it("offers no Clear decision once the unit has fetched the decision, nor to someone who may not decide", async () => {
    const data = volume(4);
    data.openings[0] = { ...data.openings[0], decision: { ...data.openings[0].decision!, sentAt: T0 + 5 } };
    const html = await renderPage(data, "?opening=1");
    expect(rowOf(html, 1)).not.toContain("Clear decision");
    expect(rowOf(html, 2)).toContain('aria-label="Clear decision"');
    expect(html).not.toMatch(/<\/svg>Clear decision<\/button>/);
    const locked = await renderPage(volume(4, { locked: true, canDecide: false }), "?opening=2");
    expect(locked).not.toContain("Clear decision");
  });

  it("says in the history that the decision was cleared, with the rotation still held", async () => {
    const o = opening(1);
    const html = await renderNode(
      inRouter(
        React.createElement(CaptureQcRail, {
          referenceCode: "co-test-0001",
          reviewerName: "Test Reviewer",
          imageCount: 2,
          openingCount: 1,
          counts: { approved: 0, rejected: 0, excluded: 0, undecided: 1 },
          opening: o,
          state: { decision: null, turns: { "right:cap-1": 1 } },
          handover: 1,
          receivedAt: T0,
          canDecide: true,
          rejectOpen: false,
          cleared: true,
          onClear: () => {},
          onDecide: () => {},
          onCancelReject: () => {},
          refusal: null,
          announcement: "",
          collapsed: false,
          onToggle: () => {},
        }),
      ),
    );
    expect(html).toContain("Decision cleared.");
    expect(html).toContain("Not saved yet. The rotation is sent with this opening");
    expect(html).not.toMatch(/<\/svg>Clear decision<\/button>/);
  });
});

describe("an earlier handover's missing page", () => {
  it("names the missing page in the comparison caption, with its side", async () => {
    const earlier: ViewerOpening["earlier"] = {
      deliveryId: "delivery-0",
      handover: 1,
      images: [
        { captureId: "cap-old", role: "left", pageKey: "co-test-old_2_c1" },
        { captureId: "cap-old", role: "right", pageKey: "co-test-old_2_c2" },
      ],
      decision: { decision: "missing_page", reason: null, side: "left", note: null, decidedBy: "Test Reviewer", decidedAt: T0 },
    };
    const shown = await renderNode(
      React.createElement(OpeningRow, {
        opening: { ...opening(2), decision: null, earlier },
        state: { decision: null, turns: {} },
        view: "spreads",
        pw: 300,
        width: 712,
        height: 440,
        current: true,
        canDecide: true,
        comparing: true,
        onCurrent: () => {},
        onApprove: () => {},
        onReject: () => {},
        onRotate: () => {},
        onCompare: () => {},
      }),
      "en",
    );
    expect(shown).toContain("Handover 1, rejected: Missing");
    expect(shown).toMatch(/data-earlier-caption=""[\s\S]*>Verso<\/span>/);
  });
});

describe("an earlier handover's images", () => {
  const earlier: ViewerOpening["earlier"] = {
    deliveryId: "delivery-0",
    handover: 1,
    images: [
      { captureId: "cap-old", role: "left", pageKey: "co-test-old_2_c1" },
      { captureId: "cap-old", role: "right", pageKey: "co-test-old_2_c2" },
    ],
    decision: { decision: "rejected", reason: "blur", side: "right", note: null, decidedBy: "Test Reviewer", decidedAt: T0 },
  };
  const row = (comparing: boolean, withEarlier = true, lang: "en" | "es" = "en") =>
    renderNode(
      React.createElement(OpeningRow, {
        opening: { ...opening(2), decision: null, earlier: withEarlier ? earlier : null },
        state: { decision: null, turns: {} },
        view: "spreads",
        pw: 300,
        width: 712,
        height: 440,
        current: true,
        canDecide: true,
        comparing,
        onCurrent: () => {},
        onApprove: () => {},
        onReject: () => {},
        onRotate: () => {},
        onCompare: () => {},
      }),
      lang,
    );

  it("offers Earlier images only on an opening with an earlier rejection", async () => {
    const html = await row(false);
    expect(html).toMatch(/data-compare=""[^>]*>.*Earlier images<\/button>/);
    expect(html).toContain('data-page-key="co-test-img_2_c1"');
    expect(html).not.toContain("co-test-old_2_c1");
    expect(html).not.toContain("data-earlier-caption");
    expect(await row(false, false)).not.toContain("Earlier images");
  });

  it("swaps in the rejected images in the same box, with a caption naming the handover, reason and side", async () => {
    const shown = await row(true);
    expect(shown).toMatch(/data-compare=""[^>]*>.*Current images<\/button>/);
    expect(shown).toContain('data-page-key="co-test-old_2_c1"');
    expect(shown).toContain('data-page-key="co-test-old_2_c2"');
    expect(shown).not.toContain('data-page-key="co-test-img_2_c1"');
    expect(shown).toContain("Handover 1, rejected: Motion blur");
    expect(shown).toMatch(/data-earlier-caption=""[\s\S]*>Recto<\/span>/);
    // The row keeps its size, and each image its page's.
    expect(shown).toContain('style="width:712px;height:440px"');
    expect(shown.match(/style="width:300px;height:420px"/g)).toHaveLength(4);
    const es = await row(true, true, "es");
    expect(es).toContain("Entrega 1. Motivo: Imagen movida");
    expect(es).toContain("Ver imágenes actuales");
  });
});

describe("the contact sheet's thumbnails", () => {
  const sheet = (access: { base: string; token: () => string | null } | null, zoom = 1) =>
    renderNode(
      React.createElement(ContactSheet, {
        openings: [opening(1), opening(3)],
        states: new Map([
          [1001, initialState(opening(1))],
          [1003, initialState(opening(3))],
        ]),
        currentId: 1001,
        zoom,
        selected: new Set<number>(),
        canDecide: true,
        access,
        onOpen: () => {},
        onToggle: () => {},
      }),
    );
  const BASE = "https://f000.backblazeb2.test/file/review-tiles/co-test/delivery-1/";

  it("reads each page's thumbnail from the review tiles, comma encoded and with the token in the query", async () => {
    const html = await sheet({ base: BASE, token: () => "tok/1" });
    const srcs = [...html.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1]);
    expect(srcs).toEqual([
      `${BASE}co-test-img_1_c1/full/96%2C/0/default.jpg?Authorization=tok%2F1`,
      `${BASE}co-test-img_1_c2/full/96%2C/0/default.jpg?Authorization=tok%2F1`,
      `${BASE}co-test-img_3_c1/full/96%2C/0/default.jpg?Authorization=tok%2F1`,
    ]);
    expect(html).toContain('loading="lazy"');
    expect(html).toContain("object-contain");
    // Opening 1's right page is turned a quarter: drawn on its side.
    expect(html).toContain("width:123px;height:88px;transform:translate(-50%, -50%) rotate(90deg)");
    expect(html).toContain("width:88px;height:123px;transform:translate(-50%, -50%) rotate(0deg)");
  });

  it("asks for 200 pixels when the box times the screen's pixel ratio passes 96", async () => {
    const g = globalThis as { window?: unknown };
    const before = g.window;
    g.window = { devicePixelRatio: 2 };
    try {
      expect(await sheet({ base: BASE, token: () => "tok" })).toContain("/full/200%2C/0/default.jpg?Authorization=tok");
    } finally {
      g.window = before;
    }
  });

  it("draws placeholders without access or without a token", async () => {
    for (const html of [await sheet(null), await sheet({ base: BASE, token: () => null })]) {
      expect(html).not.toContain("<img");
      expect(html.match(/bg-parchment-deep/g)).toHaveLength(3);
    }
  });
});

describe("strict mode", () => {
  it("renders the viewer inside React.StrictMode, with no dialog open and nothing unsaved", async () => {
    const Stub = createRoutesStub([
      {
        path: "/admin/capture/qc/:volumeId",
        Component: () =>
          React.createElement(
            React.StrictMode,
            null,
            React.createElement(ViewerPage, { loaderData: volume(4), actionData: undefined, params: { volumeId: "v-1" }, matches: [] } as any),
          ),
      },
    ]);
    const html = renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n: await i18n("en") }, React.createElement(Stub, { initialEntries: ["/admin/capture/qc/v-1"] })),
    );
    expect(mounted(html)).toEqual([1, 2, 3, 4]);
    expect(html).toContain(">Saved</span>");
    expect(html).not.toContain("Unsaved changes");
  });
});

describe("the top bar", () => {
  const bar = (props: { backTo: string; backLabel: string }) => {
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () =>
          React.createElement(ViewerTopBar, {
            volumeName: "co-test-0001 · Test volume one",
            ...props,
            saveStatus: "saved",
            canUndo: true,
            canRedo: false,
            onUndo: () => {},
            onRedo: () => {},
          }),
      },
    ]);
    return renderNode(React.createElement(Stub, { initialEntries: ["/"] }));
  };

  it("links back where it is told, with Lucide icons", async () => {
    const qc = await bar({ backTo: "/admin/capture/qc", backLabel: "Back to capture QC" });
    expect(qc).toContain('aria-label="Back to capture QC" href="/admin/capture/qc"');
    expect(qc).toContain("lucide-arrow-left");
    expect(qc).toContain("lucide-undo");
    expect(qc).toContain("lucide-redo");
    expect(qc).not.toContain("M10.5 19.5 3 12");
    expect(qc).not.toContain("M9 15 3 9m0 0 6-6");

    const segmentation = await bar({ backTo: "/projects/p-1/volumes", backLabel: "Back to volumes" });
    expect(segmentation).toContain('aria-label="Back to volumes" href="/projects/p-1/volumes"');
  });
});

describe("a handover without calibration shots", () => {
  const withCalibration = (calibration: CaptureQcVolume["delivery"]["calibration"]) =>
    volume(3, { delivery: { manifestId: "delivery-1", handover: 1, receivedAt: T0, rejectedRecords: 0, calibration } });

  it("says so in the rail when the shots were skipped, with the reason given", async () => {
    const html = await renderPage(withCalibration({ status: "skipped", skippedReason: "Card left at the office", shots: 0 }));
    expect(html).toContain("No calibration shots. They were skipped on the scanner for this volume.");
    expect(html).toContain("Reason given: Card left at the office");
  });

  it("says so in Spanish", async () => {
    const html = await renderPage(withCalibration({ status: "skipped", skippedReason: null, shots: 0 }), "", "es");
    expect(html).toContain("Este volumen no tiene tomas de calibración: se omitieron en el escáner.");
    expect(html).not.toContain("Motivo indicado");
  });

  it("says nothing for a handover with shots or with no statement", async () => {
    for (const calibration of [
      { status: "present" as const, skippedReason: null, shots: 4 },
      { status: null, skippedReason: null, shots: 0 },
      undefined,
    ]) {
      const html = await renderPage(withCalibration(calibration));
      expect(html).not.toContain("calibration");
    }
  });
});

// @version v0.12.0
