/**
 * Tests — the related-descriptions search beside the description form's autosave
 *
 * The description editor autosaves a draft of its form two seconds after
 * a change (`useAutosaveDraft`), and the related-descriptions list
 * (`RelatedDescriptions`) sits inside that form. This suite mounts the
 * list inside a form wired to the autosave, in a LinkeDOM document under
 * `createRoutesStub`, with the route's action recording each intent it
 * receives. It pins that:
 *
 *   - typing in the search sends the search and never an autosave, so a
 *     search writes no draft;
 *   - typing in a field of the form still autosaves;
 *   - results answer the query they were asked for: after the query
 *     changes, the earlier results are hidden, and below two characters
 *     none are shown; an answer to a request sent before the query was
 *     cleared and retyped is dropped.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import React from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, Form } from "react-router";
import { mount, mountDom, settle, typeInto } from "./dom";

const intents: Array<Record<string, string>> = [];
// How long the action takes to answer a search, by the order they are sent in.
let delays: number[] = [];
let resources: any;

beforeAll(async () => {
  mountDom("http://localhost/admin/descriptions/d-1");
  resources = (await import("../../app/locales")).default;
});

async function page() {
  const { useAutosaveDraft } = await import("../../app/components/admin/use-autosave-draft");
  const { RelatedDescriptions } = await import("../../app/components/descriptions/related-descriptions");
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", resources, interpolation: { escapeValue: false } });
  function Editor() {
    const { formRef, handleFormChange } = useAutosaveDraft(true);
    const [title, setTitle] = React.useState("Test title");
    return React.createElement(
      Form,
      { method: "post", ref: formRef, onChange: handleFormChange },
      React.createElement("input", { type: "text", name: "title", value: title, onChange: (e: any) => setTitle(e.target.value) }),
      React.createElement(RelatedDescriptions, { descriptionId: "d-1", links: [], isEditing: true, label: "Related descriptions" }),
    );
  }
  const Stub = createRoutesStub([
    {
      path: "/admin/descriptions/:id",
      Component: Editor,
      action: async ({ request }: { request: Request }) => {
        const form = Object.fromEntries((await request.formData()).entries()) as Record<string, string>;
        intents.push(form);
        if (form._action === "search_related_descriptions") {
          const nth = intents.filter((i) => i._action === "search_related_descriptions").length;
          await new Promise((done) => setTimeout(done, delays.shift() ?? 0));
          return { q: form.q, results: [{ id: `r-${form.q}`, referenceCode: `co-test-${form.q}`, title: `Result for ${form.q}${nth > 1 ? ` (${nth})` : ""}`, descriptionLevel: "item" }] };
        }
        return { ok: true, autosaved: true };
      },
    },
  ]);
  return mount(
    React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/admin/descriptions/d-1"] })),
  );
}

async function openSearch(container: HTMLElement): Promise<Element> {
  const add = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(resources.en.descriptions_admin.related_description_add));
  if (!add) throw new Error("no add button");
  const { act } = await import("react");
  await act(async () => {
    add.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true }));
  });
  const input = container.querySelector('input[type="text"]:not([name])');
  if (!input) throw new Error("no search field");
  return input;
}

const resultTexts = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("button span:first-child"))
    .map((span) => span.textContent ?? "")
    .filter((t) => t.startsWith("Result for"));

describe("the related-descriptions search", () => {
  it("sends the search and writes no draft", async () => {
    intents.length = 0;
    const view = await page();
    const input = await openSearch(view.container);
    await typeInto(input, "Expediente");
    await settle(2500);
    expect(intents.map((i) => i._action)).toEqual(["search_related_descriptions"]);
    expect(intents[0].q).toBe("Expediente");
    await view.unmount();
  });

  it("leaves the form's own fields autosaving", async () => {
    intents.length = 0;
    const view = await page();
    await typeInto(view.container.querySelector('input[name="title"]')!, "Test title changed");
    await settle(2500);
    expect(intents.map((i) => i._action)).toEqual(["autosave"]);
    await view.unmount();
  });

  it("shows only the results of the current query, and none below two characters", async () => {
    intents.length = 0;
    const view = await page();
    const input = await openSearch(view.container);
    await typeInto(input, "Expe");
    await settle(500);
    expect(resultTexts(view.container)).toEqual(["Result for Expe"]);
    // A query not yet sent: the earlier results do not answer it.
    await typeInto(input, "Tunja");
    expect(resultTexts(view.container)).toEqual([]);
    await settle(500);
    expect(resultTexts(view.container)).toEqual(["Result for Tunja (2)"]);
    await typeInto(input, "T");
    expect(resultTexts(view.container)).toEqual([]);
    await settle(500);
    expect(resultTexts(view.container)).toEqual([]);
    await view.unmount();
  });

  it("shows nothing for a retyped query until its own answer comes back", async () => {
    intents.length = 0;
    const view = await page();
    const input = await openSearch(view.container);
    await typeInto(input, "Tunja");
    await settle(500);
    expect(resultTexts(view.container)).toEqual(["Result for Tunja"]);
    await typeInto(input, "T");
    await settle(500);
    // The earlier answer was dropped below two characters: retyping the
    // same query shows nothing before the new answer.
    await typeInto(input, "Tunja");
    expect(resultTexts(view.container)).toEqual([]);
    await settle(100);
    expect(resultTexts(view.container)).toEqual([]);
    await settle(500);
    expect(resultTexts(view.container)).toEqual(["Result for Tunja (2)"]);
    expect(intents.filter((i) => i._action === "search_related_descriptions").map((i) => i.q)).toEqual(["Tunja", "Tunja"]);
    await view.unmount();
  });

  it("drops the answer still on its way when the query is cleared and retyped", async () => {
    intents.length = 0;
    delays = [400, 0];
    const view = await page();
    const input = await openSearch(view.container);
    await typeInto(input, "Tunja");
    await settle(500);
    // Sent, not answered. Cleared and typed again before the answer, which comes before the second request is sent.
    await typeInto(input, "");
    await typeInto(input, "Tunja");
    await settle(250);
    expect(intents).toHaveLength(1);
    expect(resultTexts(view.container)).toEqual([]);
    await settle(400);
    expect(resultTexts(view.container)).toEqual(["Result for Tunja (2)"]);
    await view.unmount();
  });
});

// @version v0.12.0
