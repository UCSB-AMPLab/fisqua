/**
 * Tests — the function page's merge and split dialogs, and its conflict
 * notice, through navigation
 *
 * This suite mounts the function page in a LinkeDOM document under a
 * memory router whose loaders and actions stand in for the server's:
 * the term route answers from an in-memory set of terms, sends a merged
 * term to its survivor with a replace navigation as the real loader
 * does, and records what each submission carried; the list route
 * answers the merge search. Loaders and actions can be held, to look at
 * the page while a submission or its navigation is still running. It
 * pins that:
 *
 *   - the merge search keeps its text and results after the answer
 *     arrives;
 *   - the merge dialog shows the term's full number of links, and its
 *     "select all" chooses every one of them, submitted as `selectAll`
 *     with that count, together with the source's and the target's
 *     status as shown;
 *   - unticking a row after "select all" excludes only that row, and
 *     ticking it again takes it back, with 26 and with 130 links, the
 *     links not loaded staying chosen;
 *   - both dialogs submit the source's status they read when they
 *     opened, not one a revalidation brought while they were open;
 *   - the merge and split confirmations are disabled from submission
 *     until the navigation ends, and both dialogs close on the survivor
 *     or the new term;
 *   - the split confirmation is disabled while no link is chosen;
 *   - the conflict notice belongs to the one visit that carried it: it
 *     is not shown again on returning to the term through the history;
 *     a merged term's entry in the history is replaced by its
 *     survivor's when Back reaches it, so the next Back goes on to the
 *     page before; and a save made before the parameter left the address
 *     ends on an address without it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import React from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub, replace, useLocation, useNavigate, useRevalidator } from "react-router";
import { mount, mountDom, settle, submit, typeInto } from "./dom";

type Term = { id: string; canonical: string; category: string | null; status: string; notes: string | null; mergedInto: string | null; updatedAt: number; entityCount: number };
type Linked = { id: string; displayName: string; entityType: string; entityCode: string | null };

let Page: React.ComponentType<any>;
let resources: any;
let en: any;

let terms: Record<string, Term>;
let links: Record<string, Linked[]>;
let totals: Record<string, number>;
/** The fields of each submission, in order. */
let submitted: Record<string, string>[];
/** What the action answers for a submission. */
let answer: (id: string, fields: Record<string, string>) => unknown;
/** Held loads and actions wait for `release`. */
let held: { loads: boolean; actions: boolean };
let release: () => void;
let releasing: Promise<void>;

function hold(what: Partial<typeof held>) {
  held = { loads: false, actions: false, ...what };
  releasing = new Promise((resolve) => {
    release = () => {
      held = { loads: false, actions: false };
      resolve();
    };
  });
}

const term = (id: string, canonical: string, status = "approved", mergedInto: string | null = null): Term => ({
  id, canonical, category: null, status, notes: null, mergedInto, updatedAt: 1, entityCount: 0,
});
const people = (n: number, prefix: string): Linked[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, displayName: `Persona ${prefix}${i}`, entityType: "person", entityCode: null }));

const probe: { location?: ReturnType<typeof useLocation>; navigate?: ReturnType<typeof useNavigate>; revalidate?: () => Promise<void> } = {};

beforeAll(async () => {
  mountDom("http://localhost/admin/vocabularies/functions/t-a");
  Page = (await import("../../app/routes/_auth.admin.vocabularies.functions.$id")).default as React.ComponentType<any>;
  resources = (await import("../../app/locales")).default;
  en = resources.en;
});

beforeEach(() => {
  terms = {
    "t-a": term("t-a", "notario", "proposed"),
    "t-b": term("t-b", "escribano"),
    "t-c": term("t-c", "amanuense"),
  };
  links = { "t-a": people(25, "e") };
  totals = { "t-a": 26 };
  submitted = [];
  answer = () => ({ success: true });
  held = { loads: false, actions: false };
  releasing = Promise.resolve();
  release = () => {};
});

let page: Awaited<ReturnType<typeof mount>> | null = null;
afterEach(async () => {
  release();
  if (page) await page.unmount();
  page = null;
});

