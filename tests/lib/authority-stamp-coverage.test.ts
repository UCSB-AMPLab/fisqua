/**
 * Tests - author stamp coverage on entities, places and repositories
 *
 * This suite is the structural backstop for the author columns of
 * migrations 0137 (entities, places) and 0138 (repositories): every
 * write that creates one of these records must set `createdBy`, and
 * every update of one must set `updatedBy`, unless it
 * only moves the record's version, or it is on an explicit, commented
 * allowlist. A new writer that does neither fails here, before review.
 * It is the counterpart of `journal-coverage.test.ts`, and reads the
 * same way: `import.meta.glob({ query: '?raw' })` over the app's routes
 * and libraries and the command line's scripts (test files excluded),
 * with the scanner a pure function so its rules are unit-tested on
 * synthetic files.
 *
 * ## Rules
 *
 * Drizzle sites are read on the source with every comment and the
 * contents of every string and template literal blanked
 * (`blankNonCode`), so text inside them is never read as code.
 *
 *   - `insert(entities)` / `insert(places)` / `insert(repositories)`: the
 *     enclosing scope (to the
 *     next function boundary) mentions `createdBy`, or the site is in
 *     `app/lib/authority-create.server.ts`, which stamps every insert it
 *     composes.
 *   - `update(entities)` / `update(places)` / `update(repositories)`: the
 *     text from the site to its
 *     `.where(` mentions `updatedBy` outside every spread element (a
 *     property inside `...(cond ? { updatedBy } : {})`, `...(c && { … })`
 *     or any other spread is written only on some paths), or its
 *     `.set({ … })` names `updatedAt` as its only key with no spread, a
 *     version move.
 *   - raw `UPDATE entities` / `UPDATE places` / `UPDATE repositories`
 *     (upper case): the statement
 *     to its `WHERE` mentions `updated_by`, or its SET clause assigns
 *     `updated_at` alone.
 *
 * A version move is left alone by the stamping rule: it follows a write
 * to another record (a term rename, a replaced `entity_functions` set),
 * so no person changed this one.
 *
 * ## Out of scope
 *
 * As in the journal scanner: templated table names (`retired-codes.ts`'s
 * `UPDATE ${table}`, pinned by its own test in `tests/import/`), a table
 * passed through a variable (`update(table as any)` in
 * `pair-merge.server.ts`, pinned by `tests/admin/authority-updated-by.test.ts`),
 * aliases and dynamic access. Introducing one of these to dodge the scan
 * is a review-time matter.
 *
 * ## Allowlist
 *
 * Keyed by `file|verb|table` with a count, as the journal scanner's:
 * a machine write with no person behind it, or a one-time script with no
 * actor. The stale-entry test keeps it tight.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import * as schema from "../../app/db/schema";
import { storedRowOf } from "../../app/lib/stewardship.server";
import { buildRepositoryRecord } from "../../app/lib/export/institution-records.server";

const routeFiles = import.meta.glob("../../app/routes/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const libFiles = import.meta.glob("../../app/lib/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const scriptFiles = import.meta.glob("../../scripts/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

interface AllowlistEntry {
  key: string;
  count: number;
  reason: string;
}

interface Violation {
  file: string;
  line: number;
  problem: string;
  snippet: string;
}

const A = "../../app/";
const S = "../../scripts/";

const ALLOWLIST: ReadonlyArray<AllowlistEntry> = [
  { key: `${A}lib/duplicate-recheck.server.ts|updateRaw|entities`, count: 1, reason: "The recheck job's write of name_key, a derived index key; a machine write with no person behind it." },
  { key: `${S}claim-authorities.ts|updateRaw|entities`, count: 1, reason: "One-time SQL that stamps the owning tenant on the seeded records; no actor." },
  { key: `${S}claim-authorities.ts|updateRaw|places`, count: 1, reason: "One-time SQL that stamps the owning tenant on the seeded places; no actor." },
];

/** The file whose inserts stamp both columns by construction. */
const CREATE_HELPER = `${A}lib/authority-create.server.ts`;

