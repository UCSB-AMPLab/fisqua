/**
 * Lines a Merge or a Split Adds to Sources
 *
 * This module deals with the one line a merge or a split adds to the
 * sources of an entity: what was done, the other record's name and code,
 * and the day. The pages and the exports find the line again to look the
 * other record up, so the line has to stay one line: `provenanceLine`
 * writes any line break or run of spaces in a name as one space.
 *
 * The other record can belong to a workspace of its own while the entity
 * is shared by the federation. `provenanceOf` takes the names out of the
 * text, for a page that looks each one up for its reader, and
 * `withoutUnknownNames` writes the text for a file, with only the names
 * whose codes it is given.
 *
 * @version v0.12.0
 */
import { AUTHORITY_CODE_ALPHABET } from "./validation/authority-code";

export function provenanceLine(did: "Merged into" | "Split into" | "Split from", name: string, code: string | null, day: string): string {
  return `${did} ${name.replace(/\s+/g, " ").trim()} (${code}) on ${day}`;
}

/** What a merge writes for a record's code: the code, or `null` for a record that had none. */
const CODE = "(?:[a-z0-9]{1,24}-){1,4}[a-z0-9]{6}|null";
const LINE_START = /^(Merged into|Split into|Split from) /;
const LINE_END = new RegExp(`^(?:.* )?\\((${CODE})\\)( on \\d{4}-\\d{2}-\\d{2}\\s*)$`);
/** A code of ours in parentheses. A number of an archive's own, with other digits, is not one. */
const NAMES_A_CODE = new RegExp(`\\((?:(?:[a-z0-9]{1,24}-){1,4}[${AUTHORITY_CODE_ALPHABET}]{6}|null)\\)`);

/**
 * One line, with the record it names apart. Null when a line that starts
 * as one of ours has a code and does not end so: it was written over,
 * and the name cannot be told from the rest. The name is whatever stands
 * before the last code, so it can hold parentheses or dates.
 */
function readLine(line: string): string | { start: string; code: string; end: string } | null {
  const start = LINE_START.exec(line);
  const end = start ? LINE_END.exec(line.slice(start[0].length)) : null;
  if (start && end) return { start: start[0], code: end[1], end: end[2] };
  return start && NAMES_A_CODE.test(line) ? null : line;
}

/**
 * An entity's sources, with the records its merges and splits name taken
 * out of the text. Null when one of the lines was written over
 * (`readLine`). Any other text is kept as it is.
 */
export function provenanceOf(text: string): (string | { code: string | null })[] | null {
  const out: (string | { code: string | null })[] = [];
  let kept = "";
  for (const [i, line] of text.split("\n").entries()) {
    if (i > 0) kept += "\n";
    const read = readLine(line);
    if (read === null) return null;
    if (typeof read === "string") kept += read;
    else {
      out.push(`${kept}${read.start}`, { code: read.code });
      kept = read.end;
    }
  }
  return [...out, kept];
}

/** The codes the lines of a text name, one written over left out. */
export const codesNamed = (text: string): string[] =>
  text.split("\n").flatMap((line) => {
    const read = readLine(line);
    return read !== null && typeof read !== "string" ? [read.code] : [];
  });

/** The text with "another record" for every name whose code is not in `known`, and for what follows the first words of a line written over. */
export const withoutUnknownNames = (text: string, known: ReadonlySet<string>): string =>
  text
    .split("\n")
    .map((line) => {
      const read = readLine(line);
      if (read === null) return `${LINE_START.exec(line)![0]}another record`;
      return typeof read === "string" || known.has(read.code) ? line : `${read.start}another record${read.end}`;
    })
    .join("\n");

// @version v0.12.0
