/**
 * Tests — processing and publishing volumes from the Volumes page
 *
 * This suite mounts the Volumes page in a LinkeDOM document with a
 * recorded `fetch`. It pins that selecting volumes says how many cannot
 * be published and why; that publishing asks first, sends one request
 * after another with each volume's run, stops when the person leaves,
 * and shows each volume's own result, whatever the answer; that a volume
 * the server would refuse has its reason in place of the button; and that processing sends the selected volumes that can be
 * processed in one request and says what was refused; and that a row's
 * next step and menu stay in view, the menu placed on the window.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { mount, mountDom, settle } from "./dom";

const URL_ = "http://localhost/admin/capture/volumes";
let Page: any;
let menuPlace: typeof import("../../app/components/capture/volume-actions").menuPlace;
let i18n: any;
let sent: Array<{ url: string; body: any }> = [];
let answers: Array<{ status: number; body: unknown } | Promise<{ status: number; body: unknown }>> = [];

const row = (code: string, over: Record<string, unknown> = {}) => ({
  referenceCode: code, title: `Volume ${code}`, volumeId: `v-${code}`, descriptionId: null, deliveryId: "d", handedOverAt: 1, openings: 3,
  state: "ready", linkState: "review_pending", rejected: 0, problem: null, reviewer: null, nextStep: null, retake: false, reviewStep: "not_applicable", adviceLine: false,
  collection: { id: "s", title: "Test section" }, restricted: false, flagged: 0, pages: 4, startedAt: null, publishFrom: null, runId: `r-${code}`, checkId: null, checkWait: null, held: false, checker: null, sampleOnly: false,
  ...over,
});
const VOLUMES = [row("one"), row("two"), row("three", { state: "pages_to_check" }), row("four", { state: "approved", runId: null }), row("five", { state: "process_again" })];

beforeAll(async () => {
  mountDom(URL_);
  Page = (await import("../../app/routes/_auth.admin.capture.volumes")).default;
  ({ menuPlace } = await import("../../app/components/capture/volume-actions"));
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources: (await import("../../app/locales")).default, interpolation: { escapeValue: false } });
});
beforeEach(() => {
  // LinkeDOM lays nothing out.
  (document.createElement("button").constructor.prototype as any).getBoundingClientRect = () => ({ top: 0, bottom: 0, left: 0, right: 0 });
  sent = [];
  answers = [];
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    sent.push({ url, body: JSON.parse(init.body) });
    const next = (await answers.shift()) ?? { status: 200, body: { publication_id: "p" } };
    return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), { status: next.status });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function open(volumes = VOLUMES, prepare: () => Promise<Response> = async () => Response.json({})) {
  const Stub = createRoutesStub([{ path: "/admin/capture/volumes", Component: () => <Page loaderData={{ volumes, steward: true, candidates: null }} /> }, { path: "/admin/capture/volumes/:volumeId/review-run", action: prepare }]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={["/admin/capture/volumes"]} /></I18nextProvider>);
  await settle(5);
  const click = async (el: any) => {
    if (!el) throw new Error("nothing to press");
    await act(async () => {
      if (el.getAttribute("type") === "checkbox") el.checked = !el.checked;
      el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true }));
    });
    await settle(10);
  };
  const button = (name: string) => (Array.from(view.container.querySelectorAll("button")) as any[]).filter((b) => b.textContent === name);
  const rowOf = (code: string) => (Array.from(view.container.querySelectorAll("tbody tr")) as any[]).find((r) => r.textContent.startsWith(code))!.textContent as string;
  const select = (label: string) => click(view.container.querySelector(`[aria-label="${label}"]`));
  return { ...view, click, button, rowOf, select };
}

describe("the order of the columns", () => {
  it("puts the state before the columns that the held next step can cover", async () => {
    const p = await open([row("one", { state: "processing" })]);
    const heads = (Array.from(p.container.querySelectorAll("thead th")) as any[]).map((h) => h.textContent);
    expect(heads.slice(1, -1)).toEqual(["Reference code", "Title", "State", "Openings", "Handed over", "Next step"]);
    const cells = (Array.from(p.container.querySelectorAll("tbody td")) as any[]).map((c) => c.textContent);
    expect(cells[3]).toContain("Processing");
    expect(cells[4]).toBe("3");
    await p.unmount();
  });
});

describe("the review images of a volume", () => {
  it("cannot be prepared while the earlier ones are being deleted, and the row says so", async () => {
    const p = await open([row("one", { state: "review_failed", nextStep: "retry_review" })], async () => Response.json({ error: "review_not_applicable", reason: "previews_being_deleted" }, { status: 409 }));
    await p.click(p.button("Retry")[0]);
    expect(p.rowOf("one")).toContain("The earlier review images of this volume are still being deleted.");
    await p.unmount();
  });
});

/** Gives the window a size, which LinkeDOM does not. */
function windowOf(width: number, height: number) {
  Object.defineProperty(document.documentElement, "clientWidth", { value: width, configurable: true });
  Object.defineProperty(document.documentElement, "clientHeight", { value: height, configurable: true });
}