async function mountAt(...entries: string[]) {
  function Probed(props: any) {
    probe.location = useLocation();
    probe.navigate = useNavigate();
    const revalidator = useRevalidator();
    probe.revalidate = () => revalidator.revalidate();
    return React.createElement(Page, props);
  }
  const Stub = createRoutesStub([
    {
      path: "/admin/vocabularies/functions",
      loader: ({ request }: { request: Request }) => {
        const url = new URL(request.url);
        const q = url.searchParams.get("q") ?? "";
        const exclude = url.searchParams.get("exclude");
        return Object.values(terms)
          .filter((t) => t.status === "approved" && !t.mergedInto && t.id !== exclude && t.canonical.includes(q))
          .map((t) => ({ id: t.id, displayName: t.canonical, code: t.category, status: t.status }));
      },
    },
    {
      path: "/admin/vocabularies/functions/:id",
      Component: Probed,
      loader: async ({ params, request }: { params: Record<string, string | undefined>; request: Request }) => {
        if (held.loads) await releasing;
        const t = terms[params.id ?? ""];
        if (!t) throw new Response("Not found", { status: 404 });
        if (t.mergedInto) {
          const carried = new URL(request.url).searchParams.get("conflict") === "1" ? "?conflict=1" : "";
          throw replace(`/admin/vocabularies/functions/${t.mergedInto}${carried}`);
        }
        return { term: t, linkedEntities: links[t.id] ?? [], totalLinked: totals[t.id] ?? 0 };
      },
      action: async ({ params, request }: { params: Record<string, string | undefined>; request: Request }) => {
        const fields = Object.fromEntries((await request.formData()).entries()) as Record<string, string>;
        submitted.push(fields);
        if (held.actions) await releasing;
        return answer(params.id ?? "", fields);
      },
    },
  ]);
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: entries, initialIndex: entries.length - 1 })));
  await settle();
  return page;
}

