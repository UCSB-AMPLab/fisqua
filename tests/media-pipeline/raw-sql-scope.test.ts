/**
 * Tests — media pipeline raw SQL tenant scope
 *
 * This suite covers, for the media pipeline modules, the tenant scope of
 * SQL that the cross-tenant keystone cannot see. The keystone
 * (`tests/db/cross-tenant-coverage.test.ts`) reads query-builder calls
 * (`from(t)`, `update(t)`, `delete(t)`, `insert(t)`) and cannot see SQL
 * written inside a `sql` template: an `INSERT ... SELECT` run through
 * `db.run(sql`...`)`, an `EXISTS` guard inside `.where()`, or a subquery
 * inside `.set()`.
 *
 * It reads every `app/lib/pipeline/*.server.ts` file, and the capture
 * link's `app/lib/capture/*.server.ts`, whose writes register pipeline
 * volumes and whose tables carry a tenant too, as raw text, finds
 * each `sql` template (nested `${...}` expressions included), and keeps
 * the ones that name a media pipeline table. Each of those must carry a
 * tenant predicate: `tenant_id =` with an optional table alias
 * (`rv.tenant_id = ${...}`), or `${<table>.tenantId} =`. A bare
 * `tenant_id` does not count, because an `INSERT`'s column list names
 * the column without scoping anything. A template must also carry at
 * least as many tenant predicates as it has `FROM pipeline_...` or
 * `JOIN pipeline_...` references, so a guard that reads two tables
 * cannot pass on one predicate.
 *
 * The few statements that are cross-tenant by design (the scheduled
 * sweep's, the global count behind the cap on active review runs, and
 * the check that no other volume holds a canonical key)
 * are listed in `ALLOWED_UNSCOPED`, each with its reason. An
 * entry that matches no template fails the suite, so an exemption
 * cannot outlive its statement.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";

const sources = import.meta.glob(["../../app/lib/pipeline/*.server.ts", "../../app/lib/pipeline/settings-sql.ts", "../../app/lib/capture/*.server.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const PIPELINE_TABLES = [
  "pipeline_recipe_declarations",
  "pipeline_volumes",
  "pipeline_volume_pages",
  "pipeline_runs",
  "pipeline_run_chunks",
  "pipeline_run_volumes",
  "pipeline_review_items",
  "pipeline_gate_passes",
  "pipeline_publications",
  // The capture link (0093), whose writes register pipeline volumes.
  "capture_scanners",
  "capture_deliveries",
  "capture_images",
  // Capture QC (0094), whose guards read pipeline volumes and runs.
  "capture_qc_sets",
  "capture_qc_decisions",
  "capture_qc_rotations",
  "capture_qc_reviewers",
  // The unit's fetches of a decision set (0100).
  "capture_qc_fetches",
  // A delivery's review runs (0103).
  "capture_review_runs",
  // Page checks, samples, requests for a new capture and clean-up runs (0164).
  "pipeline_page_checks",
  "pipeline_page_settings",
  "pipeline_sample_volumes",
  "pipeline_capture_requests",
  "capture_preview_cleanups",
] as const;

const TABLE_ALT = PIPELINE_TABLES.join("|");
const NAMES_TABLE = new RegExp(`\\b(?:${TABLE_ALT})\\b`);
const FROM_OR_JOIN = new RegExp(`\\b(?:FROM|JOIN)\\s+(?:${TABLE_ALT})\\b`, "gi");
const RAW_PREDICATE = /\b(?:\w+\.)?tenant_id\s*=/g;
/** A column compared with itself is true of every tenant's rows. */
const SELF_PREDICATE = /\b((?:\w+\.)?)tenant_id\s*=\s*\1tenant_id\b/g;
const BOUND_PREDICATE = /\$\{\s*[\w.]+\.tenantId\s*\}\s*=/g;

/**
 * Statements that may name a pipeline table without a tenant predicate,
 * each identified by its file and a substring of its own text.
 */
