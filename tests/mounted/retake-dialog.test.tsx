/**
 * Tests — the dialog of a retake request, on the page
 *
 * This suite mounts `RetakeDialog` in a LinkeDOM document under a router
 * whose action records what is posted. It pins that a missing page asks
 * for its gap and then for one of the entries there, and posts both;
 * that a gap with one entry takes it; that a refusal is shown and the
 * dialog stays open, and an answer closes it; that withdrawing is the
 * one confirmation in madder, and has its own sentences when the notes
 * would not fit; and that a volume no scanner handed over
 * shows the command, with the page or gap filled in, and posts nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import type { RetakeRequestRow } from "../../app/lib/capture/retakes.server";
import en from "../../app/locales/en/capture";
import { mount, mountDom, settle } from "./dom";

let posted: Record<string, string>[] = [];
let answer: unknown = { ok: true };
let closed = 0;
let Dialog: any;
let i18n: any;

const page = (position: number) => ({ position, imageUrl: `https://images.example.org/${position}`, pageKey: `co-test-001-img_000${position}_c0` });
const REQUEST: RetakeRequestRow = {
  id: "q-1", volumeId: "v", referenceCode: "co-test-001", volumeName: "Test volume", pagePosition: 2, problem: "missing", note: null, askedBy: "Test Admin",
  askedAt: 1, pagesRevision: 3, outstandingDays: 0, kind: "insert", status: "waiting", captua: true,
  choices: {
    pages: [page(1), page(2), page(3)],
    gaps: [
      { after: 1, entries: [{ id: "e1", title: "First", startPage: 1 }, { id: "e2", title: null, startPage: 2 }] },
      { after: 2, entries: [{ id: "e2", title: null, startPage: 2 }] },
    ],
  },
};

beforeAll(async () => {
  mountDom("http://localhost/admin/capture/retakes");
  Dialog = (await import("../../app/components/capture/retake-dialog")).RetakeDialog;
  const resources = (await import("../../app/locales")).default;
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources, interpolation: { escapeValue: false } });
});
beforeEach(() => {
  posted = [];
  answer = { ok: true };
  closed = 0;
});

async function open(over: Partial<RetakeRequestRow> = {}, mode = "send") {
  const Stub = createRoutesStub([
    {
      path: "/admin/capture/retakes",
      Component: () => (
        <Dialog request={{ ...REQUEST, ...over }} mode={mode} command={{ target: "staging", tenant: "test", actorEmail: "a@example.org" }} onClose={() => (closed += 1)} />
      ),
      action: async ({ request }: any) => {
        posted.push(Object.fromEntries(new URLSearchParams(await request.text())));
        return answer;
      },
    },
  ]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={["/admin/capture/retakes"]} /></I18nextProvider>);
  await settle(5);
  const buttons = () => Array.from(view.container.querySelectorAll("button")) as any[];
  const named = (name: string) => buttons().find((b) => b.getAttribute("aria-label") === name || b.textContent === name);
  const press = async (name: string) => {
    await act(async () => {
      named(name).dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true }));
    });
    await settle(10);
  };
  return { ...view, named, press };
}

describe("a missing page", () => {
  it("asks for the gap, then the entry, and posts both", async () => {
    const d = await open();
    expect(d.container.textContent).toContain("Where does the missing page go?");
    expect(d.container.textContent).toContain("Flagged page");
    expect(d.named("Send to the scanner").hasAttribute("disabled")).toBe(true);
    await d.press("Before page 2");
    expect(d.named("Before page 2").textContent).toBe("Missing page");
    expect(Array.from(d.container.querySelectorAll("option")).map((o: any) => o.textContent)).toEqual(["Choose an entry", "First", "Untitled entry, from page 2"]);
    expect(d.named("Send to the scanner").hasAttribute("disabled")).toBe(true);
    // The gap after page 2 has one entry, which is taken.
    await d.press("After page 2");
    expect(d.named("Send to the scanner").hasAttribute("disabled")).toBe(false);
    await d.press("Send to the scanner");
    expect(posted).toEqual([{ _action: "send", requestId: "q-1", problem: "missing", gapAfter: "2", pagesRevision: "3", entryId: "e2" }]);
    expect(closed).toBe(1);
    await d.unmount();
  });

  it("shows a refusal and stays open", async () => {
    answer = { ok: false, reason: "changed" };
    const d = await open();
    await d.press("After page 2");
    await d.press("Send to the scanner");
    expect(d.container.querySelector("[role=alert]")!.textContent).toBe("The request was not saved. Reload the page and try again.");
    expect(closed).toBe(0);
    await d.unmount();
  });
});

it("asks for the entry of a page already inserted", async () => {
  const d = await open({ status: "needs_entry", choices: { pages: [], gaps: [{ ...REQUEST.choices!.gaps[1], through: 4 }] } }, "place");
  expect(d.container.textContent).toContain("Inserted pages: 3 to 4");
  await d.press("Choose an entry");
  expect(posted).toEqual([{ _action: "place", requestId: "q-1", problem: "missing", from: "3", through: "4", pagesRevision: "3", entryId: "e2" }]);
  await d.unmount();
});

it("confirms a withdrawal in madder, and says what may still come of one sent", async () => {
  const d = await open({ status: "sent", choices: null }, "withdraw");
  expect(d.container.textContent).toContain("a new image may still come");
  expect(d.named("Withdraw").getAttribute("class")).toContain("bg-madder");
  await d.press("Withdraw");
  expect(posted).toEqual([{ _action: "withdraw", requestId: "q-1", problem: "missing" }]);
  await d.unmount();
});

it("says why a withdrawal was refused when the notes would not fit, and not that a request was not sent", async () => {
  for (const [reason, line] of [["notes_too_long", "withdraw_notes_too_long"], ["opening_notes_too_long", "withdraw_opening_notes_too_long"]] as const) {
    answer = { ok: false, reason };
    const d = await open({ status: "sent", choices: null }, "withdraw");
    await d.press("Withdraw");
    const said = d.container.querySelector("[role=alert]")!.textContent;
    expect(said).toBe((en.retakes as Record<string, string>)[line]);
    expect(said).toContain("not withdrawn");
    expect(closed).toBe(0);
    await d.unmount();
  }
});

describe("a volume no scanner handed over", () => {
  it("shows the command of a replacement in place of sending", async () => {
    const d = await open({ captua: false, kind: "replace", problem: "blur", choices: { pages: REQUEST.choices!.pages, gaps: [] } });
    expect(d.container.textContent).toContain("Ask for a new image of page 2");
    expect(d.named("Send to the scanner")).toBeUndefined();
    await d.press("Show the command");
    const shown = d.container.querySelector("pre")!.textContent!;
    expect(shown).toContain("capture retake --target staging --tenant test");
    expect(shown).toContain("--actor-email a@example.org --request q-1");
    expect(shown).toContain("--replaces co-test-001-img_0002_c0");
    expect(posted).toEqual([]);
    await d.unmount();
  });

  it("names the gap and the entry of a missing page", async () => {
    const d = await open({ captua: false, choices: { pages: [page(1), page(2)], gaps: [{ after: 0, entries: [] }, { after: 1, entries: [{ id: "e1", title: "First", startPage: 1 }] }] }, pagePosition: 1 });
    await d.press("Before page 1");
    await d.press("Show the command");
    expect(d.container.querySelector("pre")!.textContent).toMatch(/--after start$/);
    await d.press("After page 1");
    expect(d.container.querySelector("pre")).toBeNull();
    await d.press("Show the command");
    expect(d.container.querySelector("pre")!.textContent).toMatch(/--after co-test-001-img_0001_c0 --entry e1$/);
    await d.unmount();
  });
});

// @version v0.12.0
