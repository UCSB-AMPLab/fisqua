/**
 * Tests — one address, two viewers: capture QC and the page check
 *
 * This suite mounts the volume's viewer route with its own loader and
 * `shouldRevalidate`; only the two reads the loader makes are replaced.
 * It presses each layout of capture QC (Single pages, Openings, Sheet)
 * on a volume that was never processed and on one with a page check,
 * and pins that each stays in capture QC with that layout on; and that
 * the address the task and Volumes link to opens the page check.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub, RouterContextProvider, useLoaderData } from "react-router";
import { mount, mountDom, settle } from "./dom";
import { tenantContext, userContext } from "../../app/context";
import ViewerPage, { loader, shouldRevalidate } from "../../app/routes/_auth.admin.capture.qc.$volumeId";
import { pageCheckPath } from "../../app/lib/tasks/kinds/page-check.server";
import { resetDecisionQueues } from "../../app/lib/capture/use-decision-queue";
import en from "../../app/locales/en/capture";

const reads = vi.hoisted(() => ({ check: null as unknown, volume: null as unknown }));
vi.mock("~/lib/capture/viewer.server", () => ({ loadCaptureQcVolume: async () => reads.volume, loadPageCheck: async () => reads.check }));
vi.mock("~/lib/volunteer.server", () => ({ requireVolunteerCaptureAccess: async () => undefined }));

const T0 = Date.UTC(2026, 9, 20, 12);
const CHECK = {
  volume: { id: "v-1", referenceCode: "co-test-0001", title: "Test volume one" }, worker: true, deliveryId: "d-1", previews: false, imageBase: "https://images.example.test/t/co-test-0001/", unchanged: 0,
  pages: [{ pageKey: "img_1", position: 1, role: "single", quarterTurns: 0, flags: [], answer: null, fullImage: false, mustLook: true }],
  outside: [],
  check: { id: "c-1", revision: 1, finished: false, outcome: null, superseded: false, earlier: false, flagsPending: false, mayAnswer: true },
};

let resources: any;
beforeAll(async () => {
  mountDom("https://neogranadina.fisqua.test/admin/capture/qc/v-1");
  resources = (await import("../../app/locales")).default;
});
let unmount: (() => Promise<void>) | null = null;
beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({}));
  reads.check = null;
  reads.volume = {
    volume: CHECK.volume,
    reviewer: { id: "u-1", name: "Test Reviewer" },
    delivery: { manifestId: "delivery-1", handover: 1, receivedAt: T0, rejectedRecords: 0 },
    openings: [{ captuaRecordId: 1001, sequence: 1, scannerStatus: "in_review", images: [{ captureId: "cap-1", role: "single", pageKey: "co-test-img_1_c1" }], decision: null, rotations: [], earlier: null }],
    counts: { openings: 1, images: 1, approved: 0, rejected: 0, excluded: 0, decided: 0 },
    revision: 1, canDecide: true, locked: false, tiles: { state: "none" },
  };
});
afterEach(async () => {
  await unmount?.();
  unmount = null;
  resetDecisionQueues();
  vi.unstubAllGlobals();
});

async function open(address: string) {
  const context: any = new RouterContextProvider();
  context.set(tenantContext, { id: "t-1", digitizationEnabled: true } as any);
  context.set(userContext, { id: "u-1" } as any);
  context.cloudflare = { env: { DB: {} } };
  const i18n = i18next.createInstance();
  await i18n.init({ lng: "en", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([
    {
      path: "/admin/capture/qc/:volumeId",
      loader: ({ request, params }: any) => loader({ request, params, context } as any),
      shouldRevalidate,
      Component: () => <ViewerPage {...({ loaderData: useLoaderData(), params: { volumeId: "v-1" }, matches: [] } as any)} />,
      ErrorBoundary: () => <p>Not found</p>,
    } as any,
  ]);
  const m = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={[address]} /></I18nextProvider>);
  unmount = m.unmount;
  await settle(20);
  const named = (name: string) => (Array.from(m.container.querySelectorAll("button")) as any[]).find((b) => b.textContent === name);
  return {
    named,
    text: () => m.container.textContent as string,
    press: async (name: string) => {
      await act(async () => void named(name).dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
      await settle(20);
    },
  };
}

describe("the layouts of capture QC", () => {
  for (const [what, check] of [["a volume that was never processed", null], ["a volume with a page check", CHECK]] as const) {
    it(`stay in capture QC on ${what}`, async () => {
      reads.check = check;
      const v = await open("/admin/capture/qc/v-1");
      for (const layout of [en.viewer.view_pages, en.viewer.view_sheet, en.viewer.view_spreads]) {
        await v.press(layout);
        expect(v.text()).not.toContain("Not found");
        expect(v.named(en.check.finish)).toBeUndefined();
        expect(v.named(layout).getAttribute("aria-pressed")).toBe("true");
      }
    });
  }
});

describe("the page check", () => {
  it("opens at the address its task links to", async () => {
    reads.check = CHECK;
    const v = await open(pageCheckPath("v-1", "c-1"));
    expect(v.named(en.check.finish)).toBeDefined();
    expect(v.named(en.viewer.view_pages)).toBeUndefined();
  });
});

// @version v0.12.0