describe("the row's menu", () => {
  it("is placed on the window under its button, which the table's frame cannot cut off, and scrolling closes it", async () => {
    const p = await open([row("one")]);
    const button = p.container.querySelector("tbody button[aria-haspopup=menu]") as any;
    button.getBoundingClientRect = () => ({ top: 330, bottom: 366, left: 1130, right: 1166 });
    windowOf(1200, 800);
    const heard = vi.spyOn(document, "addEventListener");
    await p.click(button);
    const menu = p.container.querySelector("[role=menu]") as any;
    expect(menu.getAttribute("class").split(" ")).toContain("fixed");
    expect(menu.getAttribute("style")).toMatch(/top:\s*370px;\s*right:\s*34px/);
    // In a browser a scroll event of the table's frame does not bubble, so the document has to hear it
    // on the way down. LinkeDOM has no way down: the event bubbles here, and the listener's flag is checked.
    expect(heard.mock.calls.filter(([type]: any[]) => type === "scroll").map((c: any[]) => c[2])).toEqual([true]);
    const scroll = (el: any) => act(async () => { el.dispatchEvent(new (document.defaultView as any).Event("scroll", { bubbles: true })); });
    await scroll(menu);
    expect(p.container.querySelector("[role=menu]")).not.toBeNull();
    await scroll(p.container.querySelector("table")!.parentElement);
    expect(p.container.querySelector("[role=menu]")).toBeNull();
    heard.mockRestore();
    await p.unmount();
  });

  it("opens above its button near the window's lower edge, and is never taller than its room", () => {
    const view = { clientWidth: 1200, clientHeight: 800 };
    expect(menuPlace({ top: 330, bottom: 366, right: 1166 }, view)).toEqual({ top: 370, right: 34, maxHeight: 426 });
    expect(menuPlace({ top: 740, bottom: 776, right: 1166 }, view)).toEqual({ bottom: 64, right: 34, maxHeight: 732 });
    expect(menuPlace({ top: 60, bottom: 96, right: 1166 }, { ...view, clientHeight: 200 })).toEqual({ top: 100, right: 34, maxHeight: 96 });
    expect(menuPlace({ top: 330, bottom: 366, right: 241 }, { ...view, clientWidth: 280 })).toMatchObject({ right: 20 });
  });

  it("is closed when the focus moves out of it, and stays open when it moves within it", async () => {
    const p = await open([row("one"), row("two")]);
    windowOf(1200, 800);
    const [button, other] = [...p.container.querySelectorAll("tbody button[aria-haspopup=menu]")] as any[];
    await p.click(button);
    const focus = (el: any) => act(async () => { el.dispatchEvent(new (document.defaultView as any).Event("focusin", { bubbles: true })); });
    await focus(p.container.querySelector("[role=menuitemcheckbox]"));
    expect(p.container.querySelector("[role=menu]")).not.toBeNull();
    await focus(other);
    expect(p.container.querySelector("[role=menu]")).toBeNull();
    await p.unmount();
  });

  it("returns the focus to its button on Escape", async () => {
    const p = await open([row("one")]);
    windowOf(1200, 800);
    const button = p.container.querySelector("tbody button[aria-haspopup=menu]") as any;
    const focus = vi.fn();
    button.focus = focus;
    await p.click(button);
    expect(p.container.querySelector("[role=menu]")).not.toBeNull();
    const press = new (document.defaultView as any).Event("keydown", { bubbles: true });
    press.key = "Escape";
    await act(async () => { document.dispatchEvent(press); });
    expect(p.container.querySelector("[role=menu]")).toBeNull();
    expect(focus).toHaveBeenCalledOnce();
    await p.unmount();
  });
});

