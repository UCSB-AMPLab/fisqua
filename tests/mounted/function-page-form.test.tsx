/**
 * Tests — the function page's edit form follows the term it is read for
 *
 * The function page's edit form holds uncontrolled inputs, so a
 * re-render with fresh loader data keeps whatever the inputs held unless
 * the form remounts. This suite mounts the page in a LinkeDOM document
 * and pins that the form, keyed to the term and the fields it edits,
 * shows the values read and carries them as its snapshot (`asRead`)
 * whenever those fields change, and keeps the person's draft otherwise:
 *
 *   - after a redirect to the term another was merged into, the form
 *     shows the survivor, not the merged term's values;
 *   - after an approval made elsewhere, a stale status choice is gone
 *     and the snapshot matches the visible status;
 *   - after a deprecation from the page, the status shown is deprecated;
 *   - with no change to the term, or after a recount that changed only
 *     its count and version, what the person typed is kept;
 *   - after a save answered `invalid_input`, the draft name and notes
 *     are kept;
 *   - a conflict carried in `?conflict=1` shows the failure banner once
 *     and leaves the address; any other value shows nothing;
 *   - the split dialog closes when the page moves to another term.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import React, { act, useState } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub, useLocation } from "react-router";
import { mount, mountDom } from "./dom";

type Term = { id: string; canonical: string; category: string | null; status: string; notes: string | null; mergedInto: null; updatedAt: number; entityCount: number };

const notario: Term = { id: "t-a", canonical: "notario", category: null, status: "proposed", notes: null, mergedInto: null, updatedAt: 1, entityCount: 1 };
const escribano: Term = { id: "t-b", canonical: "escribano", category: null, status: "approved", notes: null, mergedInto: null, updatedAt: 1, entityCount: 1 };

let Page: React.ComponentType<any>;
let resources: any;

beforeAll(async () => {
  mountDom("http://localhost/admin/vocabularies/functions/t-a");
  Page = (await import("../../app/routes/_auth.admin.vocabularies.functions.$id")).default as React.ComponentType<any>;
  resources = (await import("../../app/locales")).default;
});

type Shown = { term: Term; actionData?: unknown };

/** Mounts the page on `first` at `search`; `show` re-renders it with fresh loader data, as a revalidation does. */
async function mountPage(first: Term, search = "") {
  let show: (state: Shown) => void = () => {};
  let address = "";
  function Holder() {
    const [state, setState] = useState<Shown>({ term: first });
    show = setState;
    address = useLocation().search;
    return React.createElement(Page, {
      loaderData: { term: state.term, linkedEntities: [{ id: "e-1", displayName: "Pedro Pérez", entityType: "person", entityCode: null }], totalLinked: 1 },
      actionData: state.actionData,
      params: { id: state.term.id },
      matches: [],
    });
  }
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([{ path: "/admin/vocabularies/functions/:id", Component: Holder }]);
  const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [`/admin/vocabularies/functions/${first.id}${search}`] })));
  const form = () => page.container.querySelector('input[name="intent"][value="save"]')!.closest("form")!;
  const field = (name: string) => form().querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  const statusShown = () => {
    const select = field("status") as HTMLSelectElement;
    const chosen = Array.from(select.querySelectorAll("option")).find((o: any) => o.selected) as HTMLOptionElement | undefined;
    return chosen?.value;
  };
  const buttonNamed = (label: string) =>
    (Array.from(page.container.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.trim() === label);
  return {
    rerender: async (term: Term, actionData?: unknown) => act(async () => show({ term, actionData })),
    canonical: () => (field("canonical") as HTMLInputElement).value,
    notes: () => (field("notes") as HTMLTextAreaElement).value,
    statusShown,
    asRead: () => JSON.parse((field("asRead") as HTMLInputElement).value),
    type: (name: string, value: string) => {
      (field(name) as HTMLInputElement).value = value;
    },
    text: () => page.container.textContent ?? "",
    address: () => address,
    openSplit: async () => act(async () => buttonNamed(resources.en.vocabularies.split_term)!.click()),
    splitOpen: () => buttonNamed(resources.en.vocabularies.splitConfirm) !== undefined,
    unmount: page.unmount,
  };
}

describe("the function page's edit form", () => {
  it("shows the survivor's values after a redirect from a term merged into it", async () => {
    const page = await mountPage(notario);
    expect(page.canonical()).toBe("notario");
    await page.rerender(escribano);
    expect(page.canonical()).toBe("escribano");
    expect(page.statusShown()).toBe("approved");
    expect(page.asRead().status).toBe("approved");
    await page.unmount();
  });

  it("drops a stale status choice when the term was approved since, and a retry shows what was read", async () => {
    const page = await mountPage(notario);
    expect(page.statusShown()).toBe("proposed");
    // The person's save answered conflict; the revalidation reads the approval made in the review.
    await page.rerender({ ...notario, status: "approved", updatedAt: 2 }, { error: "conflict" });
    expect(page.statusShown()).toBe("approved");
    expect(page.asRead().status).toBe("approved");
    await page.unmount();
  });

  it("shows deprecated after a deprecation from the page, so an unchanged save does not restore the old status", async () => {
    const page = await mountPage({ ...notario, status: "approved" });
    await page.rerender({ ...notario, status: "deprecated", updatedAt: 2 });
    expect(page.statusShown()).toBe("deprecated");
    expect(page.asRead().status).toBe("deprecated");
    await page.unmount();
  });

  it("keeps what the person typed while the term is unchanged", async () => {
    const page = await mountPage(notario);
    page.type("canonical", "notario público");
    await page.rerender({ ...notario });
    expect(page.canonical()).toBe("notario público");
    expect(page.asRead().canonical).toBe("notario");
    await page.unmount();
  });

  it("keeps the draft through a recount that changed only the term's count and version", async () => {
    const page = await mountPage(notario);
    page.type("canonical", "notario público");
    await page.rerender({ ...notario, updatedAt: 9, entityCount: 4 });
    expect(page.canonical()).toBe("notario público");
    await page.unmount();
  });

  it("keeps the draft name and notes after a save answered invalid_input", async () => {
    const page = await mountPage(notario);
    page.type("canonical", "notario público");
    page.type("notes", "x".repeat(5000));
    await page.rerender({ ...notario }, { error: "invalid_input", fieldErrors: {} });
    expect(page.canonical()).toBe("notario público");
    expect(page.notes()).toBe("x".repeat(5000));
    await page.unmount();
  });
});

describe("a conflict carried to the function page", () => {
  const failure = () => resources.en.common.save.failed as string;

  it("shows the failure banner once and takes ?conflict=1 out of the address", async () => {
    const page = await mountPage(escribano, "?conflict=1");
    expect(page.text()).toContain(failure());
    expect(page.address()).not.toContain("conflict");
    await page.unmount();
  });

  it("shows nothing for any value but 1", async () => {
    for (const search of ["?conflict=0", "?conflict="]) {
      const page = await mountPage(escribano, search);
      expect(page.text()).not.toContain(failure());
      await page.unmount();
    }
  });
});

describe("the function page's split dialog", () => {
  it("closes when the page moves to another term", async () => {
    const page = await mountPage(notario);
    await page.openSplit();
    expect(page.splitOpen()).toBe(true);
    await page.rerender(escribano);
    expect(page.splitOpen()).toBe(false);
    await page.unmount();
  });
});

// @version v0.12.0