const TABLES: Record<string, string> = { entities: "entities", places: "places", repositories: "repositories" };

const FUNC_START =
  /^\s*(export\s+)?(async\s+)?function\s+|^\s*export\s+(async\s+)?function\s+|^\s*export\s+const\s+\w+\s*=\s*(async\s*)?\(/;

function stripComment(line: string): string {
  const t = line.trimStart();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return "";
  return line;
}

/** The visible lines of the enclosing scope of line `i`: back to a function boundary, forward to the next. */
function scopeText(lines: string[], i: number): string {
  let start = Math.max(0, i - 400);
  for (let k = i - 1; k >= start; k--) {
    if (FUNC_START.test(lines[k])) {
      start = k;
      break;
    }
  }
  const out: string[] = [];
  for (let k = start; k < Math.min(lines.length, start + 600); k++) {
    if (k > start && k > i && FUNC_START.test(lines[k])) break;
    out.push(stripComment(lines[k]));
  }
  return out.join("\n");
}

/** The visible text from `col` of line `i` to the first `end`, over at most `span` lines. */
function textUntil(lines: string[], i: number, col: number, end: RegExp, span = 30): string {
  let text = "";
  for (let k = i; k < Math.min(lines.length, i + span); k++) {
    const visible = k === i ? lines[k].slice(col) : stripComment(lines[k]);
    const m = end.exec(visible);
    if (m) return text + visible.slice(0, m.index + m[0].length);
    text += visible + "\n";
  }
  return text;
}

/** Whether a Drizzle `.set({ … })` names `updatedAt` as its only key, with no spread. */
function setsOnlyVersion(text: string): boolean {
  const at = text.indexOf(".set(");
  if (at === -1) return false;
  const body = text.slice(at + 5);
  if (!body.trimStart().startsWith("{")) return false;
  let depth = 0;
  let top = "";
  for (const ch of body) {
    if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") {
      depth--;
      if (depth === 0) break;
    } else if (depth === 1) top += ch;
    if (depth === 1 && (ch === "{" || ch === "(" || ch === "[")) top += " ";
  }
  if (top.includes("...")) return false;
  const keys = [...top.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)].map((m) => m[1]);
  return keys.length === 1 && keys[0] === "updatedAt";
}

/**
 * The source with every comment, and the contents of every string and
 * template literal, replaced by spaces of the same length; newlines are
 * kept, so line numbers hold. Quote and backtick delimiters stay. An
 * escape blanks the character it escapes. A template's `${…}` code stays
 * visible and is lexed as code, nested templates included: the brace
 * depth at each `${` is kept on a stack, and the `}` that returns to it
 * resumes the template. Regular-expression literals are not recognised;
 * a quote inside one is read as a string to the end of its line.
 */
function blankNonCode(src: string): string {
  const out = src.split("");
  const blank = (k: number) => {
    if (out[k] !== "\n") out[k] = " ";
  };
  const returns: number[] = [];
  let depth = 0;
  let inTemplate = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (inTemplate) {
      if (ch === "\\") {
        blank(i);
        blank(i + 1);
        i += 2;
      } else if (ch === "`") {
        inTemplate = false;
        i++;
      } else if (ch === "$" && src[i + 1] === "{") {
        returns.push(depth);
        depth++;
        inTemplate = false;
        i += 2;
      } else {
        blank(i);
        i++;
      }
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") blank(i++);
    } else if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      while (i < stop) blank(i++);
    } else if (ch === "'" || ch === '"') {
      i++;
      while (i < src.length && src[i] !== ch && src[i] !== "\n") {
        if (src[i] === "\\") {
          blank(i++);
          // A line continuation: an escaped CRLF is one escape.
          if (src[i] === "\r" && src[i + 1] === "\n") blank(i++);
        }
        blank(i++);
      }
      i++;
    } else if (ch === "`") {
      inTemplate = true;
      i++;
    } else if (ch === "{") {
      depth++;
      i++;
    } else if (ch === "}") {
      depth--;
      if (returns.length > 0 && depth === returns[returns.length - 1]) {
        returns.pop();
        inTemplate = true;
      }
      i++;
    } else {
      i++;
    }
  }
  return out.join("");
}