describe("the next step and the menu of a row", () => {
  it("do not cover the label of a pipeline error that takes the focus", async () => {
    const p = await open([row("one", { state: "failed", problem: { kind: "error", message: "test" } })]);
    expect(p.container.querySelector("summary")!.getAttribute("class")!.split(" ")).toContain("scroll-mr-[32rem]");
    await p.unmount();
  });

  it("stay in view in a table wider than its frame", async () => {
    const p = await open([row("one")]);
    for (const line of [...p.container.querySelectorAll("tr")] as any[]) {
      const [step, menu] = [...line.children].slice(-2).map((c: any) => c.getAttribute("class").split(" "));
      expect(step).toEqual(expect.arrayContaining(["sticky", "right-12"]));
      expect(menu).toEqual(expect.arrayContaining(["sticky", "right-0", "w-12"]));
    }
    // The held cells of the rows below would otherwise cover an open menu.
    const cell = p.container.querySelector("tbody tr")!.lastElementChild as any;
    expect(cell.getAttribute("class").split(" ")).toContain("has-[[role=menu]]:z-20");
    await p.unmount();
  });
});

describe("the restricted flag", () => {
  it("cannot be changed while a run holds the volume, and the menu says so", async () => {
    const p = await open([row("one", { state: "failed", held: true }), row("two", { state: "failed" })]);
    const menu = (code: string) => p.click(p.container.querySelector(`tbody button[aria-label*="${code}"][aria-haspopup=menu]`));
    const item = () => p.container.querySelector("[role=menuitemcheckbox]") as any;
    await menu("one");
    expect(item().hasAttribute("disabled")).toBe(true);
    expect(p.container.querySelector("[role=menu]")!.textContent).toContain("Other volumes sent with it are still being processed.");
    await menu("one");
    await menu("two");
    expect(item().hasAttribute("disabled")).toBe(false);
    expect(p.container.querySelector("[role=menu]")!.textContent).not.toContain("still being processed");
    await p.unmount();
  });
});

