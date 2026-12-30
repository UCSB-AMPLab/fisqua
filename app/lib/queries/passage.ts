/**
 * Cataloguing queries — a passage and its replacement
 *
 * This module deals with what a ruling does to a field's text, the same
 * on a query's page (what a reviewer sees of a proposed ruling, before
 * and after) and in the operator's change file that carries the ruling
 * out (`scripts/lib/cli/task-citations.ts`). It is pure: no D1, no DOM.
 *
 *   - `splitPassage` cuts a value at the one place the passage occurs,
 *     for a page that marks it; null when it does not occur exactly
 *     once.
 *   - `replacePassage` gives the value with that passage replaced by a
 *     reading's text; null when the passage does not occur exactly once.
 *   - `applyNameForm` gives the value with every variant replaced by the
 *     chosen form as a whole word: a variant counts only where no
 *     letter, combining mark or digit touches it on either side, so a
 *     decomposed accent belongs to the word it sits on. The form is set
 *     aside first, wherever it already stands, and never altered, though
 *     a variant is part of it (Juan in Juan Pérez). Only a variant that
 *     holds the whole form and more (Juan Pérez el mozo) is replaced with
 *     the form in it. Where a variant takes only part of a form that
 *     stands there (don Juan in don Juan Pérez), nobody can say which of
 *     the two was meant, and the whole text is left as it is. The
 *     variants are replaced from the start of the text, the longer
 *     first. Names are compared in NFC, so an accent is the same however
 *     it is encoded, and the text around a replacement keeps its bytes;
 *     a text with no variant is returned as it was.
 *   - `nameFormResult` gives the same for a field of a record, whose
 *     name variants are a list kept as JSON and are read item by item. It
 *     says whether the form is in the result, and whether the result is
 *     settled: it is not when a variant takes part of the form, in the
 *     text or in the result, or when a second application would change
 *     the result again, and nobody should write one of those. The run
 *     that applies a ruling and the check of a change file both use it.
 *     A result that would be longer than a row of the database is told
 *     from how often the variants occur, and is not written (`tooLong`).
 *   - `wordSpan` widens a selection of a value to whole words, after
 *     dropping the spaces at either end, so a passage never starts or
 *     ends mid-word; the raise-query area applies it before its window
 *     opens.
 *   - `onWordBoundaries` says whether a passage, where it first occurs
 *     in a value, starts and ends on word boundaries; the server refuses
 *     a query whose passage does not. Word characters are, as above,
 *     letters (accented ones included), combining marks and digits,
 *     read as whole code points on either side, so a letter outside the
 *     Basic Multilingual Plane counts.
 *
 * @version v0.12.0
 */

/** `value` cut at the passage: before, the passage, after; null unless it occurs exactly once. */
export function splitPassage(value: string, passage: string): [string, string, string] | null {
  if (!passage) return null;
  const at = value.indexOf(passage);
  if (at < 0 || value.indexOf(passage, at + 1) >= 0) return null;
  return [value.slice(0, at), passage, value.slice(at + passage.length)];
}

/** `value` with `passage`, which must occur in it exactly once, replaced by `replacement`; null when it does not occur once. */
export function replacePassage(value: string, passage: string, replacement: string): string | null {
  const parts = splitPassage(value, passage);
  return parts ? parts[0] + replacement + parts[2] : null;
}

const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
const isWord = (ch: string | undefined) => ch !== undefined && ch !== "" && WORD_CHAR.test(ch);

/** The whole character (code point) that starts at UTF-16 offset `i`, or "" past the end. */
const charAt = (value: string, i: number) => (i >= 0 && i < value.length ? String.fromCodePoint(value.codePointAt(i)!) : "");

/** The whole character (code point) that ends just before UTF-16 offset `i`, or "" at the start. */
function charBefore(value: string, i: number): string {
  if (i <= 0) return "";
  const low = value.charCodeAt(i - 1);
  if (i >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = value.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return value.slice(i - 2, i);
  }
  return value[i - 1];
}

/**
 * The selection `start`..`end` of `value` widened to whole words: the
 * spaces at either end are dropped first, then the start moves back and
 * the end forward while a word character touches them. Characters are
 * read whole, so a letter outside the Basic Multilingual Plane (two
 * UTF-16 code units) counts as a letter; the indices stay in UTF-16 code
 * units, as `String.prototype.slice` takes them.
 */