const container = () => page!.container;
const buttonNamed = (label: string) =>
  (Array.from(container().querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.trim() === label);
const click = async (label: string) => {
  const button = buttonNamed(label);
  if (!button) throw new Error(`no button named ${label}`);
  await settle();
  button.click();
  await settle();
};
const dialog = () => container().querySelector('[role="dialog"]');
const formOf = (button: HTMLButtonElement | undefined) => button!.closest("form")!;
const failureShown = () => container().textContent!.includes(en.common.save.failed);

describe("the function page's merge dialog", () => {
  async function searchFor(query: string) {
    await click(en.vocabularies.merge_into);
    await typeInto(dialog()!.querySelector('input[type="text"]')!, query);
    await settle(400); // the search's debounce, then its load
    await settle(50);
  }

  it("keeps the search text and its results after the answer arrives", async () => {
    await mountAt("/admin/vocabularies/functions/t-a");
    await searchFor("escri");
    expect((dialog()!.querySelector('input[type="text"]') as HTMLInputElement).value).toBe("escri");
    expect(buttonNamed("escribano") ?? (Array.from(dialog()!.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.includes("escribano"))).toBeTruthy();
  });

  it("shows every link of the term and submits select all with that count and both statuses as shown", async () => {
    await mountAt("/admin/vocabularies/functions/t-a");
    await searchFor("escri");
    const result = (Array.from(dialog()!.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.includes("escribano"))!;
    result.click();
    await settle();
    expect(dialog()!.textContent).toContain("26");
    await click(en.vocabularies.deselectAll);
    await click(en.vocabularies.selectAll);
    await submit(formOf(buttonNamed(en.vocabularies.mergeConfirm)));
    await settle(10);
    expect(submitted.at(-1)).toMatchObject({
      _action: "merge",
      targetId: "t-b",
      selectAll: "1",
      expectedCount: "26",
      linkIds: "[]",
      statusAsRead: "proposed",
      targetStatusAsRead: "approved",
    });
  });

  it("stays disabled from confirmation until the move to the survivor ends, and is closed there", async () => {
    await mountAt("/admin/vocabularies/functions/t-a");
    await searchFor("escri");
    (Array.from(dialog()!.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.includes("escribano"))!.click();
    await settle();
    hold({ actions: true, loads: true });
    answer = () => {
      terms["t-a"] = { ...terms["t-a"], status: "deprecated", mergedInto: "t-b" };
      return replace("/admin/vocabularies/functions/t-b");
    };
    await submit(formOf(buttonNamed(en.vocabularies.mergeConfirm)));
    await settle(10);
    expect(buttonNamed(en.vocabularies.mergeConfirm)!.disabled).toBe(true);
    // The action answers; the survivor's load is still held.
    held.actions = false;
    await settle(10);
    expect(buttonNamed(en.vocabularies.mergeConfirm)?.disabled).toBe(true);
    release();
    await settle(20);
    expect(probe.location!.pathname).toBe("/admin/vocabularies/functions/t-b");
    expect(dialog()).toBeNull();
    expect(submitted).toHaveLength(1);
  });
});

describe("the merge dialog's selection after select all", () => {
  const tick = async (id: string) => {
    (dialog()!.querySelector(`input[aria-label="Persona ${id}"]`) as HTMLInputElement).click();
    await settle();
  };
  async function toLinks() {
    await click(en.vocabularies.merge_into);
    await typeInto(dialog()!.querySelector('input[type="text"]')!, "escri");
    await settle(400);
    await settle(50);
    (Array.from(dialog()!.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.includes("escribano"))!.click();
    await settle();
  }
  const confirm = async () => {
    await submit(formOf(buttonNamed(en.vocabularies.mergeConfirm)));
    await settle(10);
    return submitted.at(-1)!;
  };

  for (const total of [26, 130]) {
    it(`keeps every one of ${total} links chosen after a row is unticked and ticked again`, async () => {
      totals["t-a"] = total;
      await mountAt("/admin/vocabularies/functions/t-a");
      await toLinks();
      await click(en.vocabularies.selectAll);
      await tick("e3");
      await tick("e3");
      expect(await confirm()).toMatchObject({ selectAll: "1", expectedCount: String(total), excludedIds: "[]", linkIds: "[]" });
    });

    it(`leaves out only the unticked row of ${total} links`, async () => {
      totals["t-a"] = total;
      await mountAt("/admin/vocabularies/functions/t-a");
      await toLinks();
      await click(en.vocabularies.selectAll);
      await tick("e3");
      expect((dialog()!.querySelector('input[aria-label="Persona e3"]') as HTMLInputElement).checked).toBe(false);
      expect((dialog()!.querySelector('input[aria-label="Persona e4"]') as HTMLInputElement).checked).toBe(true);
      expect(await confirm()).toMatchObject({ selectAll: "1", expectedCount: String(total), excludedIds: JSON.stringify(["e3"]), linkIds: "[]" });
    });
  }
});

describe("the source's status the dialogs submit", () => {
  it("is the one the merge dialog read when it opened, not one a revalidation brought since", async () => {
    await mountAt("/admin/vocabularies/functions/t-a");
    await click(en.vocabularies.merge_into);
    await typeInto(dialog()!.querySelector('input[type="text"]')!, "escri");
    await settle(400);
    await settle(50);
    (Array.from(dialog()!.querySelectorAll("button")) as HTMLButtonElement[]).find((b) => b.textContent?.includes("escribano"))!.click();
    await settle();
    // A is approved elsewhere; the page revalidates while the dialog is open.
    terms["t-a"] = { ...terms["t-a"], status: "approved" };
    await probe.revalidate!();
    await settle(10);
    expect(dialog()).not.toBeNull();
    await submit(formOf(buttonNamed(en.vocabularies.mergeConfirm)));
    await settle(10);
    expect(submitted.at(-1)).toMatchObject({ _action: "merge", statusAsRead: "proposed", targetStatusAsRead: "approved" });
  });

  it("is the one the split dialog read when it opened", async () => {
    await mountAt("/admin/vocabularies/functions/t-a");
    await click(en.vocabularies.split_term);
    await typeInto(dialog()!.querySelector("#split-new-name")!, "jurista");
    (dialog()!.querySelector('input[type="checkbox"]') as HTMLInputElement).click();
    await settle();
    terms["t-a"] = { ...terms["t-a"], status: "approved" };
    await probe.revalidate!();
    await settle(10);
    await submit(formOf(buttonNamed(en.vocabularies.splitConfirm)));
    await settle(10);
    expect(submitted.at(-1)).toMatchObject({ _action: "split", statusAsRead: "proposed" });
  });
});

describe("the function page's split dialog", () => {
  it("is disabled while no link is chosen, and from confirmation until the move to the new term ends", async () => {
    await mountAt("/admin/vocabularies/functions/t-a");
    await click(en.vocabularies.split_term);
    await typeInto(dialog()!.querySelector("#split-new-name")!, "jurista");
    expect(buttonNamed(en.vocabularies.splitConfirm)!.disabled).toBe(true);
    (dialog()!.querySelector('input[type="checkbox"]') as HTMLInputElement).click();
    await settle();
    expect(buttonNamed(en.vocabularies.splitConfirm)!.disabled).toBe(false);
    hold({ actions: true, loads: true });
    answer = () => {
      terms["t-new"] = term("t-new", "jurista");
      return replace("/admin/vocabularies/functions/t-new");
    };
    const form = formOf(buttonNamed(en.vocabularies.splitConfirm));
    expect(form.getAttribute("action")).toBe("/admin/vocabularies/functions/t-a");
    await submit(form);
    await settle(10);
    expect(buttonNamed(en.vocabularies.splitConfirm)!.disabled).toBe(true);
    held.actions = false;
    await settle(10);
    expect(buttonNamed(en.vocabularies.splitConfirm)?.disabled).toBe(true);
    release();
    await settle(20);
    expect(probe.location!.pathname).toBe("/admin/vocabularies/functions/t-new");
    expect(dialog()).toBeNull();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ _action: "split", newName: "jurista", linkIds: JSON.stringify(["e0"]), statusAsRead: "proposed" });
  });
});

describe("a conflict notice carried to the function page", () => {
  it("is not shown again on coming back to the term through the history", async () => {
    await mountAt("/admin/vocabularies/functions/t-b?conflict=1");
    await settle(10);
    expect(failureShown()).toBe(true);
    expect(probe.location!.search).toBe("");
    await settle();
    probe.navigate!("/admin/vocabularies/functions/t-c");
    await settle(10);
    expect(failureShown()).toBe(false);
    probe.navigate!(-1);
    await settle(10);
    expect(probe.location!.pathname).toBe("/admin/vocabularies/functions/t-b");
    expect(failureShown()).toBe(false);
  });

  it("is not shown on another term the person goes to before the address is clean", async () => {
    hold({ loads: true });
    const mounting = mountAt("/admin/vocabularies/functions/t-b?conflict=1");
    release();
    await mounting;
    hold({ loads: true });
    await settle();
    probe.navigate!("/admin/vocabularies/functions/t-c");
    release();
    await settle(20);
    expect(probe.location!.pathname).toBe("/admin/vocabularies/functions/t-c");
    expect(failureShown()).toBe(false);
  });

  it("replaces a merged term's entry in the history with its survivor's, so Back does not keep returning to it", async () => {
    // C, then A, then D, read while A was live; A is merged into B elsewhere.
    terms["t-d"] = term("t-d", "contador");
    await mountAt("/admin/vocabularies/functions/t-c", "/admin/vocabularies/functions/t-a", "/admin/vocabularies/functions/t-d");
    terms["t-a"] = { ...terms["t-a"], status: "deprecated", mergedInto: "t-b" };
    probe.navigate!(-1);
    await settle(10);
    expect(probe.location!.pathname).toBe("/admin/vocabularies/functions/t-b");
    probe.navigate!(-1);
    await settle(10);
    expect(probe.location!.pathname).toBe("/admin/vocabularies/functions/t-c");
  });

  it("ends a save made before the parameter left the address on an address without it", async () => {
    hold({ loads: true });
    // Held, so the page's own cleanup of the address has not ended when the person saves.
    const mounting = mountAt("/admin/vocabularies/functions/t-b?conflict=1");
    release();
    await mounting;
    hold({ loads: true });
    await settle();
    const save = container().querySelector('input[name="intent"][value="save"]')!.closest("form")!;
    expect(save.getAttribute("action")).toBe("/admin/vocabularies/functions/t-b");
    await submit(save);
    release();
    await settle(20);
    expect(submitted.at(-1)).toMatchObject({ intent: "save" });
    expect(probe.location!.search).toBe("");
    expect(failureShown()).toBe(false);
  });
});

// @version v0.12.0
