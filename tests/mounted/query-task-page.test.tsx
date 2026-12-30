/**
 * Tests — what a name-form query's page says about its ruling
 *
 * This suite mounts the page of a query in a LinkeDOM document with the
 * English strings and pins what it says around the ruling: the text
 * before the change once the form is in the records; how the catalogue
 * is changed, in the dialog that confirms a ruling without review and at
 * the foot; and that the foot gives way to the section that applies the
 * ruling.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { createRoutesStub } from "react-router";
import { mount, mountDom, settle } from "./dom";
import queries from "../../app/locales/en/queries";
import imports from "../../app/locales/en/imports";
import common from "../../app/locales/en/common";
import work from "../../app/locales/en/work";

let Page: React.ComponentType<any>;
const i18n = i18next.createInstance();
beforeAll(async () => {
  mountDom("http://localhost/tareas/t-1");
  await i18n.use(initReactI18next).init({ lng: "en", ns: ["queries", "imports", "common", "work"], defaultNS: "queries", resources: { en: { queries, imports, common, work } }, interpolation: { escapeValue: false } });
  Page = (await import("../../app/routes/_auth.tareas.$taskId")).default as any;
});

const ruling = { outcome: "name-form", form: "Juan Pérez", variants: ["Juan Perez"], appliesTo: "all" };
const apply = { run: null, active: false, offered: false, nothingLeft: false, nameTooLong: false, preview: null };
const query = (over: Record<string, unknown> = {}) => ({
  page: "query",
  task: { id: "t-1", kind: "records.name-form", state: "done", writeId: "w-1", createdAt: 1, reviewOutcome: "approved", reviewerPool: null },
  area: "records",
  queryKind: "name-form",
  isDate: false,
  project: null,
  filer: null,
  assignee: null,
  reviewer: null,
  targets: [{ recordType: "description", id: "d-1", referenceCode: "co-1", field: "title", currentValue: "Venta de Juan Perez", now: "Venta de Juan Perez", labelKey: "nameFormChosen", recordId: "d-1" }],
  evidence: { htr: [], crops: [] },
  filerReading: null,
  recommendation: null,
  groupKey: null,
  result: ruling,
  notes: [],
  may: { take: false, rule: false, review: false, release: false },
  reviewWaived: false,
  group: { open: 0, inReview: 0, inReviewTasks: [] },
  apply: null,
  applied: false,
  me: "u-1",
  ...over,
});

async function show(data: unknown) {
  const Stub = createRoutesStub([{ path: "/tareas/:taskId", Component: () => React.createElement(Page, { loaderData: data }) }]);
  const page = await mount(React.createElement(I18nextProvider, { i18n }, React.createElement(Stub, { initialEntries: ["/tareas/t-1"] })));
  await settle(5);
  const flat = (x: { textContent: string | null }) => x.textContent!.replace(/\s+/g, " ");
  return { page, text: () => flat(page.container), side: (name: string) => flat(page.container.querySelector(`[data-side=${name}]`)!) };
}

const NAME_FORM = "Once the ruling is approved, an admin of the area can apply it to the records from this page.";
const CONFIRMING = "Confirming it does not change the records: an admin of the area can then apply it from this page.";
const BY_CHANGE = "The catalogue is changed only through a change that cites this task.";

describe("the page of a name-form query", () => {
  it("shows the text the ruling was made on once the record has the form", async () => {
    const targets = [{ ...query().targets[0], now: "Venta de Juan Pérez" }];
    const { side } = await show(query({ targets }));
    expect(side("before")).toContain("The field before the change");
    expect(side("before")).toContain("Venta de Juan Perez");
    expect(side("after")).toContain("Venta de Juan Pérez");
  });

  it("shows it too when the record was edited after the ruling was applied, and the text as it is otherwise", async () => {
    const targets = [{ ...query().targets[0], now: "Venta de Juan Perez, 1750" }];
    expect((await show(query({ targets, applied: true }))).side("before")).not.toContain("1750");
    expect((await show(query({ targets }))).side("before")).toContain("1750");
  });

  it("says at the foot how the catalogue is changed, unless the section that applies the ruling shows", async () => {
    expect((await show(query())).text()).toContain(NAME_FORM);
    expect((await show(query({ apply }))).text()).toContain(NAME_FORM);
    for (const over of [{ offered: true }, { active: true }, { nothingLeft: true }]) {
      const { text } = await show(query({ apply: { ...apply, ...over } }));
      expect(text()).toContain("Apply to the records");
      expect(text()).not.toContain("Once the ruling is approved");
      expect(text()).not.toContain("cites this task");
    }
    expect((await show(query({ queryKind: "reading", result: null }))).text()).toContain(BY_CHANGE);
  });

  it("says that a name is too long to be applied from the page, and that a change can still cite the task", async () => {
    const { text } = await show(query({ apply: { ...apply, nameTooLong: true } }));
    expect(text()).toContain("longer than 500 characters");
    expect(text()).toContain(BY_CHANGE);
    expect(text()).not.toContain("Once the ruling is approved");
  });

  it("says the same in the dialog that confirms a ruling without review as at the foot", async () => {
    const task = { ...query().task, state: "in_progress" };
    for (const [over, says, not] of [
      [{}, CONFIRMING, BY_CHANGE],
      [{ queryKind: "reading", recommendation: { ruling: "read-as", text: "Juan", note: "n" } }, BY_CHANGE, CONFIRMING],
    ] as const) {
      const { page } = await show(query({ task, result: null, reviewWaived: true, may: { take: false, rule: true, review: false, release: false }, ...over }));
      if (!("queryKind" in over)) {
        const input = page.container.querySelector("#name-form") as unknown as { value: string; dispatchEvent: (e: unknown) => void };
        const key = Object.keys(input).find((k) => k.startsWith("__reactProps"))!;
        await act(async () => (input as any)[key].onChange({ target: { value: "Juan Pérez" } }));
      }
      const button = Array.from(page.container.querySelectorAll("button")).find((b) => b.textContent === "Confirm the ruling")!;
      await act(async () => void button.click());
      await settle(5);
      const dialog = (document.querySelector("[role=dialog], [role=alertdialog]") as unknown as { textContent: string }).textContent.replace(/\s+/g, " ");
      expect(dialog).toContain(`your ruling stands without review. ${says}`);
      expect(dialog).not.toContain(not);
      await page.unmount();
    }
  });
});

// @version v0.12.0
