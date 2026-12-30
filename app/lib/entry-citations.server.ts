/**
 * Entries cited by open record proposals
 *
 * A record proposal filed from the project description editor cites an
 * entry (`proposal_tasks.cited_entry_id`, migration 0155). While the
 * proposal is open (waiting on a steward, or sent back to its proposer),
 * Fisqua refuses to delete the entry, as it refuses to delete a
 * description an open proposal cites; once the proposal is closed the
 * entry may go, and the citation goes to NULL with it. Two paths delete
 * entries: resegmentation (`entries.server.ts`, the outline's save) and
 * the deletion of a volume (`volumes.server.ts`).
 *
 *   - `openCitingProposals` reads, before the batch, the open proposals
 *     citing any of the entries the SQL names, with the name each
 *     proposes, so the refusal can name them.
 *   - `composeEntriesUncitedGuard` checks the same as the batch runs, so
 *     a proposal filed after the read stops the deletion
 *     (`ENTRY_CITED`).
 *   - `EntryCitedError` carries the names to the caller, which answers
 *     with a message naming them.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";
import { proposalTasks, tasks } from "../db/schema";
import { composeBatchGuard } from "./batch-guard.server";
import { OPEN_TASK_STATES } from "./tasks/types";
import { proposalLabel, proposalSchema } from "./tasks/kinds/proposal.server";

/** The guard code of a deletion that would remove an entry an open proposal cites. */
export const ENTRY_CITED = "entry_cited";

const OPEN = sql.raw(`(${OPEN_TASK_STATES.map((s) => `'${s}'`).join(", ")})`);

/** SQL true when an open proposal cites one of the entries `entryIds` selects (a subquery of ids). */
function citedSql(entryIds: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM ${proposalTasks} p JOIN ${tasks} t ON t.id = p.task_id WHERE p.cited_entry_id IN (${entryIds}) AND t.state IN ${OPEN})`;
}

/** The guard, for the deletion's batch, that no open proposal cites an entry it deletes. */
export function composeEntriesUncitedGuard(db: DrizzleD1Database<any>, entryIds: SQL): BatchItem<"sqlite"> {
  return composeBatchGuard(db, sql`NOT ${citedSql(entryIds)}`, ENTRY_CITED);
}

/** The open proposals citing the entries `entryIds` selects, with the names they propose. */
export async function openCitingProposals(db: DrizzleD1Database<any>, entryIds: SQL): Promise<string[]> {
  const rows = await db
    .select({ payload: proposalTasks.payload })
    .from(proposalTasks)
    .innerJoin(tasks, sql`${tasks.id} = ${proposalTasks.taskId}`)
    .where(sql`${proposalTasks.citedEntryId} IN (${entryIds}) AND ${tasks.state} IN ${OPEN}`)
    .all();
  const names: string[] = [];
  for (const r of rows) {
    const p = proposalSchema.safeParse(JSON.parse(r.payload));
    names.push(p.success ? proposalLabel(p.data) : "");
  }
  return names;
}

/** A deletion refused because an open proposal cites one of the entries; `names` are the names proposed. */
export class EntryCitedError extends Error {
  constructor(public readonly names: string[]) {
    super(ENTRY_CITED);
    this.name = "EntryCitedError";
  }
}

// @version v0.12.0
