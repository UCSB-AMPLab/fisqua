/**
 * Tests — the project description editor's marks and its status
 *
 * This suite mounts the editor's page in a LinkeDOM document and pins
 * that:
 *
 *   - every field a submission requires carries the required mark, the
 *     others say "Optional" in the reader's language, and an empty
 *     required field is explained in it too;
 *   - when the page's data is read again with another status, the page
 *     follows it (the submit button is offered or withdrawn), and what
 *     was typed and not yet saved stays in the fields;
 *   - going to another entry saves what was typed, and sends nothing
 *     when nothing changed or the entry is read-only;
 *   - an entry left without saving is not saved into the one opened, also
 *     when the save was waiting for its delay;
 *   - an edit made during a save stays unsaved, and leaving with one
 *     asks first even when the entry has become read-only;
 *   - the fields are closed while a submission is sent;
 *   - Save starts an entry that has not started, with nothing changed.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import React, { act, useState } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, useNavigate, useParams } from "react-router";
import { SUBMIT_REQUIRED_FIELDS } from "../../app/lib/description-workflow";
import { mount, mountDom, settle, typeInto } from "./dom";

let Page: any;
let Form: any;
let resources: any;

beforeAll(async () => {
  mountDom("http://localhost/projects/pr-1/describe/en-1");
  (globalThis as any).window.HTMLElement.prototype.scrollIntoView = () => {};
  Page = (await import("../../app/routes/_auth.description.$projectId.$entryId")).default;
  Form = (await import("../../app/components/description/description-form")).DescriptionForm;
  resources = (await import("../../app/locales")).default;
});

const entry = {
  id: "en-1", volumeId: "v-1", position: 0, startPage: 1, title: "Carta", translatedTitle: null, resourceType: "texto", dateExpression: null, dateStart: null, dateEnd: null,
  extent: null, scopeContent: null, language: null, descriptionNotes: null, internalNotes: null, descriptionLevel: "item", descriptionStatus: "in_progress",
};
const data = (over: Record<string, unknown> = {}, status = "in_progress") => ({
  entry: { ...entry, descriptionStatus: status },
  volume: { id: "v-1", name: "Tomo 1" }, pages: [], lastPage: 1, allEntries: [{ id: "en-1", position: 0 }], comments: [], currentUser: { id: "u", email: "u@example.test" },
  userRole: "cataloguer", isPaused: false, isReadOnly: false, readOnlyReason: null, projectId: "pr-1", descriptiveStandard: "isadg", canReview: false, reviewerChange: null,
  entryLinks: null, hiddenLinks: null, roles: {}, roleFixIds: [], canEditLinks: false, proposals: null, citedLabel: "", maptilerKey: null, ...over,
});

async function show(element: React.ReactElement, lng = "en") {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng, fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([{ path: "/projects/:projectId/describe/:entryId", Component: () => element }]);
  return mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/projects/pr-1/describe/en-1"] })));
}

describe("the form's marks", () => {
  it.each(["en", "es"])("marks what a submission requires and explains it when it is empty (%s)", async (lng) => {
    const errors = Object.fromEntries(SUBMIT_REQUIRED_FIELDS.map((f) => [f, { title: "required_title", resourceType: "required_resource_type", dateExpression: "required_date_expression", scopeContent: "required_scope", language: "required_language", extent: "required_extent" }[f]]));
    const view = await show(<Form entry={entry} onFieldChange={() => {}} sectionCompletion={{}} standard="isadg" validationErrors={errors} />, lng);
    const words = resources[lng].description;
    for (const id of ["physical_description", "content"]) {
      const header = Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent?.includes(words.sections[id])) as any;
      await act(async () => void header.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    }
    const labels = Array.from(view.container.querySelectorAll("label")).map((l) => l.textContent);
    for (const f of SUBMIT_REQUIRED_FIELDS) expect(labels).toContain(`${words.fields[f]}*`);
    expect(labels).toContain(`${words.fields.translatedTitle}${words.fields.optional}`);
    const text = view.container.textContent!;
    expect(text).not.toContain("required_");
    for (const key of ["title", "resource_type", "date_expression", "scope", "language", "extent"]) expect(text).toContain(words[`error_required_${key}`]);
    await view.unmount();
  });
});

describe("the page's status", () => {
  it("follows the data read again, and keeps what was typed", async () => {
    let reread: (d: unknown) => void = () => {};
    function Holder() {
      const [loaderData, set] = useState<unknown>(data());
      reread = set;
      return <Page loaderData={loaderData} params={{}} matches={[]} />;
    }
    const view = await show(<Holder />);
    const words = resources.en.description;
    const submit = () => Array.from(view.container.querySelectorAll("button")).find((b) => b.textContent === words.actions.enviar_para_revision);
    const title = () => view.container.querySelector("#section-identity input") as any;
    expect(submit()).toBeDefined();
    await typeInto(title(), "Carta de venta");
    await act(async () => reread(data({}, "described")));
    expect(submit()).toBeUndefined();
    await act(async () => reread(data({}, "in_progress")));
    expect(submit()).toBeDefined();
    expect(title().value).toBe("Carta de venta");
    await view.unmount();
  });
});

describe("going to another entry", () => {
  const saves = async (over: Record<string, unknown>, typed: string | null) => {
    const sent: any[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: any) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); }) as any;
    try {
      const view = await show(<Page loaderData={data({ allEntries: [{ id: "en-1", position: 0 }, { id: "en-2", position: 1 }], ...over })} params={{}} matches={[]} />);
      if (typed) await typeInto(view.container.querySelector("#section-identity input")!, typed);
      const next = view.container.querySelector(`button[aria-label="${resources.en.description.navigation.siguiente}"]`) as any;
      await act(async () => void next.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
      await settle(20);
      await view.unmount();
    } finally {
      globalThis.fetch = real;
    }
    return sent.map((b) => b.fields.title);
  };

  it("saves what was typed, and nothing when nothing changed or the entry is read-only", async () => {
    expect(await saves({}, "Carta de venta")).toEqual(["Carta de venta"]);
    expect(await saves({}, null)).toEqual([]);
    expect(await saves({ isReadOnly: true, readOnlyReason: "in_review" }, null)).toEqual([]);
  });
});

describe("leaving an entry with an edit that is not saved", () => {
  it("writes nothing on the entry opened, which has nothing unsaved", async () => {
    const sent: any[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: any) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); }) as any;
    let go: (to: string) => unknown = () => {};
    const allEntries = [{ id: "en-1", position: 0 }, { id: "en-2", position: 1 }];
    const loaded: Record<string, unknown> = { "en-1": data({ allEntries }), "en-2": { ...data({ allEntries }), entry: { ...entry, id: "en-2", position: 1, title: "Poder" } } };
    function Holder() {
      go = useNavigate();
      return <Page loaderData={loaded[useParams().entryId!]} params={{}} matches={[]} />;
    }
    try {
      const view = await show(<Holder />);
      const words = resources.en.description;
      await typeInto(view.container.querySelector("#section-identity input")!, "Venta");
      await act(async () => void go("/projects/pr-1/describe/en-2"));
      const leave = (Array.from(document.body.querySelectorAll("button")) as any[]).find((b) => b.textContent === words.editor.unsaved_dialog_leave);
      await act(async () => void leave.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
      await settle(1_700);
      expect((view.container.querySelector("#section-identity input") as any).value).toBe("Poder");
      expect(sent).toEqual([]);
      expect(view.container.textContent).not.toContain(words.editor.save_status_unsaved);
      await view.unmount();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("saving and submitting", () => {
  /** Mounts the page with every request held until `answer`, which answers the oldest. */
  async function held(status: string) {
    const sent: any[] = [];
    const waiting: Array<() => void> = [];
    const real = globalThis.fetch;
    globalThis.fetch = ((_url: string, init: any) => {
      sent.push(JSON.parse(init.body));
      return new Promise((resolve) => waiting.push(() => resolve(Response.json({ ok: true }))));
    }) as any;
    let reread: (d: unknown) => void = () => {};
    const loaded = (over: Record<string, unknown> = {}) => data({ allEntries: [{ id: "en-1", position: 0 }, { id: "en-2", position: 1 }], ...over }, status);
    function Holder() {
      const [loaderData, set] = useState<unknown>(loaded());
      reread = set;
      return <Page loaderData={loaderData} params={{}} matches={[]} />;
    }
    const view = await show(<Holder />);
    const words = resources.en.description;
    const press = async (match: (b: any) => boolean) => {
      const button = (Array.from(view.container.querySelectorAll("button")) as any[]).find(match);
      await act(async () => void button.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    };
    return {
      sent, view, words, press,
      title: () => view.container.querySelector("#section-identity input") as any,
      answer: async () => { await act(async () => waiting.shift()!()); await settle(10); },
      reread: (over: Record<string, unknown>) => act(async () => reread(loaded(over))),
      end: async () => { await view.unmount(); globalThis.fetch = real; },
    };
  }

  it("takes no edit while a submission is being sent, so that what is submitted is what is shown", async () => {
    const p = await held("in_progress");
    await typeInto(p.title(), "Venta");
    await p.press((b) => b.textContent === p.words.actions.enviar_para_revision);
    expect(p.title().hasAttribute("disabled")).toBe(true);
    await typeInto(p.title(), "Venta de casa");
    await p.answer();
    expect(p.title().hasAttribute("disabled")).toBe(true);
    await p.answer();
    expect(p.sent).toMatchObject([{ fields: { title: "Venta" } }, { action: "submit" }]);
    expect(p.title().hasAttribute("disabled")).toBe(false);
    await p.end();
  });

  it("keeps an edit made during a save as unsaved, and warns before leaving when the entry has become read-only", async () => {
    const p = await held("in_progress");
    await typeInto(p.title(), "Venta");
    await p.press((b) => b.textContent === p.words.editor.save_now);
    await typeInto(p.title(), "Venta de casa");
    await p.answer();
    expect(p.view.container.textContent).toContain(p.words.editor.save_status_unsaved);
    await p.reread({ isReadOnly: true, readOnlyReason: "in_review" });
    await p.press((b) => b.getAttribute("aria-label") === p.words.navigation.siguiente);
    await settle(10);
    expect(document.body.textContent).toContain(p.words.editor.unsaved_dialog_title);
    expect(p.sent).toHaveLength(1);
    await p.end();
  });

  it("starts an entry when Save is pressed with nothing changed, and sends nothing once it has started", async () => {
    for (const [status, count] of [["unassigned", 1], ["in_progress", 0]] as const) {
      const p = await held(status);
      await p.press((b) => b.textContent === p.words.editor.save_now);
      expect(p.sent).toHaveLength(count);
      await p.end();
    }
  });
});

// @version v0.12.0