export function wordSpan(value: string, start: number, end: number): [number, number] {
  let s = Math.max(0, Math.min(start, end));
  let e = Math.min(value.length, Math.max(start, end));
  while (s < e && /\s/u.test(value[s])) s++;
  while (e > s && /\s/u.test(value[e - 1])) e--;
  if (s === e) return [s, e];
  while (s > 0 && isWord(charBefore(value, s)) && isWord(charAt(value, s))) s -= charBefore(value, s).length;
  while (e < value.length && isWord(charAt(value, e)) && isWord(charBefore(value, e))) e += charAt(value, e).length;
  return [s, e];
}

/** Whether `passage`, where it first occurs in `value`, starts and ends on word boundaries; false when it does not occur. */
export function onWordBoundaries(value: string, passage: string): boolean {
  const at = passage ? value.indexOf(passage) : -1;
  if (at < 0) return false;
  const end = at + passage.length;
  const startsClean = !(isWord(charBefore(value, at)) && isWord(charAt(value, at)));
  const endsClean = !(isWord(charBefore(value, end)) && isWord(charAt(value, end)));
  return startsClean && endsClean;
}

/** A letter with its combining marks, or a Hangul syllable written in jamo, whole or in part: what NFC can join into one character. */
const CLUSTER = /(?:(?:[\u1100-\u115f][\u1160-\u11a7]?|[\uac00-\ud7a3])[\u11a8-\u11ff]?|\P{M})\p{M}*|\p{M}+/gu;

/** A text in NFC, with the offset in `source` where each of its clusters starts, by its offset in `text`; -1 where none does. */
interface Folded {
  source: string;
  text: string;
  starts: Int32Array;
}

function folded(source: string): Folded {
  const text = source.normalize("NFC");
  const starts = new Int32Array(text.length + 1).fill(-1);
  let at = 0;
  for (const { 0: cluster, index } of source.matchAll(CLUSTER)) {
    const composed = cluster.normalize("NFC");
    // Clusters of a script the expression does not know: the text is read, and kept, in NFC.
    if (!text.startsWith(composed, at)) return { source: text, text, starts: starts.map((_, i) => i) };
    starts[at] = index;
    at += composed.length;
  }
  if (at !== text.length) return { source: text, text, starts: starts.map((_, i) => i) };
  starts[at] = source.length;
  return { source, text, starts };
}

type Span = [start: number, end: number];

/**
 * Every place where one of the names stands in the text as whole words,
 * overlapping ones included, by their start, the longer first. The names
 * are read in order, so that at each place the letters a name shares with
 * the one before it are compared once: many long names can begin alike.
 */
function* everywhere(f: Folded, names: readonly string[]): Generator<Span> {
  // Of the names that stand at one place each begins with the next, so this order gives the longer first.
  const wanted = [...new Set(names.map((n) => n.normalize("NFC")))].filter((n) => n.length > 0).sort().reverse();
  const alike = (a: string, b: string, from: number, i = 0) => {
    let n = from;
    while (n < b.length && a.charCodeAt(i + n) === b.charCodeAt(n)) n++;
    return n;
  };
  const shared = wanted.map((n, k) => (k === 0 ? 0 : alike(wanted[k - 1], n, 0)));
  const closes = f.starts.map((at, i) => (at >= 0 && !isWord(charAt(f.text, i)) ? 1 : 0));
  for (let i = 0; i < f.text.length; i++) {
    if (f.starts[i] < 0 || isWord(charBefore(f.text, i))) continue;
    let matched = 0;
    for (let k = 0; k < wanted.length; k++) {
      if (shared[k] > matched) continue; // It differs from the text where the one before it does.
      matched = alike(f.text, wanted[k], Math.min(matched, shared[k]), i);
      if (matched === wanted[k].length && closes[i + matched] === 1) yield [i, i + matched];
    }
  }
}

/** A text longer than this fits in no row of the database, where a character takes a byte or more. */
const LONGEST = 2_000_000;

