/**
 * Tests — no app code reads a project membership as cataloguer or reviewer
 *
 * A project membership row is `lead` or `member`. A gate that still
 * compares a row's role with `"cataloguer"` or `"reviewer"` denies
 * every non-lead member without a word, and a write that stores one
 * puts back a role no gate reads. This suite scans every source file
 * under `app/` (tests and locale bundles excluded) for both, with
 * `scanProjectRoleLiterals`:
 *
 *   - `.role ===` or `.role !==` against `"cataloguer"` or `"reviewer"`;
 *   - `role: "cataloguer"` or `role: "reviewer"` within six lines of a
 *     `projectMembers` or `project_members` reference.
 *
 * `app/lib/workflow.ts` and `app/lib/people.ts` are left out: they name
 * workflow roles, not rows.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";

const SOURCES = import.meta.glob(["../../app/**/*.{ts,tsx}", "!../../app/**/*.test.{ts,tsx}", "!../../app/locales/**"], {
  query: "?raw",
  eager: true,
  import: "default",
}) as Record<string, string>;

const EXCLUDED = [/\/app\/lib\/workflow\.ts$/, /\/app\/lib\/people\.ts$/, /\/app\/locales\//];

const COMPARISON = /\.role\s*[!=]==\s*["'](cataloguer|reviewer)["']|["'](cataloguer|reviewer)["']\s*[!=]==\s*[\w.]*\.role\b/;
const WRITE = /\brole:\s*["'](cataloguer|reviewer)["']/;
const TABLE = /projectMembers|project_members/;

function scanProjectRoleLiterals(files: Record<string, string>): Array<{ file: string; line: number; snippet: string }> {
  const hits: Array<{ file: string; line: number; snippet: string }> = [];
  for (const [file, text] of Object.entries(files)) {
    if (EXCLUDED.some((re) => re.test(file))) continue;
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (COMPARISON.test(line)) hits.push({ file, line: i + 1, snippet: line.trim() });
      else if (WRITE.test(line)) {
        const near = lines.slice(Math.max(0, i - 6), i + 7).join("\n");
        if (TABLE.test(near)) hits.push({ file, line: i + 1, snippet: line.trim() });
      }
    });
  }
  return hits;
}

describe("project role literals", () => {
  it("no app file compares a membership role to 'cataloguer' or 'reviewer', or writes one", () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(100);
    expect(scanProjectRoleLiterals(SOURCES)).toEqual([]);
  });

  it("the scanner flags m.role === \"reviewer\" and role: \"cataloguer\" in a projectMembers insert", () => {
    expect(scanProjectRoleLiterals({ "x.ts": `rows.filter((m) => m.role === "reviewer")` })).toHaveLength(1);
    expect(
      scanProjectRoleLiterals({
        "y.ts": `await db.insert(projectMembers).values({\n  id,\n  role: "cataloguer",\n});`,
      }),
    ).toHaveLength(1);
    expect(scanProjectRoleLiterals({ "z.ts": `const view = { role: "reviewer" };` })).toEqual([]);
    expect(scanProjectRoleLiterals({ "/app/lib/workflow.ts": `if (m.role === "reviewer") {}` })).toEqual([]);
  });
});

// @version v0.12.0
