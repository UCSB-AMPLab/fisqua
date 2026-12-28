/**
 * Tests — a query's passage starts and ends on whole words
 *
 * This suite pins the two passage rules of `app/lib/queries/passage.ts`
 * that keep a query's passage to whole words: `wordSpan`, which the
 * raise-query area applies to a selection before the window opens, and
 * `onWordBoundaries`, which the server checks before it files a query.
 * Letters include accented ones, written whole or with a combining mark,
 * and digits count as part of a word.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { onWordBoundaries, wordSpan } from "../../app/lib/queries/passage";

const widen = (value: string, selected: string) => {
  const start = value.indexOf(selected);
  const [s, e] = wordSpan(value, start, start + selected.length);
  return value.slice(s, e);
};

describe("wordSpan", () => {
  const title = "Juicio civil de Isabel de Carvajal contra Pedro Peñalosa, 1612";

  it("widens a selection that starts or ends mid-word to the whole words", () => {
    expect(widen(title, "icio civil de Isabel de Carv")).toBe("Juicio civil de Isabel de Carvajal");
    expect(widen(title, "ñalo")).toBe("Peñalosa");
    expect(widen(title, "61")).toBe("1612");
  });

  it("drops the spaces at either end and keeps punctuation outside the words", () => {
    expect(widen(title, " civil de ")).toBe("civil de");
    expect(widen(title, "Peñalosa, 16")).toBe("Peñalosa, 1612");
  });

  it("keeps a combining accent with its letter", () => {
    const decomposed = "José María Ortiz";
    expect(widen(decomposed, "Jos")).toBe("José");
  });

  it("reads letters outside the Basic Multilingual Plane whole, keeping UTF-16 offsets", () => {
    expect(widen("𠮷田 さん", "田")).toBe("𠮷田");
    expect(widen("山𠮷 さん", "山")).toBe("山𠮷");
    const [s, e] = wordSpan("x 𠮷田", 4, 5);
    expect([s, e]).toEqual([2, 5]);
  });

  it("leaves a selection of whole words as it is", () => {
    expect(widen(title, "Isabel de Carvajal")).toBe("Isabel de Carvajal");
  });
});

describe("onWordBoundaries", () => {
  const title = "Juicio civil de Isabel de Carvajal contra Pedro Peñalosa, 1612";

  it("accepts a passage of whole words", () => {
    expect(onWordBoundaries(title, "Juicio civil de Isabel de Carvajal")).toBe(true);
    expect(onWordBoundaries(title, "Peñalosa,")).toBe(true);
    expect(onWordBoundaries(title, "1612")).toBe(true);
  });

  it("refuses a passage that starts or ends mid-word, accented letters included", () => {
    expect(onWordBoundaries(title, "icio civil de Isabel de Carv")).toBe(false);
    expect(onWordBoundaries(title, "Juicio civil de Isabel de Carv")).toBe(false);
    expect(onWordBoundaries(title, "eñalosa")).toBe(false);
    expect(onWordBoundaries(title, "Peñ")).toBe(false);
    expect(onWordBoundaries("José María", "Jose")).toBe(false);
  });

  it("refuses part of a word whose neighbour is a letter outside the Basic Multilingual Plane", () => {
    expect(onWordBoundaries("𠮷田 さん", "田")).toBe(false);
    expect(onWordBoundaries("山𠮷 さん", "山")).toBe(false);
    expect(onWordBoundaries("𠮷田 さん", "𠮷田")).toBe(true);
  });

  it("is false for a passage that does not occur", () => {
    expect(onWordBoundaries(title, "Bogotá")).toBe(false);
  });
});

// @version v0.12.0