type Allowed = { file: string; match: string; reason: string };
const ALLOWED_UNSCOPED: ReadonlyArray<Allowed> = [
  {
    file: "app/lib/pipeline/publish.server.ts",
    match: "WHERE canonical_key = ${ctx.canonicalKey} AND pipeline_volume_id <> ${v}",
    reason:
      "A canonical key is one object whichever tenant writes it, so a claim asks whether any other volume, of any tenant, holds it; it returns whether one does and no rows.",
  },
  {
    file: "app/lib/capture/review-run.server.ts",
    match: "SELECT COUNT(*) FROM capture_review_runs c JOIN pipeline_runs r",
    reason:
      "The cap on active review runs counts them across every tenant, since the runners and the storage they share are global; it returns a count and no rows, and its join keeps each run to its own tenant's review row.",
  },
  {
    file: "app/lib/pipeline/preview-cleanup.server.ts",
    match: "UPDATE capture_preview_cleanups SET status = 'error', token_revoked_at = ${now}, completed_at = ${now},",
    reason: "A clean-up run's token expires at the same time whichever tenant's it is; the sweep closes every expired one and reads no rows.",
  },
  {
    file: "app/lib/pipeline/preview-cleanup.server.ts",
    match: "SELECT v.tenant_id FROM pipeline_volumes v",
    reason: "The sweep asks which tenants have previews to delete; it returns their ids, and each run is started under its own tenant.",
  },
  {
    file: "app/lib/pipeline/preview-cleanup.server.ts",
    match: "FROM capture_preview_cleanups WHERE id = ${runId}",
    reason: "The runner's report has no tenant: the run is read by its id and its token checked before anything of it is used.",
  },
];

/**
 * The answers of a page check have no tenant of their own: each is
 * reached by the check it belongs to. Either the statement joins that
 * check under its tenant, or it names the id of one read or written
 * under the tenant before: `check.id`, from `readPageCheck`, and
 * `checkId`, which only `openPageCheck`, `applyAnswers` and the changes
 * of a published volume name, the last in batches that first find the
 * check to be the tenant's or write it.
 */
const ANSWERS = /\bpipeline_page_answers\b/;
const JOINS_CHECK = /\bcheck_id\s*=\s*c\.id\b|\bc\.id\s*=\s*a\.check_id\b/;
const CHECK_TENANT = /\bc\.tenant_id\s*=\s*(?:\$\{|n\.tenant_id\b)/;
const KNOWN_CHECK = /\bcheck_id\s*=\s*\$\{(?:check\.id|checkId)\}/;
const WRITES_KNOWN = /INSERT INTO pipeline_page_answers \(check_id\b[^)]*\)\s*(?:VALUES \(|SELECT )\$\{(?:check\.id|checkId)\}/;

/** Templates that name the answers and do not reach them by a check of the tenant. */
function looseAnswers(files: Record<string, string>): Template[] {
  return Object.entries(files)
    .flatMap(([file, src]) => sqlTemplates(file, src))
    .filter((t) => ANSWERS.test(t.text))
    .filter((t) => !(JOINS_CHECK.test(t.text) ? CHECK_TENANT.test(t.text) : KNOWN_CHECK.test(t.text) || WRITES_KNOWN.test(t.text)));
}

type Template = { file: string; line: number; text: string };

/** Skips a quoted string starting at `i`; returns the index after it. */
function skipString(src: string, i: number): number {
  const quote = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== quote) {
    if (src[j] === "\\") j++;
    j++;
  }
  return j + 1;
}

/**
 * Returns the index just past the closing backtick of the template
 * whose opening backtick is at `open`, stepping over `${...}`
 * expressions and any templates nested inside them.
 */
