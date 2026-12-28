/**
 * Scripts — finding what refers to an image set
 *
 * This module deals with one question: which image sets of a workspace
 * are named anywhere in the database or in a stored file. An image set is
 * the folder of a processed volume's tiles, `{slug}/{root}/` in the tiles
 * bucket, with the volume's page text in `{slug}/ocr/{root}/`. Every
 * address and every key of an image, a canvas crop or a page's text in
 * the set has one of those two folders in it, whatever the host, so the
 * search looks for the folder and not for a whole address.
 *
 * A folder matches only as a whole path segment: `X` is not found in
 * `X--r2`. A dot after it can be the end of a sentence, so `X.1` counts
 * as naming `X` too.
 *
 * Escapes. An address can be written with percent escapes, with the
 * Unicode escapes of JSON or with `\/`, and any of these again inside
 * another JSON text. A path can also have backslashes for slashes, and
 * `/./`. `readingOf` undoes all of these for both searches. It does not
 * resolve a step up (`/../`), since what a browser makes of one depends on
 * how the rest of the path is written. A text that has one, at any round
 * of escapes, and also names the workspace's slug may name any folder. So
 * may a text that still changes after `ROUNDS`. Such a row is given in
 * `unread`, with its table and rowid, and the caller must take it as a
 * check that was not made. SQL cannot do this, so the search of the
 * database only tells which rows have something to undo, or a NUL, where
 * SQLite's text functions stop (`escapedSql`), and those are read here.
 * Every row asked for has to come back: a missing answer stops the
 * search.
 *
 * The database. `referenceTables` gives the tables searched, from the
 * Drizzle schema: every table but those in `NOT_SEARCHED`, and in each
 * one every text column that is not its key, a reference to another row
 * or one of a fixed list of values. A table or column added later is
 * therefore searched without a change here. The search is not limited to
 * the workspace, since another one can catalogue a volume from this one's
 * published manifest. `databaseReferences` reads each table in ranges of
 * rowids, several ranges to a statement up to `ROWS_PER_STATEMENT`, so no
 * statement scans more than that; a table with long texts counts each
 * row as several (`ROW_WEIGHT`). No statement is longer than
 * `STATEMENT_BYTES`, under D1's limit of 100 KB: the folders are divided
 * between searches when there are many. The last range of a table has no
 * upper end, so a row added during the search is not missed.
 * `WRITTEN_WHILE_RUNNING` names the tables where the application writes
 * new references, for the short search just before a deletion.
 *
 * Files. `rootsOfFile` reads a file in pieces, so one of 100 MB is never
 * held whole, and gives every folder it names under the workspace's slug.
 * A gzip file is decompressed. A file that is not UTF-8 text, or that may
 * name any folder, gives null, and the caller must take that as a check that
 * was not made.
 *
 * @version v0.12.0
 */
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schema from "../../../app/db/schema";
import { escapeSql } from "../sql";
import type { RowReader } from "../qc-decisions";

/** The tables left out, and why. */
export const NOT_SEARCHED: Record<string, string> = {
  // The record of the sets themselves. The command reads these three on its own terms.
  pipeline_publications: "names the sets it replaced",
  pipeline_run_volumes: "names the set each run made",
  pipeline_volumes: "names its current set, and the prefix of its captures",
  pipeline_image_set_deletions: "names the sets deleted",
  // Keys of the masters, previews and preserved objects, in other buckets, under the same `{slug}/{code}/`.
  pipeline_runs: "a run's own record",
  pipeline_run_chunks: "a run's own record",
  pipeline_volume_pages: "keys of the masters bucket",
  capture_images: "keys of the masters bucket",
  capture_calibration_shots: "keys of the masters bucket",
  capture_deliveries: "keys of the masters bucket",
  capture_review_runs: "keys of the review-tiles bucket",
  capture_preview_cleanups: "keys of the review-tiles bucket",
  preservation_objects: "preserved objects",
  preservation_versions: "preserved objects",
  preservation_copies: "preserved objects",
  preservation_events: "preserved objects",
  preservation_intake_runs: "preserved objects",
  preservation_volume_holders: "preserved objects",
  preservation_copy_retry_requests: "preserved objects",
  preservation_hold: "preserved objects",
  // Sign-in and keys.
  magic_links: "sign-in tokens",
  oauth_handoffs: "sign-in tokens",
  impersonation_handoffs: "sign-in tokens",
  project_invites: "sign-in tokens",
  capture_scanner_keys: "sealed keys",
  capture_pairing_codes: "digests of codes",
};