/**
 * The text with every spread element taken out: from each `...` to the
 * comma or closing bracket that ends it at its own depth. A property
 * inside a spread (`...(c ? { updatedBy } : {})`, `...(c && { … })`,
 * `...c ? … : …`) is written only on some paths, so it does not count as
 * the write's own property. It reads text `blankNonCode` has blanked, so
 * no bracket, comma or `...` inside a string or a comment counts.
 */
function withoutSpreads(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("...", i)) {
      let depth = 0;
      let j = i + 3;
      for (; j < text.length; j++) {
        const ch = text[j];
        if (ch === "(" || ch === "{" || ch === "[") depth++;
        else if (ch === ")" || ch === "}" || ch === "]") {
          if (depth === 0) break;
          depth--;
        } else if (ch === "," && depth === 0) break;
      }
      i = j;
      continue;
    }
    out += text[i++];
  }
  return out;
}

/** Whether a raw SET clause assigns `updated_at` alone. */
function rawSetsOnlyVersion(statement: string): boolean {
  const set = /\bSET\b([\s\S]*?)(\bWHERE\b|$)/.exec(statement);
  if (!set) return false;
  const assigned = [...(" SET" + set[1]).matchAll(/(?:\bSET\b|,)\s*"?([a-z_]+)"?\s*=(?!=)/g)].map((m) => m[1]);
  return assigned.length === 1 && assigned[0] === "updated_at";
}

/**
 * Scan `{ file: rawContent }` for entity and place writes that do not
 * stamp their author, tallying unstamped sites per `file|verb|table`
 * against the allowlist. Pure function.
 */
export function scanForAuthorityStamps(
  files: Record<string, string>,
  allowlist: ReadonlyArray<AllowlistEntry>,
): { violations: Violation[]; tally: Map<string, number> } {
  const drizzle = /\b(insert|update)\(\s*(entities|places|repositories)\s*\)/;
  const raw = /\bUPDATE\s+(entities|places|repositories)\b/;
  const tally = new Map<string, number>();
  const sites: Array<Violation & { key: string }> = [];

  for (const [file, content] of Object.entries(files)) {
    if (/\.test\.tsx?$/.test(file)) continue;
    const lines = content.split("\n");
    // Drizzle sites are found and read on the blanked source; raw SQL lives
    // in strings, so its sites are read on the source as written.
    const code = blankNonCode(content).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const visible = stripComment(lines[i]);
      if (!visible) continue;
      let verb: string | null = null;
      let table: string | null = null;
      let problem: string | null = null;
      const d = drizzle.exec(code[i]);
      if (d) {
        verb = d[1];
        table = TABLES[d[2]];
        if (verb === "insert") {
          if (file !== CREATE_HELPER && !scopeText(code, i).includes("createdBy")) problem = "insert without createdBy in scope";
        } else {
          const text = textUntil(code, i, d.index, /\.where\(/);
          // A stamp inside a spread element is not a stamp on every write.
          if (!withoutSpreads(text).includes("updatedBy") && !setsOnlyVersion(text)) problem = "update without updatedBy";
        }
      } else {
        const r = raw.exec(visible);
        if (r) {
          verb = "updateRaw";
          table = TABLES[r[1]];
          const statement = textUntil(lines, i, r.index, /\bWHERE\b|;/);
          if (!statement.includes("updated_by") && !rawSetsOnlyVersion(statement)) problem = "raw update without updated_by";
        }
      }
      if (!verb || !table || !problem) continue;
      const key = `${file}|${verb}|${table}`;
      tally.set(key, (tally.get(key) ?? 0) + 1);
      sites.push({ key, file, line: i + 1, problem, snippet: visible.trim().slice(0, 160) });
    }
  }

  const allowed = new Map(allowlist.map((e) => [e.key, e.count]));
  const violations: Violation[] = [];
  const byKey = new Map<string, typeof sites>();
  for (const s of sites) byKey.set(s.key, [...(byKey.get(s.key) ?? []), s]);
  for (const [key, actual] of tally) {
    const n = allowed.get(key) ?? 0;
    if (actual > n) {
      for (const s of byKey.get(key)!.slice(n)) violations.push({ file: s.file, line: s.line, problem: s.problem, snippet: s.snippet });
    }
  }
  return { violations, tally };
}

