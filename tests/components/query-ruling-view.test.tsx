/**
 * Tests — the outcome rows and the before-and-after view of a ruling
 *
 * This suite renders the pieces of a query's page that show a ruling,
 * with `renderToStaticMarkup`, as the other component suites here do,
 * and pins that:
 *
 *   - the outcome rows give the four reading outcomes in order, each a
 *     radio with its name and its line of help, the chosen one checked
 *     and marked selected;
 *   - the before-and-after view puts two copies of the field side by
 *     side: the field now, with the doubtful passage tinted, and the
 *     field after the change, with the ruling's text tinted where it
 *     replaced the passage; with no after copy, the right says nothing;
 *   - a name form's preview changes only the targets its `appliesTo`
 *     names; every other target shows unchanged;
 *   - the helpers that make the after copy replace the passage only
 *     where it occurs exactly once, and replace a name form's variants
 *     only as whole words.
 *
 * The components read their strings through react-i18next, mocked here
 * to give back the keys, which is what is checked.
 *
 * @version v0.12.0
 */
import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
// Keys, not translations, whatever instance another suite in the run set up.
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { OutcomeRows, READING_OUTCOMES } from "../../app/components/queries/outcome-rows";
import { BeforeAfter } from "../../app/components/queries/before-after";
import { applyNameForm, replacePassage, splitPassage } from "../../app/lib/queries/passage";
import { rulingPreview } from "../../app/components/queries/ruling-form";

describe("OutcomeRows", () => {
  it("gives the four outcomes in order, each with its name and help, the chosen one checked", () => {
    const html = renderToStaticMarkup(<OutcomeRows name="outcome" value="omit" onChange={() => {}} />);
    const rows = [...html.matchAll(/data-outcome="([^"]+)" data-selected="(true|false)"/g)].map((m) => [m[1], m[2]]);
    expect(rows).toEqual(READING_OUTCOMES.map((o) => [o, o === "omit" ? "true" : "false"]));
    expect(html).toContain("outcome_keepUncertain");
    expect(html).toContain("outcomeHelp_notSettled");
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html).toMatch(/checked="" value="omit"/);
  });
});

describe("BeforeAfter", () => {
  const value = "Declaran Pero Rodríguez, Francisco de Barrajas y un vecino.";
  it("puts the field now and the field after side by side, each with its own tint", () => {
    const after = replacePassage(value, "Francisco de Barrajas", "Francisco de Barrajas [?]");
    const html = renderToStaticMarkup(<BeforeAfter before={value} passage="Francisco de Barrajas" after={after} afterMark="Francisco de Barrajas [?]" />);
    const before = html.slice(html.indexOf('data-side="before"'), html.indexOf('data-side="after"'));
    const afterSide = html.slice(html.indexOf('data-side="after"'));
    expect(before).toContain("fieldNow");
    expect(before).toMatch(/<mark[^>]*bg-indigo-tint[^>]*>Francisco de Barrajas<\/mark>/);
    expect(afterSide).toContain("rulingResultLabel");
    expect(afterSide).toMatch(/<mark[^>]*>Francisco de Barrajas \[\?\]<\/mark>/);
  });

  it("says nothing on the right when there is no after copy", () => {
    const html = renderToStaticMarkup(<BeforeAfter before={value} passage="Barrajas" after={null} />);
    expect(html.slice(html.indexOf('data-side="after"'))).toContain("—");
  });
});

describe("a name form's preview", () => {
  const base = { referenceCode: "x", field: "display_name", labelKey: "k", recordId: null } as const;
  const a = { ...base, recordType: "entity", id: "e-a", currentValue: "Pedro Gove", now: "Pedro Gove" };
  const b = { ...base, recordType: "entity", id: "e-b", currentValue: "Pedro Gove", now: "Pedro Gove" };
  const ruling = { outcome: "name-form" as const, form: "Pedro Jovel", variants: ["Pedro Gove"], appliesTo: [{ recordType: "entity", id: "e-a", field: "display_name" }] };
  it("changes only the targets its appliesTo names", () => {
    expect(rulingPreview(a, ruling)).toEqual({ before: "Pedro Gove", after: "Pedro Jovel", mark: "Pedro Jovel" });
    expect(rulingPreview(b, ruling)).toEqual({ before: "Pedro Gove", after: "Pedro Gove", mark: null });
    expect(rulingPreview(b, { ...ruling, appliesTo: "all" })).toEqual({ before: "Pedro Gove", after: "Pedro Jovel", mark: "Pedro Jovel" });
  });

  it("starts from the text the ruling was made on once the record has the form, or the ruling has been applied", () => {
    const changed = { before: "Pedro Gove", after: "Pedro Jovel", mark: "Pedro Jovel" };
    expect(rulingPreview({ ...a, now: "Pedro Jovel" }, ruling)).toEqual(changed);
    expect(rulingPreview({ ...a, now: "Pedro Jovel, vecino" }, ruling)).toEqual(changed);
    // Edited after the ruling was applied, and before: only the first has the text of the ruling.
    const edited = { ...a, now: "Don Pedro Gove" };
    expect(rulingPreview(edited, ruling, true)).toEqual(changed);
    expect(rulingPreview(edited, ruling)).toEqual({ before: "Don Pedro Gove", after: "Don Pedro Jovel", mark: "Pedro Jovel" });
    // A target the ruling does not name stays as it is.
    expect(rulingPreview({ ...b, now: "Pedro Jovel" }, ruling, true)).toEqual({ before: "Pedro Jovel", after: "Pedro Jovel", mark: null });
  });
});

describe("the after copy", () => {
  it("replaces a passage only where it occurs exactly once", () => {
    expect(replacePassage("a de b de c", "de", "x")).toBeNull();
    expect(replacePassage("Pedro Gove", "Gove", "Jovel")).toBe("Pedro Jovel");
    expect(splitPassage("Pedro Gove", "Juan")).toBeNull();
  });

  it("replaces a name form's variants only as whole words", () => {
    expect(applyNameForm("Pedro Gove y Govea", ["Gove"], "Jovel")).toBe("Pedro Jovel y Govea");
    expect(applyNameForm("Pedro Gove, Pedro Goue", ["Pedro Gove", "Pedro Goue"], "Pedro Jovel")).toBe("Pedro Jovel, Pedro Jovel");
  });
});

// @version v0.12.0