export interface ReferenceTable {
  table: string;
  columns: string[];
}

/** Every table searched, with the columns searched in it (module header). */
export function referenceTables(): ReferenceTable[] {
  const out: ReferenceTable[] = [];
  for (const value of Object.values(schema)) {
    if (!is(value, SQLiteTable)) continue;
    const config = getTableConfig(value);
    if (config.name in NOT_SEARCHED) continue;
    const foreign = new Set(config.foreignKeys.flatMap((k) => k.reference().columns.map((c) => c.name)));
    const columns = config.columns
      .filter((c) => c.getSQLType() === "text" && !c.primary && !foreign.has(c.name) && !(c.enumValues && c.enumValues.length > 0))
      .map((c) => c.name);
    if (columns.length > 0) out.push({ table: config.name, columns });
  }
  return out.sort((a, b) => (a.table < b.table ? -1 : 1));
}

/** The two folders of an image set, without their closing slash. */
export const foldersOf = (slug: string, root: string): [tiles: string, text: string] => [`${slug}/${root}`, `${slug}/ocr/${root}`];

/** The tables searched again just before a deletion (module header). */
export const WRITTEN_WHILE_RUNNING = [
  "query_tasks", "tasks", "task_events", "proposal_tasks", "pending_manifests", "volumes", "volume_pages", "descriptions",
  "pipeline_page_checks", "pipeline_page_answers", "volume_page_changes", "ocr_pages", "ocr_pages_staging", "entries", "comments", "drafts", "repositories",
];