describe("the selected volumes", () => {
  it("are published one after another after a confirmation, each with its own result", async () => {
    const p = await open();
    await p.select("Select every volume in the list");
    expect(p.container.textContent).toContain("5 volumes selected");
    expect(p.container.textContent).toContain("3 of them cannot be published yet.");
    expect(p.rowOf("three")).toContain("Its pages have not been checked.");
    await p.click(p.button("Publish 2")[0]);
    expect(p.container.textContent).toContain("Publish these 2 volumes?");
    expect(sent).toEqual([]);
    let answerFirst!: (a: { status: number; body: unknown }) => void;
    let answerSecond!: (a: { status: number; body: unknown }) => void;
    answers = [new Promise((r) => (answerFirst = r)), new Promise((r) => (answerSecond = r))];
    await p.click(p.button("Publish 2").at(-1));
    expect(sent).toEqual([{ url: "/admin/media/volumes/v-one/publish", body: { run_id: "r-one" } }]);
    expect(p.rowOf("two")).toContain("Waiting its turn");
    await act(async () => answerFirst({ status: 409, body: { error: "settings_changed" } }));
    await settle(10);
    expect(p.rowOf("one")).toContain("its collection's settings have changed. Process it again.");
    expect(sent.slice(1)).toEqual([{ url: "/admin/media/volumes/v-two/publish", body: { run_id: "r-two" } }]);
    await act(async () => answerSecond({ status: 200, body: { publication_id: "p-2" } }));
    await settle(10);
    expect(p.rowOf("two")).toContain("Published.");
    await p.unmount();
  });

  it("are not published after the person leaves the page", async () => {
    const p = await open();
    await p.select("Select every volume in the list");
    await p.click(p.button("Publish 2")[0]);
    let answerFirst!: (a: { status: number; body: unknown }) => void;
    answers = [new Promise((r) => (answerFirst = r))];
    await p.click(p.button("Publish 2").at(-1));
    await p.unmount();
    answerFirst({ status: 200, body: { publication_id: "p-1" } });
    await settle(10);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ["the sign-in page", { status: 200, body: "<!doctype html><title>Sign in</title>" }, "It is not known whether it was published. Reload the page."],
    ["a publication that was not finished", { status: 503, body: { error: "publish_incomplete" } }, "It may already be public"],
    ["a manifest of another volume", { status: 409, body: { error: "canonical_not_owned" } }, "the file at its public address"],
    ["a manifest that changed meanwhile", { status: 409, body: { error: "canonical_conflict" } }, "the file at its public address"],
  ])("say what became of one answered with %s", async (_, answer, words) => {
    const p = await open([row("one")]);
    await p.select("Select one");
    await p.click(p.button("Publish 1")[0]);
    answers = [answer];
    await p.click(p.button("Publish 1").at(-1));
    expect(p.rowOf("one")).toContain(words);
    expect(p.rowOf("one")).not.toContain("Published.");
    await p.unmount();
  });

  it("are counted in words of their own when there is only one", async () => {
    const p = await open();
    await p.select("Select three");
    expect(p.container.textContent).toContain("1 volume selected");
    expect(p.container.textContent).toContain("It cannot be published yet.");
    expect(p.container.textContent).not.toContain("1 of them");
    await p.unmount();
  });

  it("say why the server would not take them", async () => {
    const p = await open([row("off", { publishFrom: "off" }), row("held", { state: "process_again", held: true }), row("flags", { state: "pages_to_check", checkWait: "flags" }), row("new", { state: "pages_to_check", checkWait: "check" })]);
    expect([p.button("Publish"), p.button("Process again")]).toEqual([[], []]);
    expect(p.rowOf("off")).toContain("Publishing is not turned on for this workspace.");
    expect(p.rowOf("held")).toContain("Other volumes sent with it are still being processed.");
    expect(p.rowOf("flags")).toContain("The list of flagged pages is still being read.");
    expect(p.rowOf("new")).toContain("Its check is not ready yet.");
    await p.select("Select every volume in the list");
    expect(p.container.textContent).toContain("4 of them cannot be published yet.");
    await p.unmount();
  });

  it("are processed with one request, and a refusal is said on its row", async () => {
    const p = await open();
    await p.select("Select four");
    await p.select("Select five");
    answers = [{ status: 200, body: { results: [{ volumeId: "v-four", ok: true, runId: "n" }, { volumeId: "v-five", ok: false, reason: "later" }] } }];
    await p.click(p.button("Process 2")[0]);
    expect(sent).toEqual([{ url: "/admin/capture/volumes/process", body: { volumeIds: ["v-four", "v-five"] } }]);
    expect(p.rowOf("five")).toContain("too many volumes were selected for one request. Process it again.");
    expect(p.rowOf("four")).toContain("Sent to be processed.");
    await p.unmount();
  });
});

// @version v0.12.0
