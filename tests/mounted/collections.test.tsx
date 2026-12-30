/**
 * Tests — the Collections page and its settings dialog
 *
 * This suite mounts the Collections page in a LinkeDOM document under a
 * router whose action records what is posted. It pins a card's line of
 * settings and its sample in words; the buttons a steward has and other
 * staff do not; that the dialog says how many volumes the change reaches
 * and how many are processed again, offers the levels below a card or
 * above the volumes without settings, never offers print, and posts the
 * three answers; and that a refusal stays in the dialog.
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
import type { CollectionCard, Collections } from "../../app/lib/pipeline/collections.server";
import { mount, mountDom, settle } from "./dom";

const PATH = "/admin/capture/collections";
let Page: any;
let resources: any;
let posted: Record<string, string>[] = [];
let answer: unknown;

const card = (over: Partial<CollectionCard> = {}): CollectionCard => ({
  descriptionId: "s-1", title: "Test section", code: "co-test-s1", volumes: 15, pages: 4808, declarationId: "d-1", bound: true, background: "dark", material: "tonal",
  sample: [], passedAt: null, newRunner: false, affected: { volumes: 12, again: 3 }, ...over,
});
const level = (id: string, under: string | null, volumes: number, again = 0) => ({ id, title: `Level ${id}`, code: `co-${id}`, under, volumes, again });
const DATA: Collections = {
  cards: [card()],
  levels: [level("below", "s-1", 1, 1), level("free", null, 7)],
  unset: { volumes: 7, pages: 900 },
};

beforeAll(async () => {
  mountDom(`http://localhost${PATH}`);
  Page = (await import("../../app/routes/_auth.admin.capture.collections")).default;
  resources = (await import("../../app/locales")).default;
});
beforeEach(() => {
  posted = [];
  answer = { ok: true, intent: "save" };
});

async function open(data: Collections, steward = true, lng = "en") {
  const i18n = i18next.createInstance();
  await i18n.init({ lng, resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([
    {
      path: PATH,
      Component: () => <Page loaderData={{ ...data, steward }} />,
      action: async ({ request }: any) => {
        posted.push(Object.fromEntries(new URLSearchParams(await request.text())));
        return answer;
      },
    },
  ]);
  const m = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={[PATH]} /></I18nextProvider>);
  await settle(5);
  const named = (name: string) => (Array.from(m.container.querySelectorAll("button")) as any[]).find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
  const press = async (el: any) => {
    if (!el) throw new Error("nothing to press");
    await act(async () => {
      if (el.getAttribute("type") === "radio") el.checked = true;
      el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true }));
    });
    await settle(10);
  };
  const radio = (name: string, value: string) => m.container.querySelector(`input[name=${name}][value=${value}]`) as any;
  const options = () => Array.from(m.container.querySelectorAll("option")).map((o: any) => o.getAttribute("value"));
  return { ...m, named, press, radio, options, text: () => m.container.textContent as string };
}

describe("a card", () => {
  it("says its settings and its sample in words, and why a new sample is needed", async () => {
    const sample = [{ id: "v1", code: "co-1", checked: true }, { id: "v2", code: "co-2", checked: false }];
    const v = await open({ ...DATA, cards: [card({ sample }), card({ descriptionId: "s-2", passedAt: 1 }), card({ descriptionId: "s-3", newRunner: true })] });
    for (const text of ["15 volumes, 4,808 pages", "Bound volumes · dark background · manuscripts", "Sample: 2 volumes, 1 checked", "Sample passed on ", "No sample yet.", "has a new version", "No settings yet", "7 volumes, 900 pages"]) {
      expect(v.text()).toContain(text);
    }
    expect(v.named("Pass the sample").hasAttribute("disabled")).toBe(true);
    await v.press(v.named("Take co-2 out of the sample"));
    expect(posted).toEqual([{ _action: "remove", volumeId: "v2", declarationId: "d-1" }]);
    await v.unmount();
  });

  it("is passed with one press once every volume is checked, and says a refusal", async () => {
    answer = { ok: false, intent: "pass", reason: "changed" };
    const v = await open({ ...DATA, cards: [card({ sample: [{ id: "v1", code: "co-1", checked: true }] })] });
    expect(v.text()).toContain("Sample: 1 volume, checked");
    await v.press(v.named("Pass the sample"));
    expect(posted).toEqual([{ _action: "pass", declarationId: "d-1" }]);
    expect(v.container.querySelector("[role=alert]")!.textContent).toBe("The settings changed in the meantime. Reload the page.");
    await v.unmount();
  });

  it("has no buttons for staff who are not stewards", async () => {
    const v = await open({ ...DATA, cards: [card({ sample: [{ id: "v1", code: "co-1", checked: true }] })] }, false);
    expect(v.container.querySelectorAll("button")).toHaveLength(0);
    await v.unmount();
  });
});

describe("the dialog", () => {
  it("changes a card's settings, or those of a level below it", async () => {
    const v = await open(DATA);
    await v.press(v.named("Change"));
    expect(v.options()).toEqual(["s-1", "below"]);
    expect(v.text()).toContain("12 volumes that have not been published take these settings. 3 of them have to be processed again. The settings need a new sample");
    expect(v.radio("material", "print").hasAttribute("disabled")).toBe(true);
    await v.press(v.radio("background", "light"));
    await v.press(v.named("Save"));
    expect(posted).toEqual([{ _action: "save", descriptionId: "s-1", bound: "yes", background: "light", material: "tonal" }]);
    expect(v.container.querySelector("[role=dialog]")).toBeNull();

    await v.press(v.named("Change"));
    const select = v.container.querySelector("select[name=level]") as any;
    await act(async () => {
      Object.defineProperty(select, "value", { value: "below", configurable: true, writable: true });
      select.dispatchEvent(new (globalThis as any).window.Event("change", { bubbles: true }));
    });
    expect(v.text()).toContain("1 volume that has not been published takes these settings. 1 of them has to be processed again.");
    await v.press(v.named("Save"));
    expect(posted[1]).toEqual({ _action: "save", descriptionId: "below", bound: "yes", background: "dark", material: "tonal" });
    await v.unmount();
  });

  it("offers the levels above the volumes without settings, with nothing answered, and keeps a refusal on screen", async () => {
    answer = { ok: false, intent: "save", reason: "not_found" };
    const v = await open(DATA, true, "es");
    await v.press(v.named("Elegir nivel"));
    expect(v.options()).toEqual(["free"]);
    expect(v.named("Guardar").hasAttribute("disabled")).toBe(true);
    await v.press(v.radio("bound", "no"));
    await v.press(v.radio("background", "dark"));
    await v.press(v.radio("material", "tonal"));
    await v.press(v.named("Guardar"));
    expect(posted[0]).toMatchObject({ descriptionId: "free", bound: "no" });
    expect(v.container.querySelector("[role=dialog] [role=alert]")!.textContent).toContain("Este nivel ya no está en el archivo");
    await v.unmount();
  });
});

// @version v0.12.0
