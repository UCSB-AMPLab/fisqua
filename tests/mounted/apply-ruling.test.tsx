/**
 * Tests — applying a name form, on the query's page
 *
 * This suite mounts `ApplyRuling` in a LinkeDOM document with the
 * English strings and pins what an administrator reads and can do in
 * each state: the button when a record can be changed; the preview,
 * with the text before and after, the fields left out with the reason
 * and the full counts of a long list, and its next page; that the button in it sends back
 * what the preview gave; a refusal; and no button while a run is
 * unfinished, or once nothing is left.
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

let ApplyRuling: React.ComponentType<any>;
const i18n = i18next.createInstance();
beforeAll(async () => {
  mountDom("http://localhost/tareas/t-1");
  await i18n.use(initReactI18next).init({ lng: "en", ns: ["queries", "imports", "common"], defaultNS: "queries", resources: { en: { queries, imports, common } }, interpolation: { escapeValue: false } });
  ApplyRuling = (await import("../../app/components/queries/apply-ruling")).ApplyRuling;
});

const row = (over: Record<string, unknown>) => ({ at: 0, is: "c", seen: "", reason: null, recordType: "description", recordId: "d-1", referenceCode: "co-1", entityCode: null, labelKey: "nameFormChosen", ...over });
const preview = {
  form: "Juan Pérez",
  records: 60,
  change: { total: 61, rows: [row({ seen: "s0", before: "Venta de Juan Perez", after: "Venta de Juan Pérez" })] },
  done: { total: 1, rows: [row({ at: 61, is: "d", referenceCode: "co-2" })] },
  left: { total: 1, rows: [row({ at: 62, is: "l", recordType: "entity-link", recordId: null, referenceCode: "co-3", entityCode: "ne-3", reason: "shared" })] },
  cover: "c1",
  is: `${"c".repeat(61)}dl`,
  seen: [...Array.from({ length: 61 }, (_, i) => `s${i}`), "", ""],
  // The last change and the last field left out are of the records of the first two changes.
  of: [...Array.from({ length: 60 }, (_, i) => i), 0, 60, 1],
};
const state = (over: Record<string, unknown>) => ({ run: null, active: false, offered: false, nothingLeft: false, preview: null, ...over });

const sent: Record<string, unknown>[] = [];
const asked: URLSearchParams[] = [];
async function show(apply: unknown, answer: unknown = { ok: false, reason: "running" }, rows: unknown = null) {
  const Stub = createRoutesStub([
    {
      path: "/tareas/:taskId",
      Component: () => React.createElement(ApplyRuling, { apply }),
      loader: ({ request }) => {
        const q = new URL(request.url).searchParams;
        if (q.has("at")) asked.push(q);
        return { apply: { ...(apply as object), preview: null, rows } };
      },
      HydrateFallback: () => null,
      action: async ({ request }) => {
        sent.push(Object.fromEntries((await request.formData()).entries()));
        return answer;
      },
    },
  ]);
  const page = await mount(React.createElement(I18nextProvider, { i18n }, React.createElement(Stub, { initialEntries: ["/tareas/t-1"] })));
  await settle(5);
  const text = () => page.container.textContent!.replace(/\s+/g, " ");
  const controls = () => Array.from(page.container.querySelectorAll("a, button")).map((x) => x.textContent);
  return { page, text, controls };
}

describe("the section that applies a name form", () => {
  it("offers the preview when a record can be changed", async () => {
    const { controls, page } = await show(state({ offered: true }));
    expect(controls()).toEqual(["Apply to the records"]);
    expect(page.container.querySelector("a")!.getAttribute("href")).toContain("?apply=1");
  });

  it("shows every change, the fields left out with the reason and the full counts, and sends back what it showed", async () => {
    const { text, controls, page } = await show(state({ offered: true, preview }));
    expect(text()).toContain("60 records will be changed");
    expect(text()).toContain("Venta de Juan Perez");
    expect(text()).toContain("Venta de Juan Pérez");
    expect(text()).toContain("Fields 1 to 50 of 61");
    expect(text()).toContain("1 field left out");
    expect(text()).toContain("co-3 · ne-3");
    expect(text()).toContain("The whole federation shares this record, and only its stewards can change it.");
    expect(text()).toContain("1 field already has this form");
    expect(controls()).toEqual(["co-1", "Previous page", "Next page", "co-2", "Change 60 records", "Cancel"]);
    const button = Array.from(page.container.querySelectorAll("button")).find((b) => b.textContent === "Change 60 records")!;
    await act(async () => void button.click());
    await settle(10);
    expect(sent).toEqual([{ intent: "apply", cover: "c1", seen: JSON.stringify(preview.seen) }]);
    expect(page.container.querySelector("[role=alert]")!.textContent).toBe("This ruling is already being applied or reverted. Wait until that run is finished.");
  });

  it("gives the rest of the changes on the next page, and marks one that has changed since", async () => {
    const rows = [
      row({ at: 50, seen: "s50", referenceCode: "co-50", before: "Carta de Juan Perez", after: "Carta de Juan Pérez" }),
      row({ at: 51, seen: "other", referenceCode: "co-51", before: "Otro texto de Juan Perez", after: "Otro texto de Juan Pérez" }),
    ];
    const { text, page } = await show(state({ offered: true, preview }), undefined, rows);
    const press = async (name: string) => {
      const b = Array.from(page.container.querySelectorAll("button")).find((x) => x.textContent === name)!;
      await act(async () => void b.click());
      await settle(10);
    };
    await press("Next page");
    expect(asked).toHaveLength(1);
    expect(asked[0].get("cover")).toBe("c1");
    expect(asked[0].get("at")).toBe(Array.from({ length: 11 }, (_, i) => 50 + i).join(","));
    expect(text()).toContain("Fields 51 to 61 of 61");
    expect(text()).toContain("Carta de Juan Pérez");
    expect(text()).not.toContain("Venta de Juan Pérez");
    expect(text()).not.toContain("Otro texto");
    expect(text()).toContain("The record was edited after the changes were reviewed.");
    await press("Previous page");
    expect(text()).toContain("Venta de Juan Pérez");
    expect(asked).toHaveLength(1);
    // The one that changed is not confirmed: its digest is not sent, and it is no longer counted.
    expect(text()).toContain("59 records will be changed");
    sent.length = 0;
    await press("Change 59 records");
    const seen = JSON.parse(sent[0].seen as string);
    expect(seen[50]).toBe("s50");
    expect(seen[51]).toBe("changed");
    expect(seen.filter((x: string, i: number) => x !== preview.seen[i])).toHaveLength(1);
  });

  it("shows every field of a record as changed once one of them is, on every page and in every list", async () => {
    // The last change is of the record of the first one.
    const { text, page } = await show(state({ offered: true, preview }), undefined, [row({ at: 60, seen: "other", before: "Otro texto de Juan Perez", after: "Otro texto de Juan Pérez" })]);
    const press = async (name: string) => {
      const b = Array.from(page.container.querySelectorAll("button")).find((x) => x.textContent === name)!;
      await act(async () => void b.click());
      await settle(10);
    };
    expect(text()).toContain("Venta de Juan Pérez");
    await press("Next page");
    await press("Previous page");
    expect(text()).not.toContain("Venta de Juan Pérez");
    expect(text()).toContain("The record was edited after the changes were reviewed.");
    expect(text()).toContain("59 records will be changed");
    sent.length = 0;
    await press("Change 59 records");
    const seen = JSON.parse(sent[0].seen as string);
    expect(seen.flatMap((x: string, i: number) => (x === "changed" ? [i] : []))).toEqual([0, 60]);
  });

  it("says that a name is too long to be applied, and has no button", async () => {
    const { text, controls } = await show(state({ nameTooLong: true }));
    expect(text()).toContain("longer than 500 characters");
    expect(controls()).toEqual([]);
  });

  it("has no button while a run is unfinished, and says how far it is", async () => {
    const { text, controls } = await show(state({ active: true, run: { id: "r-1", status: "running", changed: 50, left: 0, stepsCompleted: 1, totalSteps: 4, reverted: false } }));
    expect(text()).toContain("Fisqua is changing the records. Step 1 of 4");
    expect(controls()).toEqual(["Open the run"]);
  });

  it("says how many fields a run left out", async () => {
    const run = { id: "r-1", status: "complete", changed: 0, left: 2, stepsCompleted: 1, totalSteps: 1, reverted: false };
    const { text, controls } = await show(state({ offered: true, run }));
    expect(text()).toContain("0 records were changed. 2 fields left out. Open the run");
    expect(controls()).toEqual(["Open the run", "Apply to the records"]);
    const stopped = await show(state({ offered: true, run: { ...run, status: "error", left: 1 } }));
    expect(stopped.text()).toContain("1 field left out. Open the run");
    const running = await show(state({ active: true, run: { ...run, status: "running" } }));
    expect(running.text()).not.toContain("left out");
  });

  it("says how many records a finished run changed, and that none is left", async () => {
    const { text, controls, page } = await show(state({ nothingLeft: true, run: { id: "r-1", status: "complete", changed: 1, left: 0, stepsCompleted: 1, totalSteps: 1, reverted: false } }));
    expect(text()).toContain("1 record was changed.");
    expect(text()).toContain("There is no record left that you can change with this ruling.");
    expect(text()).not.toContain("left out");
    expect(controls()).toEqual(["Open the run", "See why"]);
    expect(page.container.querySelector("a")!.getAttribute("href")).toBe("/admin/imports/runs/r-1");
  });
});

// @version v0.12.0
