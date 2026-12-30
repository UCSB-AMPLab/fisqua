/**
 * Tests — the Scanner page after a pairing is approved, mounted
 *
 * This suite mounts the Scanner page in a LinkeDOM document, looks a
 * code up and approves it, and pins that the page then reads its data
 * again every few seconds until a unit has collected its settings, not
 * while the page is hidden, and for a few minutes at most.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { mount, mountDom, settle, submit, typeInto } from "./dom";

let Page: any;
let i18n: any;
let reads = 0;
let scanner: any = null;

beforeAll(async () => {
  mountDom("http://localhost/admin/capture/scanner");
  Page = (await import("../../app/routes/_auth.admin.capture.scanner")).default;
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources: (await import("../../app/locales")).default, interpolation: { escapeValue: false } });
});
beforeEach(() => {
  reads = 0;
  scanner = null;
  (globalThis as any).document.visibilityState = "visible";
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(() => void vi.useRealTimers());

const paired = { name: "rig-1", tokenState: "active", deviceState: "waiting", tokenCreatedAt: 1, lastSeenAt: null, revokedAt: null, mode: null, modeReportedAt: null, version: "s-1:1", unitName: "Sala norte", deviceId: "cap-0001" };

async function approve() {
  const Stub = createRoutesStub([
    {
      path: "/admin/capture/scanner",
      Component: Page,
      loader: () => {
        reads += 1;
        return { scanner, version: scanner?.version ?? "none", workspace: "Test Archive", canManage: true, storedKeys: { applianceId: "rig-1", usable: true, erasedAt: null, revision: 3 } };
      },
      action: async ({ request }: any) => {
        const intent = (await request.formData()).get("intent");
        if (intent === "pair_lookup") return { ok: true, step: intent, pairing: { code: "7KQ-M2X", unitName: "Sala norte", deviceId: "cap-0001", currentTenant: null, replacesLinkedUnit: false } };
        return { ok: true, step: intent };
      },
    },
  ]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={["/admin/capture/scanner"]} /></I18nextProvider>);
  await settle(20);
  await pair(view);
  return view;
}

/** Looks a code up and approves it. */
async function pair(view: any) {
  // LinkeDOM gives an input without a type an empty one, where a browser gives "text".
  view.container.querySelector('input[name="code"]')!.setAttribute("type", "text");
  await typeInto(view.container.querySelector('input[name="code"]')!, "7KQM2X");
  await submit(view.container.querySelector('input[name="code"]')!.closest("form")!);
  await settle(20);
  const button = Array.from(view.container.querySelectorAll("button") as any[]).find((b) => b.textContent === i18n.t("capture:scanner.pair_approve")) as any;
  await act(async () => void button.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
  await settle(20);
  expect(view.container.textContent).toContain(i18n.t("capture:scanner.pair_approved"));
}

const wait = async (ms: number) => {
  await act(async () => void vi.advanceTimersByTime(ms));
  await settle(20);
};

it("reads its data again until the unit has collected, and then stops", async () => {
  const view = await approve();
  const before = reads;
  await wait(5_000);
  expect(reads).toBe(before + 1);
  scanner = paired;
  await wait(5_000);
  expect(view.container.textContent).toContain("Sala norte");
  expect(view.container.textContent).not.toContain(i18n.t("capture:scanner.pair_approved"));
  const after = reads;
  await wait(5_000);
  await wait(5_000);
  expect(reads).toBe(after);
  await view.unmount();
});

it("reads nothing while the page is hidden, nor after a few minutes", async () => {
  const view = await approve();
  const before = reads;
  (globalThis as any).document.visibilityState = "hidden";
  await wait(5_000);
  expect(reads).toBe(before);
  (globalThis as any).document.visibilityState = "visible";
  await wait(5_000);
  expect(reads).toBe(before + 1);
  vi.setSystemTime(Date.now() + 10 * 60_000);
  await wait(5_000);
  await wait(5_000);
  expect(reads).toBe(before + 1);
  await view.unmount();
});

it("reads for the whole time again after a second approval", async () => {
  const view = await approve();
  vi.setSystemTime(Date.now() + 230_000);
  await pair(view);
  vi.setSystemTime(Date.now() + 30_000);
  const before = reads;
  await wait(5_000);
  expect(reads).toBe(before + 1);
  await view.unmount();
});

// @version v0.12.0