function skipTemplate(src: string, open: number): number {
  let i = open + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && src[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < src.length && depth > 0) {
        const c = src[i];
        if (c === "`") {
          i = skipTemplate(src, i);
          continue;
        }
        if (c === '"' || c === "'") {
          i = skipString(src, i);
          continue;
        }
        if (c === "{") depth++;
        if (c === "}") depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return src.length;
}

/** Every `sql` template in a source file, with its starting line. */
function sqlTemplates(file: string, src: string): Template[] {
  const out: Template[] = [];
  const opener = /\bsql`/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(src)) !== null) {
    const open = m.index + 3;
    const end = skipTemplate(src, open);
    out.push({
      file,
      line: src.slice(0, m.index).split("\n").length,
      text: src.slice(open, end),
    });
    // Nested templates are checked again on their own, so the scan
    // resumes inside this one rather than after it.
    opener.lastIndex = open + 1;
  }
  return out;
}

function count(re: RegExp, text: string): number {
  return (text.match(re) ?? []).length;
}

/** Templates that name a pipeline table and lack enough tenant predicates. */
function unscopedTemplates(files: Record<string, string>): Template[] {
  const violations: Template[] = [];
  for (const [file, src] of Object.entries(files)) {
    for (const t of sqlTemplates(file, src)) {
      if (!NAMES_TABLE.test(t.text)) continue;
      if (ALLOWED_UNSCOPED.some((a) => file.endsWith(a.file) && t.text.includes(a.match))) continue;
      const predicates = count(RAW_PREDICATE, t.text) - count(SELF_PREDICATE, t.text) + count(BOUND_PREDICATE, t.text);
      const required = Math.max(1, count(FROM_OR_JOIN, t.text));
      if (predicates < required) violations.push(t);
    }
  }
  return violations;
}

describe("media pipeline raw SQL carries a tenant predicate", () => {
  it("reads the pipeline modules", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(0);
  });

  it("every sql template naming a pipeline table is tenant-scoped", () => {
    const violations = unscopedTemplates(sources).map(
      (t) => `${t.file}:${t.line}: ${t.text.replace(/\s+/g, " ").slice(0, 160)}`,
    );
    expect(violations).toEqual([]);
  });

  it("does not take a column compared with itself for a predicate", () => {
    const text = "sql`SELECT v.id FROM pipeline_volumes v WHERE v.tenant_id = v.tenant_id`";
    expect(unscopedTemplates({ "x.server.ts": text })).toHaveLength(1);
    expect(unscopedTemplates({ "x.server.ts": text.replace("= v.tenant_id", "= ${t}") })).toEqual([]);
  });

  it("every sql template naming the answers of a page check reaches them by its check", () => {
    const naming = Object.entries(sources).flatMap(([file, src]) => sqlTemplates(file, src)).filter((t) => ANSWERS.test(t.text));
    expect(naming.length).toBeGreaterThan(5);
    expect(looseAnswers(sources).map((t) => `${t.file}:${t.line}: ${t.text.replace(/\s+/g, " ").slice(0, 160)}`)).toEqual([]);
  });

  it("does not take a check named by the request, or joined without its tenant, for a check of the tenant", () => {
    const from = "FROM pipeline_page_answers a";
    for (const text of [
      `SELECT a.answer ${from}`,
      `SELECT a.answer ${from} WHERE a.check_id = \${input.checkId}`,
      `DELETE FROM pipeline_page_answers WHERE page_key = \${pageKey}`,
      `SELECT a.answer ${from} JOIN pipeline_page_checks c ON c.id = a.check_id WHERE c.id = \${check.id}`,
      `SELECT a.answer ${from} JOIN pipeline_page_checks c ON c.id = a.check_id WHERE c.tenant_id = c.tenant_id`,
      "INSERT INTO pipeline_page_answers (check_id, page_key) VALUES (\${input.checkId}, \${pageKey})",
    ]) expect(looseAnswers({ "x.server.ts": `sql\`${text}\`` }), text).toHaveLength(1);
    for (const text of [
      `SELECT a.answer ${from} WHERE a.check_id = \${check.id}`,
      `SELECT a.answer ${from} JOIN pipeline_page_checks c ON c.id = a.check_id WHERE c.tenant_id = \${t}`,
      "INSERT INTO pipeline_page_answers (check_id, page_key) VALUES (\${check.id}, \${pageKey})",
    ]) expect(looseAnswers({ "x.server.ts": `sql\`${text}\`` }), text).toEqual([]);
  });

  it("every allowlist entry matches a template", () => {
    const all = Object.entries(sources).flatMap(([file, src]) => sqlTemplates(file, src));
    const stale = ALLOWED_UNSCOPED.filter(
      (a) => !all.some((t) => t.file.endsWith(a.file) && t.text.includes(a.match)),
    );
    expect(stale).toEqual([]);
  });
});

// @version v0.12.0