/** The value with the variants replaced (module header), or why it is not: a variant takes only part of the approved form, or the result would be longer than `room`. */
function replaceVariants(value: string, variants: readonly string[], form: string, room = LONGEST): { value: string } | { value?: undefined; why: "part" | "long" } {
  const own = form.normalize("NFC");
  if (own === "") return { value };
  const f = folded(value);
  // How many times the form stands at a place before each one, so that those that touch a variant are counted at once.
  const before = new Int32Array(f.text.length + 2);
  for (const [s] of everywhere(f, [own])) before[s + 1] = 1;
  for (let i = 1; i < before.length; i++) before[i] += before[i - 1];
  /** How many times the form starts from `from` to `to`, both included. */
  const starting = (from: number, to: number) => (to < from ? 0 : before[to + 1] - before[Math.max(from, 0)]);
  const replaced: number[] = [];
  let end = 0;
  let length = f.source.length;
  for (const [s, e] of everywhere(f, variants.filter((v) => v.normalize("NFC") !== own))) {
    const touching = starting(s - own.length + 1, e - 1);
    if (touching > 0) {
      const around = starting(e - own.length, s);
      if (around !== touching && starting(s, e - own.length) !== touching) return { why: "part" };
      if (around > 0) continue; // The variant is in the form.
    }
    if (s < end) continue;
    replaced.push(s, e);
    end = e;
    length += form.length - (f.starts[e] - f.starts[s]);
  }
  if (replaced.length === 0) return { value };
  if (length > room) return { why: "long" };
  let out = "";
  let from = 0;
  for (let i = 0; i < replaced.length; i += 2) {
    out += f.source.slice(from, f.starts[replaced[i]]) + form;
    from = f.starts[replaced[i + 1]];
  }
  return { value: out + f.source.slice(from) };
}

/** `value` with every variant, as a whole word, replaced by `form`, which is kept where it stands (module header). */
export const applyNameForm = (value: string, variants: readonly string[], form: string): string => replaceVariants(value, variants, form).value ?? value;

/** How many times the variants occur in `value` as whole words. */
export function nameFormOccurrences(value: string, variants: readonly string[]): number {
  let n = 0;
  let from = 0;
  for (const [s, e] of everywhere(folded(value), variants)) {
    if (s < from) continue;
    n += 1;
    from = e;
  }
  return n;
}

/** The same for a field of a record, whose name variants are read item by item. */
export const nameFormCount = (field: string, value: string, names: readonly string[]): number =>
  (nameList(field, value) ?? [value]).reduce((n, x) => n + nameFormOccurrences(x, names), 0);

export interface NameFormResult {
  value: string;
  /** Whether the approved form is in the result. */
  holds: boolean;
  /** Whether the ruling can be applied: no variant takes only part of the form, before or after, and applying it again would change nothing. */
  settled: boolean;
  /** Set when the result would be longer than a row of the database: it is not written, and `value` is the text as it was. */
  tooLong?: true;
}

/** The list of texts a field's value is, when it is one: name variants are kept as a JSON list. */
export function nameList(field: string, value: string): string[] | null {
  if (field !== "name_variants") return null;
  try {
    const list: unknown = JSON.parse(value);
    return Array.isArray(list) && list.every((x) => typeof x === "string") ? (list as string[]) : null;
  } catch {
    return null; // Text that is no list is read as text.
  }
}

/** What a ruling makes of a field's value (module header). */
export function nameFormResult(field: string, value: string, ruling: { form: string; variants: readonly string[] }): NameFormResult {
  const list = nameList(field, value);
  const before = list ?? [value];
  const after: string[] = [];
  let settled = true;
  let room = LONGEST;
  for (const x of before) {
    const made = replaceVariants(x, ruling.variants, ruling.form, room);
    if (made.value === undefined && made.why === "long") return { value, holds: false, settled: true, tooLong: true };
    const text = made.value ?? x;
    // A text with nothing to replace is as a second application would leave it.
    if (made.value === undefined || (text !== x && replaceVariants(text, ruling.variants, ruling.form).value !== text)) settled = false;
    after.push(text);
    room -= text.length;
  }
  return {
    value: after.every((x, i) => x === before[i]) ? value : list ? JSON.stringify(after) : after[0],
    holds: after.some((x) => !everywhere(folded(x), [ruling.form]).next().done),
    settled,
  };
}

/** What a form sends for a field its reader was told had changed, in place of the digest of what the preview read. */
export const SEEN_CHANGED = "changed";

// @version v0.12.0
