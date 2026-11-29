/**
 * Test helper — run migration files
 *
 * This module deals with executing real files from `drizzle/` against
 * the test D1 database, so a migration's SQL is tested under the same
 * engine and the same defensive mode it will meet in production rather
 * than through the hand-built schema in `db.ts`. It reads the files as
 * raw text at build time.
 *
 *   `migrationStatements(name)`  the statements of one file: whole-line
 *                        comments removed, split on Drizzle's
 *                        `--> statement-breakpoint` marker. A file
 *                        written without the marker gives one chunk,
 *                        which can hold several statements.
 *   `runMigrationFile(name)`  runs those statements one `.run()` at a
 *                        time, each committed on its own, so it cannot
 *                        show what a failure part-way through does.
 *   `splitSql(sql)`      the statements of a file, split on the `;` that
 *                        ends each, outside quotes and comments. A
 *                        trigger's body stays whole: its BEGIN, CASE and
 *                        END are counted, so a `;` inside it does not
 *                        split it.
 *   `migrationBatch(name, extra)`  a file's statements by `splitSql`,
 *                        with `extra` after them, for `env.DB.batch`,
 *                        which runs them in one transaction: all of them
 *                        or none, as `wrangler d1 migrations apply`
 *                        applies a file.
 *   `migrationNames()`   every migration file name in `drizzle/`, in
 *                        order.
 *
 * @version v0.10.0
 */
import { env } from "cloudflare:test";

const FILES = import.meta.glob("../../drizzle/*.sql", {
  query: "?raw",
  eager: true,
  import: "default",
}) as Record<string, string>;

function fileText(name: string): string {
  const key = Object.keys(FILES).find((k) => k.endsWith(`/${name}`));
  if (!key) throw new Error(`No migration file named ${name}`);
  return FILES[key];
}

export function migrationNames(): string[] {
  return Object.keys(FILES)
    .map((k) => k.slice(k.lastIndexOf("/") + 1))
    .filter((n) => /^\d{4}_.*\.sql$/.test(n))
    .sort();
}

export function migrationStatements(name: string): string[] {
  return fileText(name)
    .split("--> statement-breakpoint")
    .map((chunk) =>
      chunk
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((s) => s.length > 0);
}

export async function runMigrationFile(name: string): Promise<void> {
  for (const statement of migrationStatements(name)) {
    await env.DB.prepare(statement).run();
  }
}

const TRIGGER_START = /^\s*CREATE\s+(TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i;

/** The statements of `sql`, each without its closing `;` (module header). */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let depth = 0;
  let i = 0;
  const push = () => {
    const s = current.trim();
    if (s.length > 0) out.push(s);
    current = "";
    depth = 0;
  };
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end + 1;
      current += "\n";
      continue;
    }
    if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      current += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) break;
        else j += 1;
      }
      current += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c) && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]))) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))![0];
      if (TRIGGER_START.test(`${current}${word} `)) {
        const w = word.toUpperCase();
        if (w === "BEGIN" || w === "CASE") depth += 1;
        else if (w === "END") depth -= 1;
      }
      current += word;
      i += word.length;
      continue;
    }
    if (c === ";" && depth === 0) {
      push();
      i += 1;
      continue;
    }
    current += c;
    i += 1;
  }
  push();
  return out;
}

/** A file's statements, with `extra` after them, as one `env.DB.batch` takes them. */
export function migrationBatch(name: string, extra: string[] = []): D1PreparedStatement[] {
  return [...splitSql(fileText(name)), ...extra].map((s) => env.DB.prepare(s));
}

// @version v0.10.0
