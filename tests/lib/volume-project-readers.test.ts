/**
 * Tests — no new reader of volumes.project_id
 *
 * This suite is the guard that keeps `volumes.project_id` on its way out.
 * Since migration 0139 a project holds a volume through `project_volumes`,
 * and `volumes.project_id` only names the volume's first holding project
 * until a later release drops the column. Every statement that asked
 * which project a volume is in asks the join instead, except the few
 * allowlisted here, each with its reason.
 *
 * `scanForVolumeProjectReads` is pure, in the shape of
 * `journal-coverage.test.ts`: it takes source files as raw strings and
 * counts, per file and outside comments, `volumes.projectId` (or `volumesTable.projectId`),
 * a `projectId` key written by `insert(volumes).values({ … })` or
 * `update(volumes).set({ … })`, and each string or template literal of
 * raw SQL that names `volumes` as a table (after FROM, JOIN, UPDATE or
 * INTO) together with `project_id`. A file over its allowlisted count is
 * a violation; an allowlist entry above its file's count is stale. The
 * scan reads `app/**` and `scripts/**` (`.ts` and `.tsx`, tests left
 * out) through `import.meta.glob`, since the workers pool has no
 * `node:fs`.
 *
 * The release that drops `volumes.project_id` needs this allowlist to
 * hold only the first two entries, which it removes with the column.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";

interface AllowlistEntry {
  key: string;
  count: number;
  reason: string;
}

const ALLOWLIST: ReadonlyArray<AllowlistEntry> = [
  { key: "app/lib/volumes.server.ts", count: 1, reason: "the insert writes the volume's first holding project" },
  { key: "app/lib/project-volumes.server.ts", count: 4, reason: "composeRepointHome and composeRepointHomes move the first holding project when it lets the volume go" },
  ...[
    ["app/routes/_auth.dashboard.tsx", 7],
    ["app/routes/_auth.proyectos.tsx", 3],
    ["app/routes/_auth.users.$userId.activity.tsx", 2],
  ].map(([key, count]) => ({
    key: key as string,
    count: count as number,
    reason: "links an assigned volume to its first project; it stays until volume assignment moves onto tasks",
  })),
];

const COLUMN = /\bvolumes(?:Table)?\.projectId\b/g;
const WRITTEN_KEY = /\b(?:insert\(\s*volumes(?:Table)?\s*\)\s*\.values|update\(\s*volumes(?:Table)?\s*\)\s*\.set)\(\s*\{[^}]*?\bprojectId\b/g;
const LITERAL = /`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
const SQL_OVER_VOLUMES = /\b(?:from|join|update|into)\s+volumes\b/i;
const PROJECT_ID = /\bproject_id\b/;

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

function scanForVolumeProjectReads(
  files: Record<string, string>,
  allowlist: ReadonlyArray<AllowlistEntry>,
): { violations: Array<{ file: string; line: number; snippet: string }>; tally: Map<string, number> } {
  const tally = new Map<string, number>();
  const found: Array<{ file: string; line: number; snippet: string }> = [];
  for (const [file, source] of Object.entries(files)) {
    // Comments are prose, not readers: blank block comments and whole-line
    // `//` comments, keeping their newlines so line numbers hold.
    const text = source
      .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
      .replace(/^[ \t]*\/\/.*$/gm, (c) => " ".repeat(c.length));
    const hits: Array<{ index: number; snippet: string }> = [];
    for (const m of text.matchAll(COLUMN)) hits.push({ index: m.index!, snippet: m[0] });
    for (const m of text.matchAll(WRITTEN_KEY)) hits.push({ index: m.index!, snippet: m[0].replace(/\s+/g, " ").slice(0, 120) });
    for (const m of text.matchAll(LITERAL)) {
      if (SQL_OVER_VOLUMES.test(m[0]) && PROJECT_ID.test(m[0])) hits.push({ index: m.index!, snippet: m[0].replace(/\s+/g, " ").slice(0, 120) });
    }
    if (hits.length === 0) continue;
    tally.set(file, hits.length);
    const allowed = allowlist.find((a) => a.key === file)?.count ?? 0;
    if (hits.length > allowed) {
      for (const h of hits.sort((a, b) => a.index - b.index)) found.push({ file, line: lineOf(text, h.index), snippet: h.snippet });
    }
  }
  return { violations: found, tally };
}

const raw = {
  ...import.meta.glob(["../../app/**/*.{ts,tsx}", "!../../app/**/*.test.{ts,tsx}"], { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob(["../../scripts/**/*.{ts,tsx}", "!../../scripts/**/*.test.{ts,tsx}"], { query: "?raw", import: "default", eager: true }),
} as Record<string, string>;
const allFiles = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.replace(/^\.\.\/\.\.\//, ""), v]));

describe("readers of volumes.project_id", () => {
  it("scans the app and the scripts", () => {
    expect(Object.keys(allFiles)).toContain("app/lib/volumes.server.ts");
    expect(Object.keys(allFiles).some((k) => k.startsWith("scripts/"))).toBe(true);
  });

  it("every reader of volumes.project_id is on the allowlist", () => {
    expect(scanForVolumeProjectReads(allFiles, ALLOWLIST).violations).toEqual([]);
  });

  it("no stale allowlist entries", () => {
    const { tally } = scanForVolumeProjectReads(allFiles, ALLOWLIST);
    const stale = ALLOWLIST.filter((a) => (tally.get(a.key) ?? 0) < a.count).map((a) => `${a.key}: ${tally.get(a.key) ?? 0} of ${a.count}`);
    expect(stale).toEqual([]);
  });

  it("a new eq(volumes.projectId, x) is a violation", () => {
    expect(scanForVolumeProjectReads({ "x.ts": "db.select().from(volumes).where(eq(volumes.projectId, p));" }, []).violations).toHaveLength(1);
  });

  it("a projectId written into volumes is counted", () => {
    expect(scanForVolumeProjectReads({ "x.ts": "db.insert(volumes).values({ id, projectId, name });" }, []).violations).toHaveLength(1);
    expect(scanForVolumeProjectReads({ "x.ts": "db.update(volumes).set({ projectId: p });" }, []).violations).toHaveLength(1);
  });

  it("raw SQL naming project_id over volumes is a violation", () => {
    expect(scanForVolumeProjectReads({ "x.ts": 'db.prepare("SELECT project_id FROM volumes WHERE id = ?")' }, []).violations).toHaveLength(1);
    expect(scanForVolumeProjectReads({ "x.ts": "sql`SELECT v.id FROM volumes v WHERE v.project_id = ${p}`" }, []).violations).toHaveLength(1);
  });

  it("raw SQL over project_volumes or pipeline_volumes is not", () => {
    const text = "sql`SELECT pv.project_id FROM project_volumes pv` + sql`SELECT project_id FROM pipeline_volumes`";
    expect(scanForVolumeProjectReads({ "x.ts": text }, []).violations).toEqual([]);
  });

  it("a comment naming the column is not a reader", () => {
    expect(scanForVolumeProjectReads({ "x.ts": "// `volumes.projectId` is the first holder\n/* volumes.projectId */" }, []).violations).toEqual([]);
  });

  it("an allowlisted file within its count is not a violation", () => {
    const files = { "a.ts": "eq(volumes.projectId, p)" };
    expect(scanForVolumeProjectReads(files, [{ key: "a.ts", count: 1, reason: "test" }]).violations).toEqual([]);
  });
});

// @version v0.10.0
