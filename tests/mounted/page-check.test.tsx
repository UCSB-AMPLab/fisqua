/**
 * Tests — the page check, on the page
 *
 * This suite mounts the page check in a LinkeDOM document under a router,
 * with a recorded `fetch`. It pins the two views and their counts; a
 * sentence for every flag code in both languages, and a general one for
 * a code Fisqua does not know; what each answer sends, with the reason
 * or the note it needs; "crop this page again" in place of keeping the
 * full image; an answer that was refused or not saved kept, named by
 * its page and holding Finish, and shown beside the saved answer when
 * another person has answered or finished meanwhile; leaving, which asks
 * first while an answer is not saved; the sheet's names and the place it gives
 * back; Finish, disabled until every flagged page is answered and
 * the confirmation is ticked; a refusal in words; a volume registered
 * from a file, which is offered no new capture and says why; a volume without
 * previews; a finished check, read-only; and an earlier check, with its
 * answers and without images.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, useLoaderData } from "react-router";
import type { PageCheckPage, PageCheckView } from "../../app/lib/capture/viewer";
import { FLAG_CODES } from "../../app/components/capture/viewer/page-check-rail";
import en from "../../app/locales/en/capture";
import es from "../../app/locales/es/capture";
import { mount, mountDom, settle, submit, typeInto } from "./dom";

const PATH = "/admin/capture/qc/v-1";
let Viewer: any;
let resources: any;
let sent: Array<{ url: string; body: any }> = [];
let answers: unknown[] = [];
/** The connection fails, or the server answers with an error page. */
const OFFLINE = Symbol("offline");
const BROKEN = Symbol("broken");
/** How many times the page has read the check. */
let loads = 0;
/** What the server has now; the page reads it when it opens and when it reads again. */
let stored: PageCheckView;
/** What the previews' address answers with; null when there are none. */
let access: unknown = null;

const page = (n: number, over: Partial<PageCheckPage> = {}): PageCheckPage => ({
  pageKey: `img_${n}`, position: n, role: "single", quarterTurns: 0, flags: [], answer: null, fullImage: false, mustLook: true, ...over,
});
const view = (over: Partial<PageCheckView> = {}, check: Partial<PageCheckView["check"]> = {}): PageCheckView => ({
  volume: { id: "v-1", referenceCode: "co-test-001", title: "Test volume" }, worker: true, deliveryId: "d-1", previews: false, imageBase: "https://images.example.test/t/co-test-001/", unchanged: 0,
  pages: [page(1, { flags: ["undersized_vs_volume"] }), page(2), page(3, { flags: ["cuts_vetoed"] })],
  outside: [],
  ...over,
  check: { id: "c-1", revision: 4, finished: false, outcome: null, superseded: false, earlier: false, flagsPending: false, mayAnswer: true, ...check },
});