/** Most rounds of escapes undone in one text. */
const ROUNDS = 20;
const charOf = (_: string, hex: string) => String.fromCharCode(parseInt(hex, 16));
/** One layer of JSON escapes undone; a JSON text inside another has one more, with its backslashes doubled. */
const outOfJson = (text: string) =>
  text.replace(/\\(?:u00([0-7][0-9a-f])|([\\/"]))/gi, (all, hex: string | undefined, sign: string) => (hex ? charOf(all, hex) : sign));
const outOfPercent = (text: string) => text.replace(/%([0-7][0-9a-f])/gi, charOf);

/** The text after each round of escapes undone, the text itself first; null when it still changes after `ROUNDS`. */
function rounds(text: string): string[] | null {
  const out = [text];
  while (out.length <= ROUNDS) {
    const now = out[out.length - 1];
    // JSON first and by itself: an address has its percent escapes only once it is out of the JSON.
    const plain = outOfJson(now);
    const next = plain !== now ? plain : outOfPercent(now);
    if (next === now) return out;
    out.push(next);
  }
  return null;
}

/** A step up in a path: two dots, plain or percent-encoded, between slashes or backslashes. */
const STEP_UP = /[\\/](?:\.|%2e){2}[\\/]/i;

/** What a text, or a piece of one, says of the folders under the slug. */
interface Reading {
  /** Every folder named. */
  roots: string[];
  /** It has a step up in a path. */
  stepUp: boolean;
  /** It names the slug's own folder. */
  slug: boolean;
}

/** Backslashes read as slashes and single dots left out, as a browser reads a path. */
const asPath = (text: string) => text.replace(/\\+\/?/g, "/").replace(/(?:\/\.)+(?=\/)/g, "");

/**
 * A text read for both searches (module header); null when its escapes
 * cannot be undone. The names are read in the decoded text, and in each
 * stage of the decoding taken as a path and decoded in turn: a browser
 * meets the backslashes of an address before its escapes, and a JSON text
 * the other way around. A step up counts at any stage.
 */
export function readingOf(slug: string, text: string): Reading | null {
  const stages = rounds(text);
  if (stages === null) return null;
  const decoded = new Set([stages[stages.length - 1]]);
  const all = new Set(stages);
  for (const path of new Set(stages.map(asPath))) {
    const again = rounds(path);
    if (again === null) return null;
    decoded.add(asPath(again[again.length - 1]));
    for (const one of again) all.add(one);
  }
  const reading: Reading = { roots: [], stepUp: false, slug: false };
  for (const one of all) {
    reading.stepUp ||= STEP_UP.test(one);
    reading.slug ||= one.includes(`${slug}/`) || one.includes(`${slug}\\`);
  }
  for (const one of decoded) {
    // The lookahead finds a name that begins inside another.
    for (const [, name] of one.matchAll(new RegExp(`(?=${slug}/(?:ocr/)?([a-z0-9][a-z0-9._-]*))`, "g"))) {
      reading.roots.push(name);
      for (let dot = name.indexOf("."); dot >= 0; dot = name.indexOf(".", dot + 1)) reading.roots.push(name.slice(0, dot));
    }
  }
  return reading;
}

/**
 * Rows one statement scans, a row of a table with long texts counted by
 * its weight. Other requests wait while one runs, about a second for the
 * longest texts.
 */
export const ROWS_PER_STATEMENT = 5_000;
/** The longest statement; D1 refuses one of 100 KB. */
export const STATEMENT_BYTES = 95_000;
/** The part of it the folders take. */
const FOLDER_BYTES = 40_000;
/** Subqueries in one statement. */
const RANGES_PER_STATEMENT = 20;
const ROW_WEIGHT: Record<string, number> = {
  pending_manifests: 40, ocr_pages: 5, ocr_pages_staging: 5, drafts: 5, query_tasks: 5, descriptions: 2,
};
/** Rows with escapes read in one statement, and the characters they may add up to. */
const ESCAPED_ROWS = 200;
const ESCAPED_CHARACTERS = 1_000_000;

const quoted = (name: string) => `"${name}"`;

/** The columns as one text, each closed by a line break; grouped, since D1 limits how deep an expression goes. */
function rowText(columns: string[]): string {
  const groups: string[] = [];
  for (let i = 0; i < columns.length; i += 8) {
    groups.push(`(${columns.slice(i, i + 8).map((c) => `IFNULL(${quoted(c)}, '') || char(10)`).join(" || ")})`);
  }
  return groups.join(" || ");
}

/**
 * SQL true for a text `readingOf` may read otherwise than it stands: one
 * with an escape, a dot segment, a backslash where a slash of the
 * folder or of a dot segment goes, or a NUL.
 */
function escapedSql(slug: string): string {
  const parts = ["\\/", "/./", "/../", "\\.", "/.\\", "/..\\", `${slug}\\`, `${slug}/ocr\\`];
  return (
    `(t GLOB '*%[0-7][0-9A-Fa-f]*' OR t GLOB '*\\[uU]00[0-7]*' OR instr(t, char(0)) > 0 OR ` +
    `${parts.map((p) => `instr(t, ${escapeSql(p)}) > 0`).join(" OR ")})`
  );
}

/** The characters that can go on a folder's name, but the dot (module header). */
const NAME_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789_-";

interface Range extends ReferenceTable {
  /** Null on a table's first range: a rowid can be zero or less. */
  after: number | null;
  /** Null on a table's last range. */
  upTo: number | null;
  weight: number;
}

function rangesOf(table: ReferenceTable, lastRow: number): Range[] {
  const weight = ROW_WEIGHT[table.table] ?? 1;
  const size = Math.floor(ROWS_PER_STATEMENT / weight);
  const out: Range[] = [];
  for (let after = 0; ; after += size) {
    const last = after + size >= lastRow;
    out.push({ ...table, after: after === 0 ? null : after, upTo: last ? null : after + size, weight: (last ? Math.max(lastRow - after, 1) : size) * weight });
    if (last) return out;
  }
}

/**
 * One range's search: `[hits, escaped]`, the rows without escapes that
 * name each root, and the id and bytes of the rows with escapes. A
 * folder is named whole when it occurs more often than it does with one
 * more character of a name after it, or when a slash follows it: two
 * occurrences that overlap count once, and the first then has a slash.
 */
function searchOf(slug: string, r: Range): string {
  const rows = [...(r.after === null ? [] : [`rowid > ${r.after}`]), ...(r.upTo === null ? [] : [`rowid <= ${r.upTo}`])].join(" AND ") || "1";
  const escaped = escapedSql(slug);
  const times = (what: string) => `(length(x.t) - length(replace(x.t, ${what}, ''))) / length(${what})`;
  return (
    `(WITH x AS MATERIALIZED (SELECT id, t, ${escaped} AS escaped FROM (SELECT rowid AS id, ${rowText(r.columns)} AS t FROM ${quoted(r.table)} WHERE ${rows}) ` +
    `WHERE instr(t, ${escapeSql(`${slug}/`)}) > 0 OR ${escaped}) ` +
    `SELECT json_array(json((SELECT json_group_array(json_array(root, n)) FROM (SELECT f.root AS root, COUNT(DISTINCT x.id) AS n FROM x JOIN folders f ` +
    `ON NOT x.escaped AND instr(x.t, f.folder) > 0 AND (instr(x.t, f.folder || '/') > 0 OR ${times("f.folder")} > (SELECT SUM(${times("(f.folder || c.c)")}) FROM characters c)) GROUP BY f.root))), ` +
    `json((SELECT json_group_array(json_array(id, length(CAST(t AS BLOB)))) FROM x WHERE escaped))))`
  );
}

/** Ranges put together until a statement is full, by the rows it scans or by its length. */
function statementsOf(slug: string, roots: string[], ranges: Range[]): Array<{ sql: string; ranges: Range[] }> {
  const start =
    `WITH roots AS (SELECT value AS root FROM json_each(${escapeSql(JSON.stringify(roots))})), ` +
    `folders AS MATERIALIZED (SELECT root, ${escapeSql(`${slug}/`)} || root AS folder FROM roots UNION ALL SELECT root, ${escapeSql(`${slug}/ocr/`)} || root FROM roots), ` +
    `characters AS MATERIALIZED (SELECT value AS c FROM json_each(${escapeSql(JSON.stringify([...NAME_CHARACTERS]))})) SELECT `;
  const out: Array<{ sql: string; ranges: Range[]; weight: number }> = [];
  for (const range of ranges) {
    const search = searchOf(slug, range);
    const now = out.at(-1);
    if (
      now && now.ranges.length < RANGES_PER_STATEMENT && now.weight + range.weight <= ROWS_PER_STATEMENT &&
      Buffer.byteLength(now.sql) + Buffer.byteLength(search) + 20 <= STATEMENT_BYTES
    ) {
      now.sql += `, ${search} AS r${now.ranges.length}`;
      now.ranges.push(range);
      now.weight += range.weight;
    } else out.push({ sql: `${start}${search} AS r0`, ranges: [range], weight: range.weight });
  }
  return out;
}

/** The roots in groups whose list stays under `FOLDER_BYTES`. */
function groupsOf(roots: string[]): string[][] {
  const out: string[][] = [];
  let bytes = 0;
  for (const root of roots) {
    const size = Buffer.byteLength(JSON.stringify(root)) + 1;
    if (out.length === 0 || bytes + size > FOLDER_BYTES) {
      out.push([]);
      bytes = 0;
    }
    out[out.length - 1].push(root);
    bytes += size;
  }
  return out;
}

export interface DatabaseReferences {
  /** For each root named, the tables that name it and in how many rows. */
  found: Map<string, Map<string, number>>;
  /** The rows that may name any root (module header). */
  unread: string[];
}

/** Searches the tables for the roots. */
export async function databaseReferences(
  rows: RowReader,
  slug: string,
  roots: string[],
  tables: ReferenceTable[] = referenceTables(),
): Promise<DatabaseReferences> {
  const found = new Map<string, Map<string, number>>();
  const unread: string[] = [];
  const add = (root: string, table: string, n: number) => {
    const of = found.get(root) ?? new Map<string, number>();
    of.set(table, (of.get(table) ?? 0) + n);
    found.set(root, of);
  };
  if (roots.length === 0) return { found, unread };
  const last = new Map<string, number>();
  for (let i = 0; i < tables.length; i += 50) {
    const some = tables.slice(i, i + 50);
    const [row] = await rows(`SELECT ${some.map((t, n) => `IFNULL((SELECT MAX(rowid) FROM ${quoted(t.table)}), 0) AS m${n}`).join(", ")}`);
    some.forEach((t, n) => {
      const size = row?.[`m${n}`];
      if (typeof size !== "number") throw new Error(`The size of ${t.table} could not be read`);
      last.set(t.table, size);
    });
  }
  const ranges = tables.flatMap((t) => rangesOf(t, last.get(t.table) as number));
  for (const [g, group] of groupsOf(roots).entries()) {
    for (const statement of statementsOf(slug, group, ranges)) {
      const [row] = await rows(statement.sql);
      for (const [i, range] of statement.ranges.entries()) {
        const answer = row?.[`r${i}`];
        // An answer that is not a list is not "nothing found".
        if (typeof answer !== "string") throw new Error(`The search of ${range.table} gave no answer`);
        const [hits, escaped] = JSON.parse(answer) as [Array<[string, number]>, Array<[number, number]>];
        if (!Array.isArray(hits) || !Array.isArray(escaped)) throw new Error(`The search of ${range.table} gave no answer`);
        for (const [root, n] of hits) add(root, range.table, Number(n));
        // The rows with escapes are read once, for every root.
        if (g === 0) await readEscaped(rows, slug, range, escaped, roots, (root) => add(root, range.table, 1), unread);
      }
    }
  }
  return { found, unread };
}

async function readEscaped(rows: RowReader, slug: string, table: ReferenceTable, escaped: Array<[number, number]>, roots: string[], named: (root: string) => void, unread: string[]) {
  let ids: number[] = [];
  let characters = 0;
  const read = async () => {
    if (ids.length === 0) return;
    // A text with a NUL is read as hexadecimal, since not every reader goes past it.
    const answer = await rows(
      `SELECT id, CASE WHEN instr(t, char(0)) > 0 THEN 'x' || hex(t) ELSE 't' || t END AS t ` +
        `FROM (SELECT rowid AS id, ${rowText(table.columns)} AS t FROM ${quoted(table.table)} WHERE rowid IN (${ids.join(", ")}))`,
    );
    const texts = new Map(answer.map((r) => [Number(r.id), r.t]));
    for (const id of ids) {
      const text = texts.get(id);
      // A row deleted meanwhile looks the same as one left out of the answer.
      if (typeof text !== "string" || text === "") throw new Error(`The row ${id} of ${table.table} could not be read again; run the command again`);
      const reading = readingOf(slug, text[0] === "x" ? Buffer.from(text.slice(1), "hex").toString("utf8") : text.slice(1));
      if (reading === null || (reading.stepUp && reading.slug)) unread.push(`row ${id} of ${table.table}`);
      const inRow = new Set(reading?.roots);
      for (const root of roots) if (inRow.has(root)) named(root);
    }
    ids = [];
    characters = 0;
  };
  for (const [id, length] of escaped) {
    if (ids.length >= ESCAPED_ROWS || (ids.length > 0 && characters + Number(length) > ESCAPED_CHARACTERS)) await read();
    ids.push(Number(id));
    characters += Number(length);
  }
  await read();
}

/** The longest text without a quote or a line break that is still taken as text. */
const LONGEST_RUN = 8_000_000;
/** Characters looked at together. */
const PIECE = 1_000_000;

/** A file that is not text, or that may name any folder. */
class Unreadable extends Error {}

/** Collects the roots a text names, the text taken in pieces and cut only where no address can go on. */
class RootFinder {
  readonly roots = new Set<string>();
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private rest = "";
  private stepUp = false;
  private named = false;

  constructor(private readonly slug: string) {}

  add(bytes?: Uint8Array): void {
    let text: string;
    try {
      text = bytes ? this.decoder.decode(bytes, { stream: true }) : this.decoder.decode();
    } catch {
      throw new Unreadable();
    }
    // No text holds these; compressed data and UTF-16 do.
    if (/[\u0000-\u0008\u000e-\u001f]/.test(text)) throw new Unreadable();
    this.rest += text;
    if (bytes && this.rest.length < PIECE) return;
    let cut = this.rest.length;
    if (bytes) {
      while (cut > 0 && !/["\n\r]/.test(this.rest[cut - 1])) cut -= 1;
      if (cut === 0 && this.rest.length > LONGEST_RUN) throw new Unreadable();
    }
    const reading = readingOf(this.slug, this.rest.slice(0, cut));
    // Of the whole file: a cut can fall inside a path that has a quote.
    this.stepUp ||= reading?.stepUp ?? false;
    this.named ||= reading?.slug ?? false;
    if (reading === null || (this.stepUp && this.named)) throw new Unreadable();
    for (const root of reading.roots) this.roots.add(root);
    this.rest = this.rest.slice(cut);
  }
}

/** Every folder a file names under the slug, or null when the file cannot be read as text (module header). */
export async function rootsOfFile(slug: string, body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<Set<string> | null> {
  const finder = new RootFinder(slug);
  const pieces = (async function* () {
    // The first two bytes tell a gzip file, so they are given together.
    let first: Uint8Array | null = new Uint8Array();
    for await (const piece of body) {
      if (first === null) yield piece;
      else {
        first = Buffer.concat([first, piece]);
        if (first.length >= 2) {
          yield first;
          first = null;
        }
      }
    }
    if (first !== null && first.length > 0) yield first;
  })();
  const read = async (source: AsyncIterable<Uint8Array>) => {
    for await (const piece of source) finder.add(piece);
    finder.add();
  };
  try {
    const start = await pieces.next();
    if (start.done) return finder.roots;
    const all = (async function* () {
      yield start.value;
      yield* pieces;
    })();
    if (start.value[0] === 0x1f && start.value[1] === 0x8b) await pipeline(Readable.from(all), createGunzip(), read);
    else await read(all);
    return finder.roots;
  } catch (err) {
    // A failure of the network is not one of the file, and is thrown.
    if (err instanceof Unreadable || String((err as { code?: unknown }).code).startsWith("Z_")) return null;
    throw err;
  }
}

// @version v0.12.0
