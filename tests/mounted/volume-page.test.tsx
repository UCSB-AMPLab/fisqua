/**
 * Tests — the page of a volume, and of one of its pages
 *
 * This suite mounts the two screens in a LinkeDOM document under a
 * router, with a recorded `fetch`. It pins:
 *
 *   - the header, which says of the images and of the description whether
 *     each is published, and the strip;
 *   - the pages, their filters and "Go to page";
 *   - the changes marked: named, discarded, sent, refused, and sent when
 *     the run could not start; and what a person without the standing
 *     sees;
 *   - a volume in every other state, with the link to its next step, in
 *     both languages, and one whose check is not ready;
 *   - a volume processed again with newer settings;
 *   - one page: what each choice sends, the reason a new capture needs, a
 *     mark taken away, a written note that another choice would throw
 *     away, a volume of which nothing can be asked, one registered from a
 *     file, and a volume without previews;
 *   - a sentence for every entry of the history, in both languages;
 *   - that every refusal has its sentence in both languages.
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
import type { HistoryEntry, VolumePageView, VolumeSheetPage, VolumeView } from "../../app/lib/capture/volume-page";
import { appliedSettings, whereNext } from "../../app/lib/capture/volume-page";
import { BILEVEL_DEFAULT_PRESET, TONAL_DEFAULT_PRESET } from "../../app/lib/pipeline/recipe";
import { SCREEN_STATES } from "../../app/lib/capture/screens";
import en from "../../app/locales/en/capture";
import es from "../../app/locales/es/capture";
import { mount, mountDom, settle, submit, typeInto } from "./dom";

const PATH = "/admin/capture/volumes/v-1";
const DAY = Date.UTC(2026, 11, 6, 17);
let Screen: any;
let PageScreen: any;
let entryText: any;
let resources: any;
let sent: Array<{ url: string; body: any }> = [];
let answers: unknown[] = [];
let loads = 0;

const page = (n: number, over: Partial<VolumeSheetPage> = {}): VolumeSheetPage => ({ pageKey: `img_${n}`, position: n, quarterTurns: 0, flags: [], fullImage: false, ...over });
const view = (over: Partial<VolumeView> = {}, changes: Partial<VolumeView["changes"]> = {}): VolumeView => ({
  id: "v-1", referenceCode: "co-test-001", title: "Test volume", state: "published",
  description: { id: "d-1", published: false, mayOpen: true, publicPage: null },
  imagesPublishedAt: DAY,
  facts: {
    captured: { at: DAY, photographs: 3 }, captureQc: { at: DAY, done: true, approved: 2, rejected: 0, excluded: 0, openings: 2 },
    processed: { at: DAY, pages: 3 }, checked: { at: DAY, answered: 1 },
  },
  checkWait: null,
  imageBase: "https://images.example.test/t/co-test-001/", deliveryId: "del-1", previews: false,
  pages: [page(1), page(2, { flags: ["cuts_vetoed"] }), page(3, { fullImage: true })],
  ...over,
  changes: { may: true, runId: "r-1", fromFile: false, listId: null, revision: 0, marks: [], refusal: null, outdated: false, ...changes },
});
const MARKS = [
  { pageKey: "img_3", change: "crop_again" as const, reason: null, note: null },
  { pageKey: "img_1", change: "recapture" as const, reason: "blur" as const, note: "Soft" },
];
const LIST = { listId: "l-1", revision: 2, marks: MARKS };
const onePage = (n = 1, v: VolumeView = view()): VolumePageView => {
  const { pages, facts: _facts, ...volume } = v;
  return { volume, page: pages[n - 1], previous: pages[n - 2]?.pageKey ?? null, next: pages[n]?.pageKey ?? null, history: [] };
};

beforeAll(async () => {
  mountDom(`http://localhost${PATH}`);
  Screen = (await import("../../app/components/capture/volume/volume-screen")).VolumeScreen;
  PageScreen = (await import("../../app/components/capture/volume/volume-page-screen")).VolumePageScreen;
  entryText = (await import("../../app/components/capture/volume/volume-history")).entryText;
  resources = (await import("../../app/locales")).default;
});
beforeEach(() => {
  sent = [];
  answers = [];
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    if (init?.method !== "POST") return new Response("{}", { status: 404 });
    sent.push({ url, body: JSON.parse(init.body) });
    const out = answers.shift() ?? { ok: true };
    if (out === "offline") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(out), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const translator = async (lng: string) => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng, resources, interpolation: { escapeValue: false } });
  return i18n;
};

async function open(data: VolumeView | VolumePageView, { query = "", lng = "en", history = null as HistoryEntry[] | null } = {}) {
  loads = 0;
  const i18n = await translator(lng);
  const single = "page" in data;
  const Stub = createRoutesStub([
    { path: "/admin/capture/volumes/:volumeId", loader: () => (loads += 1, data), Component: () => (single ? <p>The volume</p> : <Screen volume={useLoaderData()} history={history} />) },
    { path: "/admin/capture/volumes/:volumeId/pages/:pageKey", loader: () => (loads += 1, data), Component: () => (single ? <PageScreen data={useLoaderData()} /> : <p>A page</p>) },
  ]);
  const start = single ? `${PATH}/pages/${data.page.pageKey}` : `${PATH}${query}`;
  const m = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={[start]} /></I18nextProvider>);
  await settle(5);
  const doc = (globalThis as any).document;
  const all = (selector: string) => Array.from(doc.querySelectorAll(selector)) as any[];
  const named = (name: string) => all("button, a").filter((b) => b.getAttribute("aria-label") === name || b.textContent.startsWith(name));
  const press = async (name: string, last = false) => {
    const el = last ? named(name).at(-1) : named(name)[0];
    if (!el) throw new Error(`nothing named ${name}`);
    await act(async () => void el.dispatchEvent(Object.assign(new (globalThis as any).window.Event("click", { bubbles: true, cancelable: true }), { button: 0 })));
    await settle(10);
  };
  return { ...m, all, named, press, text: () => m.container.textContent as string, alerts: () => all("[role=alert]").map((a) => a.textContent as string) };
}

describe("the volume", () => {
  it("says of the images and of the description whether each is published", async () => {
    const v = await open(view());
    expect(v.text()).toContain("Images published on December 6, 2026");
    expect(v.text()).toContain("The description is not published");
    expect(v.named("Open the description")[0].getAttribute("href")).toBe("/admin/descriptions/d-1");
    expect(v.text()).not.toContain("See it on");
    for (const part of ["3 photographs", "all approved", "3 pages", "1 page answered"]) expect(v.text()).toContain(part);
    await v.unmount();
    const w = await open(view({ description: { id: "d-1", published: true, mayOpen: false, publicPage: { url: "https://site.example.test/co-test-001/", site: "site.example.test" } } }));
    expect(w.named("Open the description")).toHaveLength(0);
    expect(w.named("See it on site.example.test")[0].getAttribute("href")).toBe("https://site.example.test/co-test-001/");
    await w.unmount();
  });

  it("lists its pages, filters them, and goes to one by its number", async () => {
    const v = await open(view({}, LIST));
    expect(v.all("ul a").map((a) => a.getAttribute("aria-label"))).toEqual(["Open page 1, New capture", "Open page 2, Flagged", "Open page 3, Crop again"]);
    expect(v.all("ul a")[0].getAttribute("href")).toBe(`${PATH}/pages/img_1`);
    await v.press("Flagged");
    expect(v.all("ul a")).toHaveLength(1);
    await v.press("With changes");
    expect(v.all("ul a")).toHaveLength(2);
    const input = v.all("form input")[0];
    await typeInto(input, "9");
    await submit(v.all("form")[0]);
    expect(v.alerts()).toEqual(["This volume has no page 9."]);
    await typeInto(input, "2");
    await submit(v.all("form")[0]);
    await settle(10);
    expect(v.text()).toBe("A page");
    await v.unmount();
  });

  it("names the changes in the order of the pages, and sends them once confirmed", async () => {
    const v = await open(view({}, LIST));
    expect(v.text()).toContain("2 changes not sent yet");
    expect(v.text()).toContain("Page 1: new capture. Page 3: crop again.");
    await v.press("Send the changes");
    const dialog = v.all("[role=dialog]")[0].textContent;
    expect(dialog).toContain("Send the 2 changes?");
    expect(dialog).toContain("The other changes are kept, and take effect when the volume is processed after the retake.");
    expect(sent).toEqual([]);
    await v.press("Send the changes", true);
    expect(sent).toEqual([{ url: `${PATH}/changes`, body: { action: "send", runId: "r-1", listId: "l-1", revision: 2 } }]);
    expect(loads).toBe(2);
    await v.unmount();
  });

  it("says why a send was refused, why its run did not start, and that no answer came", async () => {
    const v = await open(view({}, { ...LIST, marks: [MARKS[0]] }));
    const send = async () => {
      await v.press("Send the changes");
      await v.press("Send the changes", true);
    };
    answers = [{ ok: false, reason: "pages_differ" }, { ok: true, outcome: "process_again", notStarted: "restricted" }, "offline"];
    await send();
    expect(v.alerts()).toEqual([en.volume.refused.pages_differ]);
    expect(loads).toBe(2);
    await send();
    expect(v.alerts()).toEqual([`${en.volume.not_started} ${en.volumes.process_refused.restricted}`]);
    await send();
    expect(v.alerts()).toEqual([en.volume.refused.failed]);
    expect(loads).toBe(3);
    await v.unmount();
  });

  it("discards the changes once confirmed", async () => {
    const v = await open(view({}, LIST));
    await v.press("Discard");
    await v.press("Discard", true);
    expect(sent.map((s) => s.body)).toEqual([{ action: "discard", runId: "r-1", listId: "l-1", revision: 2 }]);
    await v.unmount();
  });

  it("shows the changes without controls to a person who may not send them", async () => {
    const v = await open(view({}, { ...LIST, may: false }));
    expect(v.text()).toContain("2 changes not sent yet");
    expect(v.named("Discard")).toHaveLength(0);
    expect(v.named("Send the changes")).toHaveLength(0);
    await v.unmount();
  });

  it("keeps the changes of a volume reopened some other way, which can only be discarded", async () => {
    const v = await open(view({ state: "retakes_requested" }, { ...LIST, refusal: "not_published" }));
    expect(v.text()).toContain(en.volume.kept);
    expect(v.named("Send the changes")).toHaveLength(0);
    expect(v.named("Discard")).toHaveLength(1);
    await v.unmount();
  });

  it("offers to process the volume again only when its settings are older", async () => {
    const v = await open(view({}, { outdated: true }));
    await v.press("Process the volume again");
    await v.press("Process the volume again", true);
    expect(sent.map((s) => s.body)).toEqual([{ action: "send", runId: "r-1", listId: null, revision: 0 }]);
    await v.unmount();
    const w = await open(view());
    expect(w.named("Process the volume again")).toHaveLength(0);
    await w.unmount();
  });

  it("says that nothing can be asked of a volume without a delivery", async () => {
    const v = await open(view({}, { refusal: "no_delivery" }));
    expect(v.text()).toContain(en.volume.refused.no_delivery);
    await v.unmount();
  });

  it("says what is happening in every other state, with the link to its next step", async () => {
    for (const lng of ["en", "es"]) {
      const { t } = await translator(lng);
      for (const state of SCREEN_STATES.filter((s) => s !== "published")) {
        const next = whereNext("v-1", state, null) as { text: string; to: string; link: string };
        expect(t(`capture:${next.text}`), `${lng} ${state}`).not.toContain("volume.now");
        expect(t(`capture:${next.link}`), `${lng} ${state}`).not.toContain("volume.go");
      }
    }
    expect(whereNext("v-1", "pages_to_check", null)).toMatchObject({ to: "/admin/capture/qc/v-1?view=check" });
    expect(whereNext("v-1", "retakes_requested", null)).toMatchObject({ to: "/admin/capture/retakes" });
    const v = await open(view({ state: "pages_to_check" }, { refusal: "not_published" }));
    expect(v.text()).toContain("Its pages have to be checked.");
    expect(v.text()).toContain("Readers see the images published on December 6, 2026 until new ones are published.");
    await v.unmount();
  });
});

describe("a volume whose check is not ready", () => {
  it("says so, without a link to it", async () => {
    for (const [checkWait, said] of [["check", en.volumes.why.check_waiting], ["flags", en.check.refused.flags_pending]] as const) {
      const v = await open(view({ state: "pages_to_check", checkWait }, { refusal: "not_published" }));
      expect(v.text()).toContain(said);
      expect(v.named(en.volume.go.page_check)).toHaveLength(0);
      expect(v.all("a").some((a) => a.getAttribute("href").includes("view=check"))).toBe(false);
      await v.unmount();
    }
    const w = await open(view({ state: "pages_to_check" }, { refusal: "not_published" }));
    expect(w.named(en.volume.go.page_check)).toHaveLength(1);
    await w.unmount();
  });
});

describe("one page", () => {
  it("offers a new capture and the full image, or a new crop of a page kept whole", async () => {
    const v = await open(onePage(1));
    expect(v.all("aside button").map((b) => b.textContent)).toEqual([
      `${en.check.recapture}${en.volume.recapture_hint}`, `${en.check.keep_full}${en.volume.keep_full_hint}`,
    ]);
    await v.press(en.check.keep_full);
    expect(sent.map((s) => s.body)).toEqual([{ action: "mark", runId: "r-1", listId: null, revision: 0, pageKey: "img_1", change: "full_image" }]);
    await v.unmount();
    const w = await open(onePage(3));
    expect(w.named(en.check.crop_again)).toHaveLength(1);
    expect(w.named(en.check.keep_full)).toHaveLength(0);
    await w.unmount();
  });

  it("asks for the reason of a new capture before it is marked", async () => {
    const v = await open(onePage(1));
    await v.press(en.check.recapture);
    expect(sent).toEqual([]);
    const save = () => v.named("Save")[0].hasAttribute("disabled");
    expect(save()).toBe(true);
    const select = v.all("select")[0];
    const choose = (value: string) =>
      act(async () => {
        Object.defineProperty(select, "value", { value, configurable: true, writable: true });
        select.dispatchEvent(new (globalThis as any).window.Event("change", { bubbles: true }));
      });
    await choose("other");
    expect(save()).toBe(true);
    await typeInto(v.all("textarea")[0], " A test note ");
    expect(save()).toBe(false);
    answers = [{ ok: false, reason: "changed" }];
    await submit(v.all("form")[0]);
    await settle(10);
    expect(sent[0].body).toMatchObject({ action: "mark", change: "recapture", reason: "other", note: "A test note" });
    // What was written is still there after a refusal.
    expect(v.alerts()).toEqual([en.volume.refused.changed]);
    expect(v.all("textarea")).toHaveLength(1);
    await submit(v.all("form")[0]);
    await settle(10);
    expect(v.all("textarea")).toHaveLength(0);
    await v.unmount();
  });

  it("asks before leaving a note that is not saved", async () => {
    const v = await open(onePage(1));
    await v.press(en.check.recapture);
    await typeInto(v.all("textarea")[0], "A test note");
    await v.press("Test volume");
    expect(v.text()).not.toContain("The volume");
    expect(v.all("textarea")).toHaveLength(1);
    await v.unmount();
  });

  it("asks before a note that is not saved is thrown away by another choice", async () => {
    const leave = [en.check.keep_full, "Cancel", "Remove the change"];
    for (const name of leave) {
      sent = [];
      const v = await open(onePage(1, view({}, LIST)));
      const dialog = () => v.all("[role=dialog]");
      await v.press(en.check.recapture);
      // Nothing has been written yet: the form closes at once.
      await v.press("Cancel");
      expect(dialog()).toHaveLength(0);
      expect(v.all("textarea")).toHaveLength(0);
      await v.press(en.check.recapture);
      await typeInto(v.all("textarea")[0], "A long test note");
      await v.press(name);
      expect(dialog(), name).toHaveLength(1);
      expect(dialog()[0].textContent).toContain(en.volume.draft.body);
      await v.press(en.volume.draft.keep);
      expect(dialog()).toHaveLength(0);
      expect(v.all("textarea")).toHaveLength(1);
      expect(sent).toEqual([]);
      await v.press(name);
      await v.press(en.volume.draft.discard);
      expect(dialog()).toHaveLength(0);
      expect(v.all("textarea"), name).toHaveLength(0);
      expect(sent.map((s) => s.body.change)).toEqual(name === "Cancel" ? [] : [name === en.check.keep_full ? "full_image" : null]);
      await v.unmount();
    }
  });

  it("offers no new capture of a volume registered from a file, and says why", async () => {
    const v = await open(onePage(1, view({}, { fromFile: true })));
    expect(v.named(en.check.recapture)).toHaveLength(0);
    expect(v.named(en.check.keep_full)).toHaveLength(1);
    expect(v.text()).toContain(en.volume.refused.registered_from_file);
    await v.unmount();
  });

  it("shows the change marked, and takes it away", async () => {
    const v = await open(onePage(1, view({}, LIST)));
    expect(v.all("[data-mark]")[0].textContent).toContain("New captureMotion blurSoft");
    await v.press("Remove the change");
    expect(sent.map((s) => s.body)).toEqual([{ action: "mark", runId: "r-1", listId: "l-1", revision: 2, pageKey: "img_1", change: null }]);
    await v.unmount();
    const w = await open(onePage(1, view({}, { ...LIST, may: false })));
    expect(w.all("[data-mark]")).toHaveLength(1);
    expect(w.all("aside button")).toHaveLength(0);
    await w.unmount();
  });

  it("says why nothing can be asked, and shows the processed page alone without previews", async () => {
    const v = await open(onePage(2, view({}, { refusal: "no_delivery" })));
    expect(v.text()).toContain(en.volume.refused.no_delivery);
    expect(v.text()).toContain(en.check.flag.cuts_vetoed);
    expect(v.all("aside button")).toHaveLength(0);
    expect(v.text()).toContain(en.check.no_preview);
    expect(v.all("figcaption").map((f) => f.textContent)).toEqual(["Processed pagePublished on December 6, 2026"]);
    expect(v.named("Previous")[0].getAttribute("href")).toBe(`${PATH}/pages/img_1`);
    await v.unmount();
  });

  it("shows the original first when the volume has previews", async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/review-access")
        ? Response.json({ downloadUrl: "https://f.example.test", bucket: "b", expires: until, deliveries: [{ deliveryId: "del-1", prefix: "p/", authorizationToken: "t" }] })
        : new Response("{}", { status: 404 }),
    );
    const v = await open(onePage(1, view({ previews: true })));
    await settle(10);
    expect(v.all("figcaption").map((f) => f.textContent)).toEqual(["Original photographAs it came from the scanner", "Processed pagePublished on December 6, 2026"]);
    await v.unmount();
  });
});

describe("the history", () => {
  const at = { at: DAY, person: "Test Person" };
  const entries: HistoryEntry[] = [
    { ...at, kind: "delivered", again: false, openings: 1, route: "link" },
    { ...at, kind: "delivered", again: true, openings: 2, route: "file" },
    { ...at, kind: "capture_qc", approved: 1, rejected: 1, excluded: 0, openings: 2, people: ["Test Person"] },
    ...(["running", "done", "failed"] as const).map((status): HistoryEntry => ({ ...at, kind: "processed", status, pages: 3, settings: ["crop_black", "crop", "brighten", "contrast", "levels", "bilevel"], whole: 1 })),
    ...(["accepted", "process_again", "recapture"] as const).flatMap((outcome): HistoryEntry[] => [
      { ...at, kind: "checked", outcome, answered: 1 },
      ...(outcome === "accepted" ? [{ ...at, person: null, kind: "checked" as const, outcome, answered: 0 }] : [{ ...at, kind: "changes_sent" as const, outcome, pages: 2 }, { ...at, kind: "changes_sent" as const, outcome, pages: 0 }]),
    ]),
    ...(["fine", "full_image", "crop_again", "defect"] as const).map((answer): HistoryEntry => ({ ...at, kind: "answered", answer, asked: false, reason: null, note: "A note" })),
    ...(["full_image", "crop_again"] as const).map((answer): HistoryEntry => ({ ...at, kind: "answered", answer, asked: true, reason: null, note: null })),
    { ...at, kind: "capture_asked", position: 2, reason: "blur", problem: null, note: null },
    { ...at, kind: "capture_asked", position: null, reason: null, problem: "missing", note: null },
    { ...at, kind: "capture_withdrawn", position: 2 },
    { ...at, kind: "capture_withdrawn", position: null },
    { ...at, kind: "published" },
  ];

  it("has a sentence for every entry, in both languages", async () => {
    for (const lng of ["en", "es"]) {
      const { t } = await translator(lng);
      const fixed = ((key: string, o: object) => t(`capture:${key}`, o as any)) as any;
      for (const e of entries) {
        for (const ofPage of [false, true]) {
          const { title, details } = entryText(fixed, e, ofPage);
          expect([title, ...details].join(" "), `${lng} ${JSON.stringify(e)}`).not.toMatch(/[a-z_]\.[a-z_]|\{\{|undefined/);
        }
      }
    }
  });

  it("is read on its tab, with the person", async () => {
    const v = await open(view(), { query: "?tab=history", history: [entries[2], entries[4]] });
    expect(v.text()).toContain("Capture QC: 2 of 2 openings decided");
    expect(v.text()).toContain("Test Person");
    expect(v.text()).toContain("Brightened evenly.");
    await v.unmount();
  });

  it("reads the settings of the presets", () => {
    const of = (p: typeof TONAL_DEFAULT_PRESET) => appliedSettings({ preprocess: { run: true, params: p.preprocess }, render: { run: true, params: p.render } });
    expect(of(TONAL_DEFAULT_PRESET)).toEqual(["crop_black", "brighten"]);
    expect(of(BILEVEL_DEFAULT_PRESET)).toEqual(["crop", "contrast", "levels", "bilevel"]);
    expect(appliedSettings({ preprocess: { run: false }, render: null })).toEqual([]);
  });
});

describe("the texts", () => {
  it("have the same keys in both languages", () => {
    const keys = (o: object, at = ""): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "string" ? [`${at}${k}`] : keys(v, `${at}${k}.`)));
    expect(keys(es.volume)).toEqual(keys(en.volume));
  });
});

// @version v0.12.0