beforeAll(async () => {
  mountDom(`http://localhost${PATH}`);
  (globalThis as any).window.HTMLElement.prototype.scrollIntoView = () => undefined;
  Viewer = (await import("../../app/components/capture/viewer/page-check-viewer")).PageCheckViewer;
  resources = (await import("../../app/locales")).default;
});
beforeEach(() => {
  sent = [];
  answers = [];
  access = null;
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    if (init?.method !== "POST") return access === null ? new Response("{}", { status: 404 }) : Response.json(access);
    sent.push({ url, body: JSON.parse(init.body) });
    const out = (await answers.shift()) ?? { ok: true, revision: 4 + sent.length };
    if (out === OFFLINE) throw new TypeError("Failed to fetch");
    if (out === BROKEN) return new Response("<h1>Error</h1>", { status: 500 });
    return new Response(JSON.stringify(out), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

async function open(data: PageCheckView, query = "", lng = "en") {
  stored = data;
  loads = 0;
  const i18n = i18next.createInstance();
  await i18n.init({ lng, resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([{ path: "/admin/capture/qc/:volumeId", loader: () => (loads += 1, stored), Component: () => <Viewer data={useLoaderData()} /> }, { path: "/admin/capture/volumes", Component: () => <p>The list of volumes</p> }]);
  const m = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={[`${PATH}?view=check${query}`]} /></I18nextProvider>);
  await settle(5);
  const buttons = () => Array.from(m.container.querySelectorAll("button")) as any[];
  const named = (name: string) => buttons().find((b) => b.getAttribute("aria-label") === name || b.textContent.startsWith(name));
  const press = async (el: any) => {
    if (!el) throw new Error("nothing to press");
    await act(async () => {
      if (el.getAttribute("type") === "checkbox") el.checked = !el.checked;
      el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true }));
    });
    await settle(10);
  };
  const choose = async (value: string) => {
    const select = m.container.querySelector("select") as any;
    await act(async () => {
      Object.defineProperty(select, "value", { value, configurable: true, writable: true });
      select.dispatchEvent(new (globalThis as any).window.Event("change", { bubbles: true }));
    });
  };
  const write = (value: string) => typeInto(m.container.querySelector("textarea")!, value);
  const save = async () => {
    await submit(m.container.querySelector("form")!);
    await settle(10);
  };
  const leave = async () => {
    const e = new (globalThis as any).window.Event("click", { bubbles: true, cancelable: true });
    Object.assign(e, { button: 0 });
    await act(async () => void m.container.querySelector("header a")!.dispatchEvent(e));
    await settle(10);
  };
  const pressed = () => (Array.from(m.container.querySelectorAll("aside button[aria-pressed=true]")) as any[]).map((b) => b.textContent as string);
  const alerts = () => (Array.from(m.container.querySelectorAll("[role=alert]")) as any[]).map((a) => a.textContent as string);
  return { ...m, choose, write, save, leave, pressed, alerts, text: () => m.container.textContent as string, named, press, off: (name: string) => named(name).hasAttribute("disabled") };
}

describe("a volume whose fold was not found", () => {
  it("is said to have it until the check is finished", async () => {
    const told = "The fold could not be found in this volume";
    expect((await open(view({}, { foldNotFound: true }))).text()).toContain(told);
    expect((await open(view())).text()).not.toContain(told);
    expect((await open(view({}, { foldNotFound: true, finished: true, outcome: "accepted", mayAnswer: false }))).text()).not.toContain(told);
  });
});

describe("an earlier check of the volume", () => {
  it("has its answers and the approval, and no images, and says so", async () => {
    const pages = [page(1, { answer: { answer: "full_image", reason: null, note: null } }), page(2, { flags: ["cuts_vetoed"], answer: { answer: "defect", reason: null, note: "Test note" } })];
    const data = view({ approve: "w-1", imageBase: null, deliveryId: "d-2", pages }, { finished: true, outcome: "process_again", mayAnswer: false, earlier: true });
    const v = await open(data);
    expect(v.text()).toContain("This is an earlier check of the volume, so its pages are shown without images.");
    expect(v.text()).toContain("Test note");
    expect(v.pressed()).toEqual(["Accept and record the defect"]);
    for (const none of ["Original capture", "Processed page", "There is no preview"]) expect(v.text()).not.toContain(none);
    expect(v.container.querySelectorAll("figure, img")).toHaveLength(0);
    await v.press(v.named("All pages"));
    expect(v.named("Open page 1, Keep the full image")).toBeDefined();
    expect(v.container.querySelectorAll("ul img, ul .h-40")).toHaveLength(0);
    await v.press(v.named("Approve"));
    expect(sent.map((s) => s.body)).toEqual([{ checkId: "c-1", approve: "w-1" }]);
    expect((await open(data, "", "es")).text()).toContain("Esta es una revisión anterior de las páginas del volumen, así que se muestran sin imágenes.");
  });
});

describe("a finished check that waits for review", () => {
  it("is approved by whoever may review it, and says why when it is not", async () => {
    const v = await open(view({ approve: "w-1" }, { finished: true, outcome: "accepted", mayAnswer: false }));
    expect(v.text()).toContain("In review");
    answers = [{ ok: false, reason: "changed" }, { ok: false, reason: "not_allowed" }, OFFLINE, { ok: true }];
    await v.press(v.named("Approve"));
    expect(sent).toEqual([{ url: "/admin/capture/volumes/v-1/page-check", body: { checkId: "c-1", approve: "w-1" } }]);
    expect(v.alerts()).toEqual(["Someone else moved this review. The page now shows its current state."]);
    expect(loads).toBe(2);
    await v.press(v.named("Approve"));
    expect(v.alerts()).toEqual(["Fisqua could not make this change."]);
    await v.press(v.named("Approve"));
    expect(v.alerts()).toEqual(["It could not be saved. Try again."]);
    stored = view({ approve: null }, { finished: true, outcome: "accepted", mayAnswer: false });
    await v.press(v.named("Approve"));
    expect(v.alerts()).toEqual([]);
    expect(v.named("Approve")).toBeUndefined();
    await v.unmount();
  });
});

describe("the two views", () => {
  it("count the flagged pages and every page, and start at the first flagged one", async () => {
    const v = await open(view());
    expect(v.named("Flagged").textContent).toBe("Flagged 2");
    expect(v.named("All pages").textContent).toBe("All pages 3");
    expect(v.text()).toContain("0 of 2 answered");
    expect(v.text()).toContain("Page 1");
    expect(v.text()).toContain("much narrower than the others");
    await v.press(v.named("Next"));
    expect(v.text()).toContain("Page 3");
    await v.press(v.named("All pages"));
    expect(v.container.querySelectorAll("li")).toHaveLength(3);
    expect(v.container.querySelector("img")!.getAttribute("src")).toBe("https://images.example.test/t/co-test-001/img_1/full/200,/0/default.jpg");
    await v.unmount();
  });

  it("show only the changed pages after a later run, and say how many did not change", async () => {
    const v = await open(view({ unchanged: 2, pages: [page(1), page(2, { mustLook: false }), page(3, { mustLook: false, flags: ["cuts_vetoed"], answer: { answer: "fine", reason: null, note: null } })] }));
    expect(v.container.querySelectorAll("li")).toHaveLength(1);
    expect(v.text()).toContain("2 pages have not changed since the last check");
    await v.unmount();
  });
});

describe("the flags", () => {
  it("each have a sentence in both languages, and an unknown code a general one", async () => {
    for (const lng of ["en", "es"] as const) {
      const words = (lng === "en" ? en : es).check.flag as Record<string, string>;
      expect(new Set(Object.values(words)).size).toBe(FLAG_CODES.length + 1);
      const v = await open(view({ pages: [page(1, { flags: [...FLAG_CODES, "a_new_code"] })] }), "", lng);
      for (const code of [...FLAG_CODES, "unknown"]) expect(v.text()).toContain(words[code]);
      expect(v.text()).not.toContain("a_new_code");
      await v.unmount();
    }
  });
});

describe("the answers", () => {
  it("are sent as they are chosen, each from the revision the last one left", async () => {
    const v = await open(view());
    await v.press(v.named("Page is fine"));
    expect(v.text()).toContain("1 of 2 answered");
    expect(v.text()).toContain("Page 1");
    await v.press(v.named("Next"));
    await v.press(v.named("Keep the full image"));
    expect(sent).toEqual([
      { url: "/admin/capture/volumes/v-1/page-answers", body: { checkId: "c-1", revision: 4, pageKey: "img_1", answer: "fine", reason: null, note: null } },
      { url: "/admin/capture/volumes/v-1/page-answers", body: { checkId: "c-1", revision: 5, pageKey: "img_3", answer: "full_image", reason: null, note: null } },
    ]);
    await v.press(v.named("Remove the answer"));
    expect(sent[2].body).toMatchObject({ pageKey: "img_3", answer: null, revision: 6 });
    await v.unmount();
  });

  it("ask for a reason for a new capture and a note for a defect", async () => {
    const v = await open(view());
    await v.press(v.named("Ask for a new capture"));
    expect(sent).toEqual([]);
    expect(v.container.querySelector("select")).not.toBeNull();
    expect(v.off("Save")).toBe(true);
    await v.choose("blur");
    await v.write("  Left edge ");
    await v.save();
    await v.press(v.named("Next"));
    await v.press(v.named("Accept and record the defect"));
    expect(v.container.querySelector("select")).toBeNull();
    expect(v.off("Save")).toBe(true);
    await v.write("Torn corner");
    await v.save();
    expect(sent.map((s) => s.body)).toEqual([
      { checkId: "c-1", revision: 4, pageKey: "img_1", answer: "recapture", reason: "blur", note: "Left edge" },
      { checkId: "c-1", revision: 5, pageKey: "img_3", answer: "defect", reason: null, note: "Torn corner" },
    ]);
    expect(v.text()).toContain("2 of 2 answered");
    await v.unmount();
  });

  it("offer to crop a page again where its full image was kept", async () => {
    const v = await open(view({ pages: [page(1, { flags: ["cuts_vetoed"], fullImage: true })] }));
    expect(v.named("Keep the full image")).toBeUndefined();
    await v.press(v.named("Crop this page again"));
    expect(sent[0].body.answer).toBe("crop_again");
    await v.unmount();
  });

  it("offer no new capture of a volume registered from a file, and say why", async () => {
    for (const [lng, strings] of [["en", en], ["es", es]] as const) {
      const v = await open(view({ fromFile: true }), "", lng);
      expect(v.named(strings.check.recapture)).toBeUndefined();
      expect(v.named(strings.check.defect)).toBeDefined();
      expect(v.text()).toContain(strings.volume.refused.registered_from_file);
      await v.unmount();
    }
    const v = await open(view());
    expect(v.text()).not.toContain(en.volume.refused.registered_from_file);
    await v.unmount();
  });

  it("keep a new capture asked for before in view, to be changed for another answer or removed", async () => {
    const asked = { answer: "recapture" as const, reason: "blur" as const, note: null };
    const v = await open(view({ fromFile: true, pages: [page(1, { flags: ["cuts_vetoed"], answer: asked })] }));
    expect(v.pressed()).toEqual([en.check.recapture]);
    expect(v.off(en.check.recapture)).toBe(true);
    expect(v.named(en.check.clear)).toBeDefined();
    await v.press(v.named(en.check.fine));
    expect(sent[0].body).toMatchObject({ pageKey: "img_1", answer: "fine" });
    expect(v.pressed()).toEqual([en.check.fine]);
    expect(v.named(en.check.recapture)).toBeUndefined();
    await v.unmount();
  });

  it("of a finished check of such a volume are shown without the sentence", async () => {
    const v = await open(view({ fromFile: true }, { finished: true, outcome: "accepted", mayAnswer: false }));
    expect(v.named(en.check.recapture)).toBeUndefined();
    expect(v.text()).not.toContain(en.volume.refused.registered_from_file);
    await v.unmount();
  });

  it("say why one was refused", async () => {
    answers = [{ ok: false, reason: "changed" }];
    const v = await open(view());
    // Another person has answered the page meanwhile.
    const theirs = { answer: "defect" as const, reason: null, note: "Stained" };
    stored = view({ pages: [page(1, { flags: ["undersized_vs_volume"], answer: theirs }), page(2), page(3, { flags: ["cuts_vetoed"] })] }, { revision: 9 });
    await v.press(v.named("Page is fine"));
    expect(v.alerts()).toEqual([en.check.refused.changed]);
    expect(v.text()).toContain("1 of 2 answered");
    expect(v.text()).toContain("Stained");
    await v.press(v.named("Page is fine"));
    expect(sent[1].body).toMatchObject({ pageKey: "img_1", revision: 9, answer: "fine" });
    expect(v.alerts()).toEqual([]);
    await v.unmount();
  });

  it("being written stay beside another person's, which is shown as the saved one", async () => {
    answers = [{ ok: false, reason: "changed" }];
    const v = await open(view());
    await v.press(v.named("Accept and record the defect"));
    await v.write("Torn corner");
    const theirs = { answer: "recapture" as const, reason: "blur" as const, note: "Left edge" };
    stored = view({ pages: [page(1, { flags: ["undersized_vs_volume"], answer: theirs }), page(2), page(3, { flags: ["cuts_vetoed"] })] }, { revision: 9 });
    await v.save();
    expect(v.alerts()).toEqual([en.check.refused.changed]);
    const saved = v.container.querySelector("[data-saved]")!.textContent as string;
    for (const words of [en.check.saved_answer, en.check.recapture, en.reason.blur, "Left edge"]) expect(saved).toContain(words);
    expect(v.pressed()).toEqual([en.check.defect]);
    expect((v.container.querySelector("textarea") as any).value).toBe("Torn corner");
    await v.save();
    expect(sent[1].body).toMatchObject({ pageKey: "img_1", revision: 9, answer: "defect", note: "Torn corner" });
    expect(v.container.querySelector("[data-saved]")).toBeNull();
    await v.unmount();
  });

  it("being written when another person finishes the check are shown as not saved, and theirs as given", async () => {
    answers = [{ ok: false, reason: "finished" }];
    const v = await open(view());
    await v.press(v.named("Accept and record the defect"));
    await v.write("Torn corner");
    const pages = [page(1, { flags: ["undersized_vs_volume"], answer: { answer: "fine", reason: null, note: null } }), page(2), page(3)];
    stored = view({ pages }, { revision: 9, finished: true, outcome: "accepted" });
    await v.save();
    expect(v.pressed()).toEqual([en.check.fine]);
    expect(v.container.querySelector("form")).toBeNull();
    expect(v.alerts()).toEqual([en.check.refused.finished]);
    const lost = v.container.querySelector("[data-draft]")!.textContent as string;
    for (const words of ["The answer for page 1 has not been saved.", en.check.defect, "Torn corner"]) expect(lost).toContain(words);
    await v.leave();
    expect(v.text()).toBe("The list of volumes");
    await v.unmount();
  });

  it("ask before the person leaves, while one is written or being saved", async () => {
    const closing = () => {
      const e = new (globalThis as any).window.Event("beforeunload", { cancelable: true });
      (globalThis as any).window.dispatchEvent(e);
      return e.defaultPrevented as boolean;
    };
    let reply!: (a: unknown) => void;
    answers = [new Promise((r) => (reply = r))];
    const v = await open(view());
    expect(closing()).toBe(false);
    await v.press(v.named("Accept and record the defect"));
    await v.write("Torn corner");
    expect(closing()).toBe(true);
    // Another page of the same check is not leaving.
    await v.press(v.named("Next"));
    expect(v.text()).toContain("Page 3");
    await v.press(v.named("Previous"));
    await v.leave();
    expect(v.text()).toContain("Unsaved changes");
    await v.press(v.named("Stay on page"));
    expect(v.text()).not.toContain("Unsaved changes");
    expect((v.container.querySelector("textarea") as any).value).toBe("Torn corner");
    await v.press(v.named("Discard the change"));
    await v.press(v.named("Page is fine"));
    await v.leave();
    expect([closing(), v.text().includes("Unsaved changes")]).toEqual([true, true]);
    await v.press(v.named("Stay on page"));
    await act(async () => reply({ ok: true, revision: 5 }));
    await settle(10);
    expect(closing()).toBe(false);
    await v.press(v.named("Ask for a new capture"));
    await v.leave();
    await v.press(v.named("Leave anyway"));
    expect(v.text()).toBe("The list of volumes");
    await v.unmount();
  });

  it("not sent for want of a connection stay, with a way to send them again, and nothing is read again", async () => {
    answers = [OFFLINE, BROKEN];
    const v = await open(view());
    await v.press(v.named("Accept and record the defect"));
    await v.write("Torn corner");
    for (const times of [1, 2]) {
      await v.save();
      expect([sent.length, loads]).toEqual([times, 1]);
      expect(v.alerts()).toEqual([en.check.refused.failed]);
      expect((v.container.querySelector("textarea") as any).value).toBe("Torn corner");
      expect(v.off("Save")).toBe(false);
    }
    await v.save();
    expect(sent[2].body).toMatchObject({ pageKey: "img_1", revision: 4, answer: "defect", note: "Torn corner" });
    expect(v.alerts()).toEqual([]);
    expect(v.text()).toContain("1 of 2 answered");
    await v.unmount();
  });

  it("chosen without a note can be chosen again after a failed connection", async () => {
    answers = [OFFLINE];
    const v = await open(view());
    await v.press(v.named("Page is fine"));
    expect([v.alerts(), loads]).toEqual([[en.check.refused.failed], 1]);
    await v.press(v.named("Page is fine"));
    expect([sent.length, v.alerts()]).toEqual([2, []]);
    expect(v.text()).toContain("1 of 2 answered");
    await v.unmount();
  });

  it("hold the page on screen until each has been saved", async () => {
    let reply!: (a: unknown) => void;
    answers = [new Promise((r) => (reply = r))];
    const v = await open(view(), "&show=all&page=2");
    await v.press(v.named("Ask for a new capture"));
    await v.choose("blur");
    await v.save();
    for (const name of ["Next", "Previous", "Back to all the pages", "Flagged", "All pages"]) expect([name, v.off(name)]).toEqual([name, true]);
    expect(v.container.querySelector("textarea")!.hasAttribute("disabled")).toBe(true);
    expect(v.container.querySelector("select")!.hasAttribute("disabled")).toBe(true);
    await act(async () => reply({ ok: true, revision: 5 }));
    await settle(10);
    expect(v.off("Next")).toBe(false);
    await v.unmount();
  });

  it("that were refused or not saved stay, are named by their page, and hold the finish", async () => {
    const fine = { answer: "fine" as const, reason: null, note: null };
    answers = [{ ok: false, reason: "failed" }];
    const v = await open(view({ pages: [page(1, { flags: ["cuts_vetoed"], answer: fine }), page(2)] }), "&show=all&page=2");
    await v.press(v.named("Ask for a new capture"));
    await v.choose("blur");
    await v.write("Whole page");
    await v.save();
    expect(v.alerts()).toEqual([en.check.refused.failed]);
    await v.press(v.named("Back to all the pages"));
    await v.press(v.container.querySelector("input[type=checkbox]"));
    expect(v.off("Finish the check")).toBe(true);
    expect(v.text()).toContain("The answer for page 2 has not been saved.");
    // Another answer, saved, does not take it away.
    await v.press(v.named("Open page 1, Flagged, Page is fine"));
    await v.press(v.named("Keep the full image"));
    expect(v.text()).toContain("The answer for page 2 has not been saved.");
    await v.press(v.named("Open page 2"));
    expect(v.off("Save")).toBe(false);
    await v.save();
    expect(sent.at(-1)!.body).toMatchObject({ pageKey: "img_2", answer: "recapture", reason: "blur", note: "Whole page" });
    expect(v.text()).not.toContain("has not been saved");
    expect(v.off("Finish the check")).toBe(false);
    await v.unmount();
  });

  it("can be left as they were saved, by discarding a change", async () => {
    const fine = { answer: "fine" as const, reason: null, note: null };
    const v = await open(view({ pages: [page(1, { flags: ["cuts_vetoed"], answer: fine }), page(2)] }), "&show=all");
    await v.press(v.container.querySelector("input[type=checkbox]"));
    await v.press(v.named("Open page 1, Flagged, Page is fine"));
    await v.press(v.named("Accept and record the defect"));
    await v.write("Torn");
    expect(v.off("Finish the check")).toBe(true);
    await v.press(v.named("Discard the change"));
    expect(v.container.querySelector("form")).toBeNull();
    expect(v.off("Finish the check")).toBe(false);
    expect(sent).toEqual([]);
    await v.unmount();
  });
});

describe("the sheet", () => {
  it("names each page with its mark and its answer, and gives the place back", async () => {
    const proto = (globalThis as any).window.HTMLElement.prototype;
    const was = { focus: proto.focus, scrollIntoView: proto.scrollIntoView };
    const [focused, scrolled] = [[] as string[], [] as string[]];
    proto.focus = function () { focused.push(this.getAttribute("aria-label")); };
    proto.scrollIntoView = function () { scrolled.push(this.getAttribute("aria-label")); };
    const v = await open(view({ pages: [page(1), page(2), page(3, { flags: ["cuts_vetoed"], answer: { answer: "fine", reason: null, note: null } })] }), "&show=all");
    expect(focused).toEqual([]);
    await v.press(v.named("Open page 3, Flagged, Page is fine"));
    await v.press(v.named("Back to all the pages"));
    expect([focused, scrolled]).toEqual([["Open page 3, Flagged, Page is fine"], ["Open page 3, Flagged, Page is fine"]]);
    Object.assign(proto, was);
    await v.unmount();
  });
});

describe("finishing", () => {
  const done = { answer: "fine" as const, reason: null, note: null };
  it("waits until a flag on a page that is not in the volume is closed", async () => {
    const outside = [{ pageKey: "img_gone", flags: ["cuts_vetoed"], closed: false }, { pageKey: "img_shut", flags: ["cuts_vetoed"], closed: true }];
    const v = await open(view({ pages: [page(1)], outside }), "&show=all");
    await v.press(v.container.querySelector("input[type=checkbox]"));
    expect([v.off("Finish the check"), v.text().includes("img_gone was flagged"), v.text().includes("img_shut")]).toEqual([true, true, false]);
    answers = [{ ok: false, reason: "not_yours" }];
    await v.press(v.named("Close the flag"));
    expect([v.alerts(), v.off("Finish the check")]).toEqual([[en.check.refused.not_yours], true]);
    await v.press(v.named("Close the flag"));
    expect(sent.at(-1)).toEqual({ url: "/admin/capture/volumes/v-1/page-answers", body: { checkId: "c-1", revision: 4, pageKey: "img_gone", answer: "fine", reason: null, note: null } });
    expect([v.off("Finish the check"), v.text().includes("img_gone")]).toEqual([false, false]);
    await v.unmount();
  });

  it("waits for every flagged page and for the tick", async () => {
    const waiting = await open(view(), "&show=all");
    await waiting.press(waiting.container.querySelector("input[type=checkbox]"));
    expect(waiting.off("Finish the check")).toBe(true);
    await waiting.unmount();

    const v = await open(view({ pages: [page(1, { flags: ["cuts_vetoed"], answer: done }), page(2)] }), "&show=all");
    expect(v.off("Finish the check")).toBe(true);
    const needs = () => [...v.container.querySelectorAll("p")].find((e: any) => e.textContent === en.check.finish_needs) as any;
    expect(needs().getAttribute("class")).not.toContain("invisible");
    await v.press(v.container.querySelector("input[type=checkbox]"));
    expect(v.off("Finish the check")).toBe(false);
    // The line keeps its place, so the button does not move as the box is ticked.
    expect(needs().getAttribute("class")).toContain("invisible");
    answers = [{ ok: false, reason: "run_open" }];
    await v.press(v.named("Finish the check"));
    expect(sent).toEqual([{ url: "/admin/capture/volumes/v-1/page-check", body: { checkId: "c-1", revision: 4, confirmed: true } }]);
    expect(v.container.querySelector("[role=alert]")!.textContent).toBe(en.check.refused.run_open);
    await v.unmount();
  });

  it("says why a new capture cannot be asked for yet, or at all", async () => {
    const asked = { answer: "recapture" as const, reason: "blur" as const, note: null };
    const told = (strings: typeof en | typeof es) => [["under_review", (strings.check.refused as Record<string, string>).under_review], ["registered_from_file", strings.volume.refused.registered_from_file]];
    for (const [lng, strings] of [["en", en], ["es", es]] as const) {
      for (const [reason, sentence] of told(strings)) {
        answers = [{ ok: false, reason }];
        const v = await open(view({ pages: [page(1, { flags: ["cuts_vetoed"], answer: asked })] }), "&show=all", lng);
        await v.press(v.container.querySelector("input[type=checkbox]"));
        await v.press(v.named(strings.check.finish));
        expect(sentence).toBeTruthy();
        expect(v.alerts()).toEqual([sentence]);
        await v.unmount();
      }
    }
  });

  it("can be asked for again after a failed connection, without reading the check again", async () => {
    answers = [OFFLINE];
    const v = await open(view({ pages: [page(1, { flags: ["cuts_vetoed"], answer: done }), page(2)] }), "&show=all");
    await v.press(v.container.querySelector("input[type=checkbox]"));
    await v.press(v.named("Finish the check"));
    expect([v.alerts(), loads, v.off("Finish the check")]).toEqual([[en.check.refused.failed], 1, false]);
    await v.press(v.named("Finish the check"));
    expect([sent.length, loads]).toEqual([2, 2]);
    await v.unmount();
  });

  it("takes the sheet's instruction away once the check is finished", async () => {
    const before = await open(view(), "&show=all");
    expect(before.text()).toContain(en.check.sheet_help);
    await before.unmount();
    const after = await open(view({}, { finished: true, outcome: "accepted" }), "&show=all");
    expect(after.container.querySelectorAll("li")).toHaveLength(3);
    expect(after.text()).not.toContain(en.check.sheet_help);
    await after.unmount();
  });

  it("leaves a check that is read-only, as does one that is another person's", async () => {
    const v = await open(view({}, { finished: true, outcome: "process_again" }));
    const toVolume = (c: any) => (Array.from(c.querySelectorAll("a")) as any[]).filter((a) => a.getAttribute("href") === "/admin/capture/volumes/v-1").length;
    expect(toVolume(v.container)).toBe(1);
    expect(v.text()).toContain("the volume has to be processed again");
    expect(v.named("Finish the check")).toBeUndefined();
    expect(v.off("Page is fine")).toBe(true);
    await v.unmount();
    // The answers as they were given, whatever the pages' settings are now.
    for (const [given, fullImage, words] of [["full_image", true, "Keep the full image"], ["crop_again", false, "Crop this page again"]] as const) {
      const ended = await open(view({ pages: [page(1, { flags: ["cuts_vetoed"], fullImage, answer: { answer: given, reason: null, note: null } })] }, { finished: true, outcome: "process_again" }));
      expect((Array.from(ended.container.querySelectorAll("button[aria-pressed=true]")) as any[]).map((b) => b.textContent).join()).toContain(words);
      await ended.unmount();
    }
    const other = await open(view({}, { mayAnswer: false }));
    expect(other.text()).toContain(en.check.refused.not_yours);
    expect(other.off("Page is fine")).toBe(true);
    await other.unmount();
  });
});

describe("the original", () => {
  it("is left out, with a line saying so, when there is no preview", async () => {
    const v = await open(view());
    expect(v.text()).toContain("There is no preview of the original capture");
    expect(v.text()).not.toContain("Original capture");
    expect(v.container.querySelectorAll("figure")).toHaveLength(1);
    await v.unmount();
    access = { downloadUrl: "https://previews.example.test", bucket: "b", expires: new Date(Date.now() + 3_600_000).toISOString(), deliveries: [{ deliveryId: "d-1", prefix: "t/d-1/", authorizationToken: "test-token" }] };
    const both = await open(view({ previews: true }));
    expect(Array.from(both.container.querySelectorAll("figcaption")).map((f: any) => f.textContent)).toEqual(["Original capture", "Processed page"]);
    expect(both.text()).not.toContain("There is no preview");
    await both.unmount();
  });
});

// @version v0.12.0