describe("author stamps on every entity, place and repository writer", () => {
  const allFiles = { ...routeFiles, ...libFiles, ...scriptFiles };

  it("every entity and place writer stamps the author columns or is on the allowlist", () => {
    const { violations } = scanForAuthorityStamps(allFiles, ALLOWLIST);
    const formatted = violations.map((v) => `  ${v.file}:${v.line}: [${v.problem}] ${v.snippet}`).join("\n");
    expect(
      violations,
      `Entity or place writes that do not stamp their author:\n${formatted}\n\n` +
        "Set createdBy on an insert (or go through app/lib/authority-create.server.ts) and updatedBy on an update " +
        "made for a person; a version move sets updatedAt alone. A machine write or a one-time script goes on ALLOWLIST with its reason.",
    ).toEqual([]);
  });

  it("no stale allowlist entries", () => {
    const { tally } = scanForAuthorityStamps(allFiles, ALLOWLIST);
    const stale = ALLOWLIST.filter((e) => (tally.get(e.key) ?? 0) < e.count).map((e) => `${e.key} (allowed ${e.count}, actual ${tally.get(e.key) ?? 0})`);
    expect(stale).toEqual([]);
  });
});

describe("scanner unit tests (synthetic fixtures)", () => {
  it("an update that writes a field without updatedBy is a violation", () => {
    expect(scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db.update(entities).set({ displayName: n, updatedAt: v }).where(w);\n}" }, []).violations).toHaveLength(1);
  });

  it("a version-only update is not a violation", () => {
    expect(scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db.update(entities).set({ updatedAt: v }).where(w);\n}" }, []).violations).toEqual([]);
    expect(
      scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db\n    .update(places)\n    .set({ updatedAt: nextVersionSql(places.updatedAt, now) })\n    .where(w);\n}" }, []).violations,
    ).toEqual([]);
  });

  it("a spread in the set is not a version-only update", () => {
    expect(scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db.update(places).set({ ...fields, updatedAt: v }).where(w);\n}" }, []).violations).toHaveLength(1);
  });

  it("an update that sets updatedBy, on its line or the lines before its where, is not a violation", () => {
    expect(
      scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db\n    .update(entities)\n    .set({\n      displayName: n,\n      updatedBy: user.id,\n    })\n    .where(w);\n}" }, []).violations,
    ).toEqual([]);
  });

  it("an update whose updatedBy is only in a conditional spread is a violation", () => {
    expect(
      scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db.update(entities).set({ ...fields, ...(stamped ? { updatedBy: u } : {}), updatedAt: v }).where(w);\n}" }, []).violations,
    ).toHaveLength(1);
  });

  it("an updatedBy in any spread element is not a stamp on every write", () => {
    const set = (body: string) => ({ "x.ts": `export function f(db) {\n  db.update(entities).set({ ${body}, updatedAt: v }).where(w);\n}` });
    for (const body of [
      "...(shouldStamp() ? { updatedBy: u } : {})",
      "...((a || b) ? { updatedBy: u } : {})",
      "...(c && { updatedBy: u })",
      "...(c ? { updatedBy: u } : { displayName: n })",
      "...c ? { updatedBy: u } : {}",
      "displayName: n, ...(c ?? { updatedBy: u })",
    ]) {
      expect(scanForAuthorityStamps(set(body), []).violations, body).toHaveLength(1);
    }
    expect(scanForAuthorityStamps(set("...(fields ?? {}), updatedBy: u"), []).violations).toEqual([]);
  });

  it("reads strings, templates and comments as text, not as code", () => {
    const set = (body: string) => ({ "x.ts": `export function f(db) {\n  db.update(entities).set({ ${body}, updatedAt: v }).where(w);\n}` });
    // Stamped: an escaped quote, a bracket in a nested template, an
    // apostrophe in a comment, and a literal "..." in a template.
    for (const body of [
      String.raw`...makeFields("a\"b"), updatedBy: u`,
      "...makeFields(`x ${`y)`} z`), updatedBy: u",
      "...fields, // don't\n    updatedBy: u",
      "displayName: `...${name}`, updatedBy: u",
      'displayName: "a\\\r\nb", updatedBy: u',
    ]) {
      expect(scanForAuthorityStamps(set(body), []).violations, body).toEqual([]);
    }
    // Not stamped: brackets and a comma in a comment do not end the spread.
    const hidden = "...(c ? { /* }), */ updatedBy: u } : {})";
    expect(scanForAuthorityStamps(set(hidden), []).violations, hidden).toHaveLength(1);
  });

  it("an insert without createdBy in scope is a violation", () => {
    expect(scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db.insert(places).values({ id, label });\n}" }, []).violations).toHaveLength(1);
    expect(scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  const v = { id, createdBy: u, updatedBy: u };\n  db.insert(places).values(v);\n}" }, []).violations).toEqual([]);
  });

  it("an insert in the create helper is not a violation", () => {
    expect(scanForAuthorityStamps({ [CREATE_HELPER]: "export function f(db) {\n  db.insert(entities).values(stamped);\n}" }, []).violations).toEqual([]);
  });

  it("a raw update is held to updated_by unless it sets only updated_at", () => {
    const files = {
      "a.ts": "const q = `UPDATE entities SET name_key = ${k} WHERE id = ${id}`;",
      "b.ts": "const q = `UPDATE entities SET updated_at = CASE WHEN updated_at >= ${now} THEN updated_at + 1 ELSE ${now} END WHERE id = ${id}`;",
      "c.ts": "const q = `UPDATE places SET legacy_ids = ${l}, updated_by = ${u} WHERE id = ${id}`;",
    };
    expect(scanForAuthorityStamps(files, []).violations.map((v) => v.file)).toEqual(["a.ts"]);
  });

  it("a repository update without updatedBy is a violation", () => {
    expect(
      scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db.update(repositories).set({ name: n, updatedAt: v }).where(w);\n}" }, []).violations,
    ).toHaveLength(1);
    expect(
      scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  db.update(repositories).set({ name: n, updatedBy: u, updatedAt: v }).where(w);\n}" }, []).violations,
    ).toEqual([]);
  });

  it("the repository export carries no author column", () => {
    const repo = {
      ...storedRowOf(schema.repositories, { id: "r-x", tenantId: "t", code: "X", name: "N", createdAt: 1, updatedAt: 1 }),
      createdBy: "user-who-made-it",
      updatedBy: "user-who-changed-it",
    } as unknown as Parameters<typeof buildRepositoryRecord>[0];
    const record = JSON.stringify(buildRepositoryRecord(repo, [], { descriptionCount: 0, rootDescriptions: [] }, null, null));
    expect(record).not.toMatch(/created_?by|updated_?by|user-who/i);
  });

  it("a comment does not register as a site", () => {
    expect(scanForAuthorityStamps({ "x.ts": "export function f(db) {\n  // db.update(entities).set({ displayName: n }).where(w);\n}" }, []).violations).toEqual([]);
  });
});

// @version v0.10.0
