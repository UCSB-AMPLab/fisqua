/**
 * Tests - journal coverage (the stewardship keystone meta-grep)
 *
 * This suite is the structural backstop for the stewardship record
 * (spec §6): every INSERT / UPDATE / DELETE on a JOURNALED table or its
 * junctions must EITHER compose a journal entry (call
 * `composeJournalEntry`) in the same handler, OR appear on an explicit,
 * commented allowlist. A new mutation site that does neither fails CI
 * here, before review. The import write path and every hand edit
 * journal; what is left un-journaled is listed below with the
 * reason it stays so, and a NEW un-journaled site cannot appear
 * SILENTLY.
 *
 * Precedent: `tests/db/cross-tenant-coverage.test.ts` and
 * `tests/operator/audit-coverage.test.ts` are the two keystones this
 * mirrors - same `import.meta.glob({ query: '?raw' })` raw-string read
 * (the workers-pool sandbox blocks `node:fs`), same enclosing-scope
 * capture, same empty-array failure-message convention, same
 * scanner-as-pure-function shape so the scanner is unit-testable
 * without the live glob.
 *
 * ## Journaled tables
 *
 * The stewardship journal (spec §3) records field-level effects on the
 * record tables the `changelog` covers today and link-level effects on
 * the description junctions:
 *
 *   - descriptions, entities, places, repositories (record-level:
 *     create / update / delete)
 *   - description_entities, description_places (junctions: link / unlink)
 *
 * Deliberately OUT of scope: `vocabulary_terms` and `entity_functions`
 * (structural authority events are the `authority_operations` ledger's
 * remit, spec §1) and every non-journaled table. If a future schema
 * change brings another table under the journal, extend JOURNALED_TABLES
 * in lockstep with the migration.
 *
 * ## What counts as "journaled" - per-scope COUNT pairing
 *
 * Mutation sites are grouped by their enclosing handler scope, and a
 * scope is compliant only if its count of journal-composer calls is >=
 * its mutation-statement count against journaled tables. Five
 * composers count: `composeJournalEntry(`, `composeStoredLinkJournal(`
 * and `composeStoredDescriptionLinkJournal(` (link and unlink rows read
 * from the stored junction or pair row inside the batch),
 * `composeGuardedJournalEntry(` (a row written only when the
 * write's guard holds) and `composeMatchedRecordJournal(` (one update
 * row per record a set-based UPDATE writes), all from
 * `app/lib/stewardship.server.ts`; and, in the command line's scripts
 * (`scripts/`, scanned with the app since its SQL files write the same
 * tables), a changelog insert rendered into the file
 * (`insert(changelog)` or `INSERT INTO changelog`).
 * This is SOURCE-LEVEL PAIRING, not data-flow matching: the scanner
 * cannot prove a given journal call describes a given mutation, only
 * that the scope pairs one composer occurrence per mutation occurrence.
 * A loop containing one mutation + one journal call passes (correctly -
 * both repeat together); a handler with one journal call and two
 * mutation statements FAILS, because the second statement has no paired
 * composition and the count deficit is exactly the silent-site shape
 * this keystone polices. Under-paired scopes enter the tally like fully
 * unjournaled ones, with the scope's counts in the failure message.
 *
 * A journal row written outside the batch of its write (a separate
 * awaited insert) is not coverage: the old changelog helper that did
 * so was removed once every caller had moved into the batch.
 *
 * ## Known evasion shapes OUT OF SCOPE (do not mistake the guarantee)
 *
 * The scanner is a reviewer aid over source text, not a sandbox. It
 * does NOT catch:
 *
 *   - aliased table objects (`const t = descriptions; db.update(t)`)
 *   - dynamic member access (`db[verb](tables[name])`)
 *   - lowercase or multi-line raw SQL (`sql\`update\n  descriptions\``
 *     splits the verb from the table across lines)
 *   - helper indirection (a helper that performs the mutation while the
 *     journal call sits in a different function's scope - each scope is
 *     scored independently, so the helper's scope fails, but a helper
 *     OUTSIDE the globbed surface would be invisible)
 *
 * None of these shapes exist in the codebase today; introducing one to
 * dodge the keystone is a review-time offence, not a scanner bug.
 *
 * ## Allowlist - the sites that stay un-journaled
 *
 * Keyed by `file|verb|table`, each entry carries the COUNT of exempt
 * occurrences and a justification. Count-based (not line-based) so it is
 * robust to line drift while still catching a NEW occurrence: adding a
 * second `update(descriptions)` to an already-allowlisted file bumps the
 * actual count past the allowed count and fails. When a site comes to
 * journal, drop its count here (the stale-entry assertion enforces the
 * tightening).
 *
 * Every hand edit composes its journal row in the
 * batch of its write, and no entry names it (pinned below). What remains
 * is structural (a parent's child count, a subtree's cached root and
 * depth, a derived grouping key), housekeeping (the export's marks),
 * version moves that write no field of the rows they move, and the
 * creation of descriptions from a volume's entries, whose set-based
 * journal rows the scanner does not count. Reviewers: adding to
 * this list is a deliberate decision - each entry must justify why the
 * site does not journal.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";

// The mutation surface: every route + lib source file. Junctions and
// record tables are mutated across the admin routes and a couple of lib
// subsystems (promote, export); globbing both namespaces catches them
// all. Test files are filtered out in the scanner.
const routeFiles = import.meta.glob(
  "../../app/routes/**/*.{ts,tsx}",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;
