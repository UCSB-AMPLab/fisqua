/**
 * Scripts — the byte budget of one SQL statement
 *
 * This module deals with the largest statement a SQL file the operator
 * commands write may hold: D1 refuses a statement over 100 KB, and
 * `STATEMENT_BUDGET` leaves a margin. `oversizedStatements` lists the
 * statements of a finished file over it, by position, which the commands
 * refuse. It reads nothing and runs nothing, so a command that needs only
 * the budget (`./preservation-cli/register.ts`) can be run where the
 * `wrangler` subprocess of `./d1-cli.ts` cannot, as its tests do against
 * the Workers binding. `./authority-merges.ts` gives the same two names.
 *
 * @version v0.11.0
 */

/**
 * The largest statement the file may hold, in UTF-8 bytes: D1 refuses a
 * statement over 100 KB, and this leaves a margin.
 */
export const STATEMENT_BUDGET = 50_000;

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** Statements of the file over the byte budget, by position. */
export function oversizedStatements(sql: string[]): Array<{ index: number; bytes: number; head: string }> {
  return sql
    .map((text, index) => ({ index, bytes: bytes(text), head: text.slice(0, 120) }))
    .filter((s) => s.bytes > STATEMENT_BUDGET);
}

// @version v0.11.0
