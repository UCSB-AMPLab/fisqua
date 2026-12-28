/**
 * Tests — replacing the variants of a name by its approved form
 *
 * This suite pins `applyNameForm`, and `nameFormResult`, which the run
 * that applies a ruling and the check of a change file both use:
 *
 *   - a second application changes nothing, or the result is marked as
 *     not settled, for every combination generated here of forms,
 *     variants and values;
 *   - nothing but variants is replaced, and the approved form is kept
 *     where it stands, except inside a longer variant that holds it
 *     whole: checked by a search that shares no code with the module;
 *   - a text in which a variant takes only part of the approved form is
 *     not changed, and not settled;
 *   - names are matched whatever way their accents are encoded, and the
 *     text around them keeps its own encoding;
 *   - the items of a list kept as JSON are read as text.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, expect, it, vi } from "vitest";
import { rulingPreview } from "../../app/components/queries/ruling-form";
import { applyNameForm, nameFormCount, nameFormOccurrences, nameFormResult } from "../../app/lib/queries/passage";

const nfd = (v: string) => v.normalize("NFD");

describe("applyNameForm", () => {
  it("changes nothing where a variant takes only part of the approved form", () => {
    for (const [value, variants, form] of [
      ["Juan Pérez de Juan Pérez", ["Juan Pérez de Juan"], "Juan Pérez"],
      ["don Juan Pérez", ["don Juan"], "Juan Pérez"],
      ["Juan Pérez Juan Pérez", ["Pérez Juan"], "Juan Pérez"],
      ["a b a b a", ["a b a b"], "a b a"],
    ] as const) {
      expect(applyNameForm(value, variants, form)).toBe(value);
      expect(nameFormResult("title", value, { form, variants })).toEqual({ value, holds: true, settled: false });
    }
    // The result would have one.
    expect(nameFormResult("title", "don J. Pérez", { form: "Juan Pérez", variants: ["don Juan", "J. Pérez"] }).settled).toBe(false);
  });

  it("returns a text with neither the form nor a variant as it was, whatever its encoding", () => {
    for (const value of ["\uac00\u11a8", "\uac00\u11a8, \u1100\u1161\u11a8 y \u0915\u093c", "\u0344 \u212b \u1e9b\u0323"]) {
      expect(nameFormResult("title", value, { form: "Juan", variants: ["Juanito"] })).toEqual({ value, holds: false, settled: true });
    }
    expect(applyNameForm("\uac00\u11a8 Juanito", ["Juanito"], "Juan")).toBe("\uac00\u11a8 Juan");
  });

  it("knows the approved form and the variants with decomposed accents, and leaves the text around them as encoded", () => {
    expect(applyNameForm(nfd("Juan Pérez"), ["Juan"], "Juan Pérez")).toBe(nfd("Juan Pérez"));
    expect(applyNameForm("Juan Pérez", ["Juan"], nfd("Juan Pérez"))).toBe("Juan Pérez");
    const around = `${nfd("Ángel")} y ${nfd("Peréz")}, Ángel, ${nfd("cañón")} 각`;
    expect(applyNameForm(around, ["Peréz"], "Pérez")).toBe(`${nfd("Ángel")} y Pérez, Ángel, ${nfd("cañón")} 각`);
    expect(nameFormOccurrences(nfd("Peréz, Peréz"), ["Peréz"])).toBe(2);
  });

  it("replaces a longer variant that holds the approved form", () => {
    expect(applyNameForm("Venta de Juan Pérez el mozo", ["Juan Pérez el mozo"], "Juan Pérez")).toBe("Venta de Juan Pérez");
  });

  it("changes nothing the second time and nothing but variants, or says that the result is not settled", () => {
    const names = ["Juan", "Pérez", "Juan Pérez", "don Juan", "J. Pérez", "Pérez de Soto", "Juan Pérez de Soto", "Pérez Juan", "Juan Pérez Juan", "Juan Pérez de Juan", nfd("Pérez"), "J."];
    const values = [
      ...names, "don J. Pérez", "don Juan Pérez de Soto", "Juan Juan", "Pérez Pérez Juan", nfd("don Juan Pérez, y Juan"), "J. Pérez de Soto Juan", "Juan Pérez J. Pérez Juan", "otro",
      "Juan Pérez Juan Pérez", "Juan Pérez, Juan Pérez", "Juan Pérez de Juan Pérez", "Juan Pérez Juan Pérez Juan Pérez", "Juan Pérez Juan Pérez de Soto", "J. Pérez J. Pérez", "J.J. Pérez",
    ];
    let checked = 0;
    let open = 0;
    for (const form of names) {
      for (let i = 0; i < names.length; i++) {
        for (let j = i; j < names.length; j++) {
          const variants = [names[i], names[j]];
          for (const value of values) {
            const once = nameFormResult("title", value, { form, variants });
            const at = JSON.stringify({ form, variants, value, once });
            checked++;
            const [was, own] = [value.normalize("NFC"), form.normalize("NFC")];
            const forms = places(was, own);
            const others = variants.map((v) => v.normalize("NFC")).filter((v) => v !== own).flatMap((v) => places(was, v));
            const partly = others.some(([s, e]) => forms.some(([fs, fe]) => s < fe && fs < e && !(s <= fs && fe <= e) && !(fs <= s && e <= fe)));
            if (partly && (once.settled || once.value !== value)) throw new Error(`a variant takes part of the form: ${at}`);
            if (!once.settled) {
              open++;
              continue;
            }
            if (nameFormResult("title", once.value, { form, variants }).value !== once.value) throw new Error(`changed again: ${at}`);
            if (!onlyReplaced(was, once.value.normalize("NFC"), own, forms, others)) throw new Error(`changed more than variants: ${at}`);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(10_000);
    expect(open).toBeGreaterThan(0);
    expect(open / checked).toBeLessThan(0.25);
  });
});

/** Every place where `name` stands in `text` as whole words, overlapping ones included: found by an expression, unlike the module's. */
function places(text: string, name: string): [number, number][] {
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?=${quoted}(?![\\p{L}\\p{M}\\p{N}]))`, "gu"))].map((m) => [m.index, m.index + name.length]);
}

/**
 * Whether `after` is `before` with some of the variants, at the places
 * `others`, replaced by the form and nothing else changed, and every
 * place of the form either untouched or inside a variant replaced.
 */
function onlyReplaced(before: string, after: string, form: string, forms: [number, number][], others: [number, number][]): boolean {
  const mayReplace = others.filter(([s, e]) => forms.every(([fs, fe]) => e <= fs || fe <= s || (s <= fs && fe <= e)));
  const dead = new Set<string>();
  const from = (i: number, j: number): boolean => {
    if (i === before.length) return j === after.length;
    const key = `${i} ${j}`;
    if (dead.has(key)) return false;
    if (before[i] === after[j] && from(i + 1, j + 1)) return true;
    if (after.startsWith(form, j) && mayReplace.some(([s, e]) => s === i && from(e, j + form.length))) return true;
    dead.add(key);
    return false;
  };
  return from(0, 0);
}

describe("nameFormResult", () => {
  const ruling = { form: 'Juan "el Mozo"', variants: ["Juan Moso"] };

  it("reads the items of a list of variants as text", () => {
    expect(nameFormResult("name_variants", JSON.stringify(['Juan "el Mozo"', "Otro"]), ruling)).toEqual({ value: JSON.stringify(['Juan "el Mozo"', "Otro"]), holds: true, settled: true });
    expect(nameFormResult("name_variants", JSON.stringify(["Juan Moso"]), ruling)).toEqual({ value: JSON.stringify(['Juan "el Mozo"']), holds: true, settled: true });
    expect(nameFormResult("name_variants", '[ "Otro" ]', ruling)).toEqual({ value: '[ "Otro" ]', holds: false, settled: true });
  });

  it("gives the ruling's form on the query's page the same text and count", () => {
    const value = JSON.stringify(['Pedro "el Moso"', "Otro"]);
    const target = { recordType: "entity", id: "e-1", referenceCode: "ne-1", field: "name_variants", currentValue: value, now: value } as Parameters<typeof rulingPreview>[0];
    expect(rulingPreview(target, { outcome: "name-form", form: "Pedro", variants: ['Pedro "el Moso"'], appliesTo: "all" }).after).toBe(JSON.stringify(["Pedro", "Otro"]));
    expect(nameFormCount("name_variants", value, ['Pedro "el Moso"'])).toBe(1);
  });

  it("says that a result is too long for a row of the database before it writes it", () => {
    const value = "x ".repeat(40_000);
    const form = "李".repeat(2000);
    const joined = vi.spyOn(String.prototype, "normalize");
    try {
      expect(nameFormResult("title", value, { form, variants: ["x"] })).toEqual({ value, holds: false, settled: true, tooLong: true });
      expect(Math.max(...joined.mock.contexts.map((c) => String(c).length))).toBeLessThanOrEqual(value.length);
    } finally {
      joined.mockRestore();
    }
    // The items of a list share the row.
    const list = JSON.stringify(Array.from({ length: 3 }, () => "x ".repeat(400)));
    expect(nameFormResult("name_variants", list, { form, variants: ["x"] }).tooLong).toBe(true);
  });

  it("reads the longest texts the limits allow in little time", () => {
    const nested = Array.from({ length: 50 }, (_, i) => Array.from({ length: i + 1 }, () => "a").join(" "));
    const words = Array.from({ length: 250 }, () => "a").join(" ");
    for (const [value, form, variants, expected] of [
      // Many places of the form and as many of a variant in it, in the text or only in the result.
      ["a ".repeat(900_000), words, ["a"], { settled: true, holds: true }],
      ["a ".repeat(900_000), words, nested, { settled: false }],
      ["x ".repeat(3_900), words, ["x", "a"], { settled: true, holds: true }],
      // Many variants to replace, each shorter than the form.
      ["x ".repeat(500_000), "xy", ["x"], { settled: true, holds: true }],
      ["a ".repeat(900_000), "b", nested, { settled: true, holds: true }],
      ["a ".repeat(900_000), "b", Array.from({ length: 50 }, (_, i) => "a ".repeat(250 - i).trim()), { settled: true, holds: true }],
    ] as const) {
      const began = performance.now();
      expect(nameFormResult("title", value, { form, variants })).toMatchObject(expected);
      expect(performance.now() - began).toBeLessThan(10_000);
    }
  });

  it("marks a result that a second application would change", () => {
    expect(nameFormResult("title", "a b x", { form: "a b a", variants: ["x", "b a"] })).toEqual({ value: "a b a b a", holds: true, settled: false });
  });
});

// @version v0.12.0
