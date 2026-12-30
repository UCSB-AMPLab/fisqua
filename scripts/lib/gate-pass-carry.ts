/**
 * Gate Passes Carried Forward to Another Runner Version — the Statements
 *
 * This module deals with the SQL that copies each recipe declaration's
 * gate pass on one script version to the next, where the next processes
 * the same pages the same way and the sample need not be run again. The
 * `carry-gate-passes` operator command runs it on each environment's
 * move, now from v1.7.0 to v1.8.0. Migration 0105 ran the same statement
 * from v1.0.0 to v1.1.0, with a note of its own.
 *
 * Runner v1.8.0 adds a page setting that keeps a page's full image, and
 * a digest of each processed page to its report. A page without the
 * setting is processed as v1.7.0 processed it, which is why a v1.7.0
 * pass holds for it. The command is for use only once a volume processed
 * with both versions has been shown to have identical pages. No pass is
 * copied to v1.9.0: a tonal volume is processed differently from that
 * version on, so its collection's sample has to be run and passed again.
 *
 * `carryGatePassesSql` copies every pass on `from` with no pass on `to`
 * for its declaration: same tenant, declaration, sample run, `passed_by`
 * and `passed_at`, a new id, the `note` given, and `carried_from` the
 * original's id. It is `INSERT OR IGNORE` on UNIQUE (declaration_id,
 * script_version), so running it again changes nothing.
 * `PENDING_CARRY_SQL` counts the passes the present move would copy.
 *
 * @version v0.12.0
 */

export const CARRY_FROM_VERSION = "v1.7.0";
export const CARRY_TO_VERSION = "v1.8.0";

export const GATE_PASS_CARRY_NOTE =
  "Carried forward from v1.7.0. A page is processed unchanged unless a reviewer asked to keep its full image, which v1.8.0 adds.";

const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** A UUID-shaped id SQLite makes for each copied row. */
const NEW_ID_SQL =
  "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' " +
  "|| substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))";

/** The statement for one move (module header). */
export const carryGatePassesSql = (from: string, to: string, note: string) =>
  "INSERT OR IGNORE INTO pipeline_gate_passes " +
  "(id, tenant_id, declaration_id, script_version, sample_run_id, passed_by, passed_at, note, carried_from) " +
  `SELECT ${NEW_ID_SQL}, tenant_id, declaration_id, ${quote(to)}, sample_run_id, passed_by, passed_at, ` +
  `${quote(note)}, id FROM pipeline_gate_passes WHERE script_version = ${quote(from)}`;

export const CARRY_GATE_PASSES_SQL = carryGatePassesSql(CARRY_FROM_VERSION, CARRY_TO_VERSION, GATE_PASS_CARRY_NOTE);

export const PENDING_CARRY_SQL =
  "SELECT COUNT(*) AS n FROM pipeline_gate_passes p " +
  `WHERE p.script_version = ${quote(CARRY_FROM_VERSION)} AND NOT EXISTS (SELECT 1 FROM pipeline_gate_passes q ` +
  `WHERE q.declaration_id = p.declaration_id AND q.script_version = ${quote(CARRY_TO_VERSION)})`;

// @version v0.12.0
