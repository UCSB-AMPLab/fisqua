/**
 * Scripts — the institution records fill's actor and journal rows
 *
 * This module deals with who the institution records fill
 * (`institution-records-fill.ts`) acts as, and the changelog row it
 * writes for each repository it fills, as the editor's save writes them.
 *
 * `resolveFillActors` refuses an email that names no user, whatever the
 * run writes, and resolves the acting user in each workspace the fill
 * touches (a repository filled or whose funders change), as the editor's save would check them (`resolveActor`, the
 * records area, which `resolveActor` checks), and gives the guards that open the SQL file so that
 * their standing still holds when it runs (`actorGuards`). A user who is
 * no user, or may not act in one of those workspaces, stops the fill
 * (`FillStop`) before anything is written.
 *
 * `repositoryFillStatements` gives one repository's writes: the `update`
 * changelog row of the fields written, keyed by Drizzle property name
 * (`propertyOf`), with the values as read and as written and `acted_as`
 * as the actor acts and a note naming the data file (`fillNote`), as an
 * `INSERT … SELECT … WHERE EXISTS` under the
 * UPDATE's own condition, then the UPDATE, which stamps `updated_by`
 * with the actor: the row lands exactly when the UPDATE writes.
 *
 * @version v0.10.0
 */
import { getTableColumns } from "drizzle-orm";
import { repositories } from "../../app/db/schema";
import { changelogActedAsOf, resolveActor, type Actor } from "./authority-links";
import { actorGuards } from "./cli/access-guards";
import { actorQuery } from "./description-date-corrections";
import { escapeSql } from "./sql";

type RowReader = (sql: string) => Promise<Record<string, unknown>[]>;

const PROPERTY_OF_COLUMN = new Map(Object.entries(getTableColumns(repositories)).map(([key, column]) => [column.name, key]));

/** The changelog note of a fill, naming its data file and federation, as the change file runs name theirs. */
export const fillNote = (federation: string): string =>
  `Institution records data file scripts/data/institution-records/neogranadina.ts, federation ${federation}`;

/** A repository column's Drizzle property name, the key a changelog diff uses. */
export const propertyOf = (column: string): string => PROPERTY_OF_COLUMN.get(column) ?? column;

/** The acting user in each of `tenantIds`, and the guards on their standing; see the module header. */
export async function resolveFillActors(
  rows: RowReader,
  email: string,
  tenantIds: Iterable<string>,
  stop: (message: string) => Error,
): Promise<{ actors: Map<string, Actor>; guards: string[] }> {
  // The user must exist whatever the run writes: a run that touches no
  // repository (federation lists, funders of none read) still acts as them.
  if ((await rows(actorQuery(email))).length === 0) throw stop(`No user has the email ${email}. Nothing written.`);
  const actors = new Map<string, Actor>();
  const slugOfTenant = new Map((await rows("SELECT id, slug FROM tenants")).map((t) => [String(t.id), String(t.slug)]));
  for (const tenantId of new Set(tenantIds)) {
    try {
      actors.set(tenantId, await resolveActor(rows, email, slugOfTenant.get(tenantId) ?? ""));
    } catch (err) {
      throw stop(`${err instanceof Error ? err.message : String(err)}. Nothing written.`);
    }
  }
  return { actors, guards: [...actors.values()].flatMap((a) => actorGuards(a)) };
}

/**
 * One repository's fill: its `update` changelog row, then its UPDATE,
 * which stamps `updated_by`, under one condition (module header). `set`
 * is the SET list of the fields written, `held` the condition that each
 * holds what was read, `bump` the version move.
 */
export function repositoryFillStatements(
  r: { id: string; tenant: string; code: string },
  write: { set: string; held: string; bump: string; diff: Record<string, { old: unknown; new: unknown }>; note: string },
  actor: Actor,
  journalId: string,
  now: number,
): string[] {
  const where = `id = ${escapeSql(r.id)} AND tenant_id = ${escapeSql(r.tenant)} AND code = ${escapeSql(r.code)} AND ${write.held}`;
  return [
    `INSERT INTO changelog (id, record_id, record_type, user_id, note, diff, run_id, kind, created_at, acted_as, decision_id) ` +
      `SELECT ${escapeSql(journalId)}, ${escapeSql(r.id)}, 'repository', ${escapeSql(actor.id)}, ${escapeSql(write.note)}, ${escapeSql(JSON.stringify(write.diff))}, ` +
      `NULL, 'update', ${now}, ${escapeSql(changelogActedAsOf(actor))}, NULL WHERE EXISTS (SELECT 1 FROM repositories WHERE ${where});`,
    `UPDATE repositories SET ${write.set}, updated_by = ${escapeSql(actor.id)}, ${write.bump} WHERE ${where};`,
  ];
}

// @version v0.10.0
