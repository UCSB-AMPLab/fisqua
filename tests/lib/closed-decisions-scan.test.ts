/**
 * Tests — nothing in the app writes to the closed table of decisions
 *
 * Every pending decision is a task, and `pending_decisions` is kept
 * unread. This suite scans the source of the app, the Workers and the
 * command-line scripts (tests excluded) and pins that no line outside a
 * comment names the table, in SQL or through the schema's
 * `pendingDecisions`. The one file that may is `app/db/schema.ts`, which
 * defines it. The database refuses the writes too: a trigger on the
 * table (`tests/schema/decisions-to-tasks-migration.test.ts`).
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";

const SOURCES = import.meta.glob(
  ["../../app/**/*.{ts,tsx}", "../../workers/**/*.ts", "../../scripts/**/*.{ts,mjs,js,sql,sh,py}", "!../../**/*.test.{ts,tsx}"],
  { query: "?raw", eager: true, import: "default" },
) as Record<string, string>;

const NAMES_IT = /\bpending_decisions\b|\bpendingDecisions\b/;
const COMMENT = /^\s*(\/\/|\/?\*|#|--)/;

function namesTheTable(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([file]) => !file.endsWith("/app/db/schema.ts"))
    .flatMap(([file, text]) => text.split("\n").flatMap((line, i) => (NAMES_IT.test(line) && !COMMENT.test(line) ? [`${file}:${i + 1}`] : [])));
}

describe("the closed table of decisions", () => {
  it("is named by no code of the app, the Workers or the scripts", () => {
    const files = Object.keys(SOURCES);
    for (const part of ["/app/", "/workers/", "/scripts/"]) expect(files.some((f) => f.includes(part))).toBe(true);
    expect(namesTheTable(SOURCES)).toEqual([]);
  });

  it("would be found in SQL and in a Drizzle write, and not in a comment", () => {
    const found = namesTheTable({
      "a.ts": 'await db.insert(pendingDecisions).values(row);\n// pending_decisions is closed\nconst sql = "UPDATE pending_decisions SET status = 1";',
    });
    expect(found).toEqual(["a.ts:1", "a.ts:3"]);
  });
});

// @version v0.12.0