const libFiles = import.meta.glob(
  "../../app/lib/**/*.{ts,tsx}",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;
// The command line writes the same tables, as SQL files it renders.
const scriptFiles = import.meta.glob(
  "../../scripts/**/*.ts",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;

/**
 * The journaled tables, in both the Drizzle camelCase identifier form
 * (`update(descriptions)`) and the raw-SQL snake_case form
 * (`UPDATE descriptions`). MUST stay in lockstep with the schema and
 * with the journal's record-type coverage (spec §3).
 */
const JOURNALED_TABLES: ReadonlyArray<{ drizzle: string; raw: string }> = [
  { drizzle: "descriptions", raw: "descriptions" },
  { drizzle: "entities", raw: "entities" },
  { drizzle: "places", raw: "places" },
  { drizzle: "repositories", raw: "repositories" },
  { drizzle: "descriptionEntities", raw: "description_entities" },
  { drizzle: "descriptionPlaces", raw: "description_places" },
  { drizzle: "descriptionLinks", raw: "description_links" },
];

const DRIZZLE_TO_TABLE = new Map(
  JOURNALED_TABLES.map((t) => [t.drizzle, t.drizzle]),
);
const RAW_TO_TABLE = new Map(
  JOURNALED_TABLES.map((t) => [t.raw, t.drizzle]),
);

/**
 * The journal-composition markers (see the header - the OLD pattern does
 * not count): the plain composer, the composer that reads link rows from
 * the stored junction row, the composer that writes under a guard, the
 * composer that writes one row per record a condition matches; and, in
 * the command line's scripts only (`SCRIPT_JOURNAL_MARKERS`), a
 * changelog insert it renders into its SQL file.
 */
const JOURNAL_MARKERS = [
  "composeJournalEntry(",
  "composeStoredLinkJournal(",
  "composeStoredDescriptionLinkJournal(",
  "composeGuardedJournalEntry(",
  "composeMatchedRecordJournal(",
];

/**
 * In the command line's scripts only, a changelog insert rendered into
 * the SQL file also counts. Not in the app, where a direct changelog
 * insert writes another table's row (a vocabulary term's) and would
 * pair with an entity write it does not record.
 */
const SCRIPT_JOURNAL_MARKERS = ["insert(changelog)", "INSERT INTO changelog"];

interface AllowlistEntry {
  /** `file|verb|table` key. */
  key: string;
  /** Number of exempt un-journaled occurrences currently at this key. */
  count: number;
  /** Why this site does not (yet) compose a journal entry. */
  reason: string;
}

// Path prefix every glob key shares; entries below omit it for brevity.
const P = "../../app/";
const S = "../../scripts/";

/**
 * Seeded 2026-07-12 from the live mutation surface and tightened as
 * each hand edit moved into its batch. Counts are the
 * `(insert|update|delete)(<table>)` and raw-SQL sites the scan tallies
 * across app/routes + app/lib.
 */
const ALLOWLIST: ReadonlyArray<AllowlistEntry> = [
  // --- A proposed person's office term, named by the batch that creates
  //     the person once the batch has written or found the term.
  { key: `${P}lib/tasks/new-record.server.ts|update|entities`, count: 1, reason: "Links a record the same batch creates (and journals with its create row, primary function text included) to its office's term, read by subquery as the batch runs; derived. The create and update rows both leave primaryFunctionId out: the office text is journalled, the term link is not." },
  // --- The duplicate recheck's derived grouping key.
  { key: `${P}lib/duplicate-recheck.server.ts|updateRaw|entities`, count: 1, reason: "The recheck job's write of name_key, the normalised display name it groups records by - a derived index key, NOT journaled content." },

  // --- The tree's writes: a reorder, a move, and the parents' counts a
  //     create, a delete or a move changes. The moved and reordered
  //     records are journalled in their scopes; the counts and the
  //     subtree's caches are not.
  { key: `${P}lib/description-tree.server.ts|update|descriptions`, count: 2, reason: "A parent's child count and version, moved by a create, a delete or a move; structural and derived." },
  { key: `${P}lib/description-tree.server.ts|updateRaw|descriptions`, count: 1, reason: "Raw recursive-CTE UPDATE of root_description_id/depth on move - structural cache, deterministically derived, NOT journaled content." },

  // --- An entity's function rows are outside the journal; the version
  //     moves that go with them write no entity field.
  { key: `${P}lib/entity-functions.server.ts|update|entities`, count: 2, reason: "Moves an entity's updated_at with a replacement of its entity_functions rows, or with the return of a merge's moved rows (both out of the journal's scope), so the publish export sees the change; no entity field is written, the saving route journals the edit, and the merge's ledger row names the rows returned." },

  // --- A function term's rename moves its entities' versions.
  { key: `${P}routes/_auth.admin.vocabularies.functions.$id.tsx|update|entities`, count: 1, reason: "A save that renames the term moves its entities' versions; no entity field is written, so there is no diff to journal." },
  { key: `${P}routes/_auth.admin.vocabularies.functions.tsx|update|entities`, count: 1, reason: "A rename from the term list moves the versions of the entities whose primary function is the term; no entity field is written, so there is no diff to journal." },

  // --- Description creation from a volume's entries: one set-based
  //     INSERT of every description, journalled by one set-based
  //     `create` row per description in the same batch (an
  //     INSERT … SELECT into changelog, which the scanner does not pair).
  { key: `${P}lib/promote/promote.server.ts|insert|descriptions`, count: 1, reason: "Creates the descriptions of a volume's entries in one set-based INSERT; the same batch writes one create row per description through a set-based changelog INSERT … SELECT, which this scanner does not count." },
  { key: `${P}lib/promote/promote.server.ts|update|descriptions`, count: 3, reason: "The parent's child count and version, structural and derived; and manifest_pending cleared once a manifest is written, an operational mark that is not catalogue content. The one manifest-address change in the writer journals its update row." },

  // --- Export: the fonds descriptions step writes last_exported_at.
  //     Housekeeping write, not editorial content - not journaled by design.
  { key: `${P}lib/export/pipeline.server.ts|update|descriptions`, count: 2, reason: "The fonds descriptions step marks the published descriptions it exported and clears the marks of unpublished ones (last_exported_at); housekeeping metadata, not editorial content - not journaled by design." },

  // --- Version moves that follow a write to another record. No field of
  //     the moved rows is written, so there is no diff to journal.
  { key: `${P}lib/description-versions.server.ts|update|descriptions`, count: 2, reason: "Moves a parent's updated_at after a child's level or publication changes, in the child's batch: one parent named through the child (editor), or a set of parents at the end of a batch (import, revert); no parent field is written." },
  { key: `${P}lib/export/former-codes.server.ts|update|descriptions`, count: 1, reason: "Moves the updated_at of descriptions recording a reference code as a former one, in the batch that creates or deletes the description holding that code; no description field is written." },
  { key: `${P}routes/_auth.admin.repositories.$id.tsx|update|descriptions`, count: 1, reason: "Moves the updated_at of a repository's descriptions in the batch of a save that changes a field they publish; no description field is written." },
  { key: `${P}routes/_operator.tenants.$slug.tsx|update|descriptions`, count: 1, reason: "Moves the updated_at of a tenant's descriptions in the batch that changes its METS base URL; no description field is written." },

  // --- The command line. These scripts journal through a local helper
  //     that renders one changelog insert per write (`journal(…)`), so
  //     the scope holds one marker and several writes; the pairing is by
  //     call, which the scan cannot see.
  { key: `${S}lib/authorities-cli/additions.ts|insert|entities`, count: 1, reason: "A new entity, journalled as its create row through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/additions.ts|insert|descriptionEntities`, count: 3, reason: "A new link, or the two sides of a new relation, each journalled as a link row through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/additions.ts|insert|descriptionPlaces`, count: 1, reason: "A new place link, journalled as a link row through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/additions.ts|updateRaw|descriptionEntities`, count: 1, reason: "The first side of a new relation named to the second, part of writing the relation its link rows record." },
  { key: `${S}lib/authorities-cli/link-moves.ts|update|descriptionEntities`, count: 2, reason: "A link updated or moved, journalled as unlink and link rows through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/link-moves.ts|update|descriptionPlaces`, count: 2, reason: "A place link moved, or its attribution certainty updated, journalled as unlink and link rows through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/link-moves.ts|delete|descriptionEntities`, count: 1, reason: "A link removed, journalled as an unlink row through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/link-moves.ts|delete|descriptionPlaces`, count: 1, reason: "A place link removed, journalled as an unlink row through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/link-moves.ts|deleteRaw|descriptionEntities`, count: 1, reason: "Both sides of a relation removed in one statement, journalled as an unlink row each through the function's own journal helper." },
  { key: `${S}lib/descriptions-cli/recode.ts|updateRaw|descriptions`, count: 1, reason: "The temporary code each record of a recode file takes until its new one is free, in the same SQL file as the update that writes the new code and its changelog row; no temporary code outlives the file." },
  { key: `${S}lib/authorities-cli/places.ts|insert|places`, count: 1, reason: "A new place, journalled as its create row through the function's own journal helper." },
  { key: `${S}lib/authorities-cli/places.ts|update|places`, count: 2, reason: "A place updated, or a merge's survivor folded, each followed by its update row (the journal helper, or composeJournalEntry rendered)." },
  { key: `${S}lib/merged-functions-carry.ts|updateRaw|entities`, count: 2, reason: "Moves the versions of survivors and donors whose entity_functions rows the carry moves (outside the journal's scope); no entity field is written." },
  { key: `${S}claim-authorities.ts|updateRaw|entities`, count: 1, reason: "One-time ownership stamp from migration 0067 that sets tenant_id on the seeded records; printed for review, run once before the journal existed, with no actor." },
  { key: `${S}claim-authorities.ts|updateRaw|places`, count: 1, reason: "One-time ownership stamp from migration 0067 that sets tenant_id on the seeded places; printed for review, run once before the journal existed, with no actor." },

  // --- OCR ingest: the batch that replaces a description's pages moves
  //     its version. Page text is outside the journal by design.
  { key: `${P}lib/ocr/ingest.server.ts|update|descriptions`, count: 2, reason: "Moves a description's updated_at in the batch that replaces its ocr_pages rows, for a first publication and for a later one (outside the journal's scope), so the publish export sees the change; no description field is written, so there is no diff to journal." },

  // --- A retake's page change, on the descriptions made from the volume.
  { key: `${P}lib/pages/apply.server.ts|update|descriptions`, count: 2, reason: "Moves the updated_at of descriptions whose ocr_pages rows are copied again after a volume's pages change (outside the journal's scope), and sets manifest_pending while their manifests are rebuilt, an operational mark; no description field is written, so there is no diff to journal." },
];

interface Violation {
  file: string;
  line: number;
  verb: string;
  table: string;
  problem: "unjournaled-not-allowlisted" | "count-increased";
  snippet: string;
}

const FUNC_START =
  /^\s*(export\s+)?(async\s+)?function\s+|^\s*export\s+(async\s+)?function\s+|^\s*export\s+const\s+\w+\s*=\s*(async\s*)?\(/;

/**
 * Resolve the enclosing-scope START line for a mutation site: walk
 * backward (bounded) to the nearest function boundary. Sites sharing a
 * start line share a scope - that grouping is what the per-scope count
 * comparison scores. The journal composer for an atomic write lives in
 * the SAME db.batch as the mutation, i.e. the same handler, so the
 * scope is the pairing unit. Bounds mirror the cross-tenant keystone.
 */
function scopeStartFor(lines: string[], siteIdx: number): number {
  const maxBackward = 400;
  const backStart = Math.max(0, siteIdx - maxBackward);
  for (let i = siteIdx - 1; i >= backStart; i--) {
    if (FUNC_START.test(lines[i])) return i;
  }
  return backStart;
}

/**
 * Count journal-composer occurrences (`JOURNAL_MARKERS`) in the scope beginning at
 * `scopeStart` (through the next function boundary or a bounded
 * window). Comment-stripped, so a commented-out composer call cannot
 * satisfy the pairing.
 */
function countJournalCallsInScope(lines: string[], scopeStart: number, markers: readonly string[] = JOURNAL_MARKERS): number {
  const maxForward = 600;
  const hardEnd = Math.min(lines.length, scopeStart + maxForward);
  let count = 0;
  for (let i = scopeStart; i < hardEnd; i++) {
    if (i > scopeStart && FUNC_START.test(lines[i])) break;
    const visible = stripComment(lines[i]);
    if (!visible) continue;
    for (const marker of markers) {
      let idx = visible.indexOf(marker);
      while (idx !== -1) {
        count++;
        idx = visible.indexOf(marker, idx + marker.length);
      }
    }
  }
  return count;
}

/**
 * Strip a `//` line comment or a `*` / `/*` block-comment continuation
 * so an example in a comment does not register as a mutation site.
 */
function stripComment(line: string): string {
  const t = line.trimStart();
  if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return "";
  return line;
}

/**
 * Scan a `{ file: rawContent }` map for un-journaled mutation sites,
 * tallying occurrences per `file|verb|table` key and comparing against
 * the allowlist. Pure function - unit tests feed synthetic fixtures.
 *
 * Detects two forms per line:
 *   - Drizzle:  `insert|update|delete(<camelTable>)`
 *   - raw SQL:  `INSERT INTO|UPDATE|DELETE FROM <snake_table>` (verb
 *               `updateRaw`/`insertRaw`/`deleteRaw` so a raw structural
 *               write is allowlistable independently of Drizzle writes
 *               to the same table in the same file).
 *
 * Sites are grouped by enclosing scope and scored by the per-scope
 * count comparison (module header): a scope whose journal-call count
 * is >= its mutation-site count is compliant and none of its sites are
 * tallied. A scope that fails the comparison contributes ALL its sites
 * to the tally - one journal call must not mask sibling un-journaled
 * mutations - and each such site's snippet carries the scope's counts.
 * Everything tallied must be covered by an allowlist entry with a
 * matching-or-greater count.
 */
export function scanForJournalCoverage(
  files: Record<string, string>,
  allowlist: ReadonlyArray<AllowlistEntry>,
): { violations: Violation[]; tally: Map<string, number> } {
  const drizzleVerbs = "(insert|update|delete)";
  const drizzleTables = `(${[...DRIZZLE_TO_TABLE.keys()].join("|")})`;
  const drizzleRegex = new RegExp(
    `\\b${drizzleVerbs}\\(\\s*${drizzleTables}\\s*\\)`,
  );
  const rawTables = `(${[...RAW_TO_TABLE.keys()].join("|")})`;
  const rawRegex = new RegExp(
    `\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+${rawTables}\\b`,
  );

  const tally = new Map<string, number>();
  const siteLines: Array<{
    file: string;
    line: number;
    verb: string;
    table: string;
    snippet: string;
  }> = [];

  for (const [file, content] of Object.entries(files)) {
    if (file.endsWith(".test.ts") || file.endsWith(".test.tsx")) continue;

    const lines = content.split("\n");

    // Pass 1: find every mutation site and its enclosing scope start.
    const fileSites: Array<{
      line: number; // 0-based
      verb: string;
      table: string;
      scopeStart: number;
      snippet: string;
    }> = [];

    for (let i = 0; i < lines.length; i++) {
      const visible = stripComment(lines[i]);
      if (!visible) continue;

      let verb: string | null = null;
      let table: string | null = null;

      const d = drizzleRegex.exec(visible);
      if (d) {
        verb = d[1];
        table = DRIZZLE_TO_TABLE.get(d[2])!;
      } else {
        const r = rawRegex.exec(visible);
        if (r) {
          const rawVerb = r[1].startsWith("INSERT")
            ? "insertRaw"
            : r[1].startsWith("DELETE")
              ? "deleteRaw"
              : "updateRaw";
          verb = rawVerb;
          table = RAW_TO_TABLE.get(r[2])!;
        }
      }

      if (!verb || !table) continue;

      fileSites.push({
        line: i,
        verb,
        table,
        scopeStart: scopeStartFor(lines, i),
        snippet: visible.trim().slice(0, 160),
      });
    }

    // Pass 2: group sites by scope and apply the count comparison. A
    // compliant scope (journalCalls >= mutationCount) drops all its
    // sites; a failing scope tallies all of them, annotated with the
    // counts when the scope journals SOME writes (the masking shape).
    const scopeGroups = new Map<number, typeof fileSites>();
    for (const site of fileSites) {
      const group = scopeGroups.get(site.scopeStart) ?? [];
      group.push(site);
      scopeGroups.set(site.scopeStart, group);
    }

    for (const [scopeStart, group] of scopeGroups) {
      const markers = file.includes("/scripts/") ? [...JOURNAL_MARKERS, ...SCRIPT_JOURNAL_MARKERS] : JOURNAL_MARKERS;
      const journalCalls = countJournalCallsInScope(lines, scopeStart, markers);
      if (journalCalls >= group.length) continue;

      const countsNote =
        journalCalls > 0
          ? `[scope pairs ${journalCalls} journal call(s) against ${group.length} mutation site(s)] `
          : "";
      for (const site of group) {
        const key = `${file}|${site.verb}|${site.table}`;
        tally.set(key, (tally.get(key) ?? 0) + 1);
        siteLines.push({
          file,
          line: site.line + 1,
          verb: site.verb,
          table: site.table,
          snippet: `${countsNote}${site.snippet}`,
        });
      }
    }
  }

  // Compare the tally against the allowlist.
  const allowMap = new Map(allowlist.map((e) => [e.key, e.count]));
  const violations: Violation[] = [];

  // Group site lines by key so a count overrun reports the surplus sites.
  const sitesByKey = new Map<string, typeof siteLines>();
  for (const s of siteLines) {
    const key = `${s.file}|${s.verb}|${s.table}`;
    const arr = sitesByKey.get(key) ?? [];
    arr.push(s);
    sitesByKey.set(key, arr);
  }

  for (const [key, actual] of tally) {
    const allowed = allowMap.get(key) ?? 0;
    if (actual > allowed) {
      // Report the surplus occurrences (the ones beyond the allowed count).
      const sites = sitesByKey.get(key) ?? [];
      for (const s of sites.slice(allowed)) {
        violations.push({
          file: s.file,
          line: s.line,
          verb: s.verb,
          table: s.table,
          problem: allowed === 0 ? "unjournaled-not-allowlisted" : "count-increased",
          snippet: s.snippet,
        });
      }
    }
  }

  return { violations, tally };
}

describe("journal coverage on mutations of journaled tables", () => {
  const allFiles = { ...routeFiles, ...libFiles, ...scriptFiles } as Record<string, string>;

  it("every un-journaled mutation site is on the allowlist (no new silent sites)", () => {
    const { violations } = scanForJournalCoverage(allFiles, ALLOWLIST);
    const formatted = violations
      .map(
        (v) =>
          `  ${v.file}:${v.line}: [${v.problem}] ${v.verb}(${v.table})  ${v.snippet}`,
      )
      .join("\n");
    expect(
      violations,
      `Un-journaled mutation sites on journaled tables that are not covered by the allowlist:\n${formatted}\n\n` +
        `Either compose a journal entry (call composeJournalEntry in the same db.batch as the mutation - ` +
        `see app/lib/stewardship.server.ts), or add a \`file|verb|table\` entry to ALLOWLIST in this test ` +
        `with a one-line justification. A count-increased problem means an already-allowlisted key gained an ` +
        `occurrence - bump its count only if the new site is legitimately un-journaled.`,
    ).toEqual([]);
  });

  it("no allowlist entry is left for a hand edit", () => {
    expect(ALLOWLIST.filter((e) => /hand edit/i.test(e.reason)).map((e) => e.key)).toEqual([]);
  });

  it("no stale allowlist entries (allowed count exceeds actual - tighten)", () => {
    const { tally } = scanForJournalCoverage(allFiles, ALLOWLIST);
    const stale = ALLOWLIST.filter((e) => (tally.get(e.key) ?? 0) < e.count).map(
      (e) => `${e.key} (allowed ${e.count}, actual ${tally.get(e.key) ?? 0})`,
    );
    expect(
      stale,
      `Stale ALLOWLIST entries - the site was journaled or removed, so lower or drop the count:\n${stale.join("\n")}`,
    ).toEqual([]);
  });
});

describe("scanner unit tests (synthetic fixtures)", () => {
  it("un-journaled mutation with no allowlist entry surfaces as a violation", () => {
    const fixture: Record<string, string> = {
      "synthetic/edit.tsx": [
        "export async function action() {",
        "  await db.update(descriptions).set({ title }).where(eq(descriptions.id, id));",
        "  return null;",
        "}",
      ].join("\n"),
    };
    const { violations } = scanForJournalCoverage(fixture, []);
    expect(violations).toHaveLength(1);
    expect(violations[0].problem).toBe("unjournaled-not-allowlisted");
    expect(violations[0].verb).toBe("update");
    expect(violations[0].table).toBe("descriptions");
  });

  it("a site that composes a journal entry in-scope is not a violation", () => {
    const fixture: Record<string, string> = {
      "synthetic/journaled.tsx": [
        "export async function action() {",
        "  await db.batch([",
        "    db.update(descriptions).set({ title }).where(eq(descriptions.id, id)),",
        "    composeJournalEntry(db, { recordId: id, kind: 'update', diff }),",
        "  ]);",
        "}",
      ].join("\n"),
    };
    const { violations } = scanForJournalCoverage(fixture, []);
    expect(violations).toEqual([]);
  });

  it("one journal call does NOT mask a sibling mutation - under-paired scope fails with counts", () => {
    // The masking shape the adversarial review confirmed: a handler
    // journaling ONE write while performing TWO. Both sites must
    // surface, each annotated with the scope's pairing counts.
    const fixture: Record<string, string> = {
      "synthetic/masked.tsx": [
        "export async function action() {",
        "  await db.batch([",
        "    db.update(descriptions).set({ title }).where(eq(descriptions.id, a)),",
        "    composeJournalEntry(db, { recordId: a, kind: 'update', diff }),",
        "  ]);",
        "  await db.delete(descriptionEntities).where(eq(descriptionEntities.id, b));",
        "}",
      ].join("\n"),
    };
    const { violations } = scanForJournalCoverage(fixture, []);
    expect(violations).toHaveLength(2);
    for (const v of violations) {
      expect(v.problem).toBe("unjournaled-not-allowlisted");
      expect(v.snippet).toContain(
        "[scope pairs 1 journal call(s) against 2 mutation site(s)]",
      );
    }
    expect(violations.map((v) => `${v.verb}|${v.table}`).sort()).toEqual([
      "delete|descriptionEntities",
      "update|descriptions",
    ]);
  });

  it("a loop with one mutation + one journal call passes (source-level pairing)", () => {
    const fixture: Record<string, string> = {
      "synthetic/loop.tsx": [
        "export async function commitBatch(rows) {",
        "  for (const row of rows) {",
        "    statements.push(db.update(descriptions).set(row).where(eq(descriptions.id, row.id)));",
        "    statements.push(composeJournalEntry(db, { recordId: row.id, kind: 'update', diff: row.diff }));",
        "  }",
        "  await db.batch(statements);",
        "}",
      ].join("\n"),
    };
    const { violations } = scanForJournalCoverage(fixture, []);
    expect(violations).toEqual([]);
  });

  it("an allowlisted site at its exact count passes", () => {
    const fixture: Record<string, string> = {
      "synthetic/legacy.tsx": [
        "export async function action() {",
        "  await db.delete(descriptions).where(eq(descriptions.id, id));",
        "}",
      ].join("\n"),
    };
    const allow: AllowlistEntry[] = [
      { key: "synthetic/legacy.tsx|delete|descriptions", count: 1, reason: "test" },
    ];
    const { violations } = scanForJournalCoverage(fixture, allow);
    expect(violations).toEqual([]);
  });

  it("a second occurrence beyond the allowed count surfaces as count-increased", () => {
    const fixture: Record<string, string> = {
      "synthetic/legacy.tsx": [
        "export async function action() {",
        "  await db.delete(descriptions).where(eq(descriptions.id, a));",
        "  await db.delete(descriptions).where(eq(descriptions.id, b));",
        "}",
      ].join("\n"),
    };
    const allow: AllowlistEntry[] = [
      { key: "synthetic/legacy.tsx|delete|descriptions", count: 1, reason: "test" },
    ];
    const { violations } = scanForJournalCoverage(fixture, allow);
    expect(violations).toHaveLength(1);
    expect(violations[0].problem).toBe("count-increased");
  });

  it("raw-SQL mutation is detected with a *Raw verb and snake_case table", () => {
    const fixture: Record<string, string> = {
      "synthetic/raw.tsx": [
        "export async function action() {",
        "  await db.run(sql`UPDATE descriptions SET depth = depth + 1 WHERE id = ${id}`);",
        "}",
      ].join("\n"),
    };
    const { violations } = scanForJournalCoverage(fixture, []);
    expect(violations).toHaveLength(1);
    expect(violations[0].verb).toBe("updateRaw");
    expect(violations[0].table).toBe("descriptions");
  });

  it("a comment example does not register as a mutation site", () => {
    const fixture: Record<string, string> = {
      "synthetic/comment.tsx": [
        "export async function action() {",
        "  // await db.delete(descriptions).where(eq(descriptions.id, id));",
        "  return null;",
        "}",
      ].join("\n"),
    };
    const { violations } = scanForJournalCoverage(fixture, []);
    expect(violations).toEqual([]);
  });

  it("composeStoredLinkJournal and composeGuardedJournalEntry count as journal calls", () => {
    const { violations } = scanForJournalCoverage(
      {
        [`${P}lib/x.ts`]:
          "export function f(db) {\n  db.delete(descriptionPlaces);\n  composeStoredLinkJournal(db, p);\n}\nexport function g(db) {\n  db.delete(descriptions);\n  composeGuardedJournalEntry(db, p, guard);\n}",
      },
      [],
    );
    expect(violations).toEqual([]);
  });

  it("composeMatchedRecordJournal counts as a journal call", () => {
    const { violations } = scanForJournalCoverage(
      { [`${P}lib/x.ts`]: "export function f(db) {\n  composeMatchedRecordJournal(db, p);\n  db.update(entities).set(s).where(w);\n}" },
      [],
    );
    expect(violations).toEqual([]);
  });

  it("a script's changelog insert counts as a journal call, and a script write without one is a violation", () => {
    const journalled = "export function f(db) {\n  sql.push(`INSERT INTO changelog (id) SELECT 1`);\n  sql.push(`UPDATE entities SET x = 1`);\n}";
    const rendered = "export function g(db) {\n  render(db.insert(changelog).values(v));\n  render(db.update(places).set(s));\n}";
    const bare = "export function h() {\n  sql.push(`UPDATE repositories SET name = 1`);\n}";
    expect(scanForJournalCoverage({ [`${S}lib/a.ts`]: journalled, [`${S}lib/b.ts`]: rendered }, []).violations).toEqual([]);
    expect(scanForJournalCoverage({ [`${S}lib/c.ts`]: bare }, []).violations).toHaveLength(1);
  });

  it("non-journaled tables are ignored", () => {
    const fixture: Record<string, string> = {
      "synthetic/other.tsx": [
        "export async function action() {",
        "  await db.insert(vocabularyTerms).values({ canonical });",
        "  await db.update(users).set({ name }).where(eq(users.id, id));",
        "}",
      ].join("\n"),
    };
    const { violations } = scanForJournalCoverage(fixture, []);
    expect(violations).toEqual([]);
  });
});

// @version v0.12.0
