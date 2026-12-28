/**
 * Scripts — the open tasks a merge list touches
 *
 * This module deals with what the two merge commands
 * (`scripts/commands/place-merges.ts`, `scripts/commands/entity-merges.ts`)
 * report of open tasks. The merge statements withdraw every open task that
 * covers a record merged away, or one of its description links, in any
 * workspace (`app/lib/tasks/program-withdraw.ts`); `readOpenTasks` reads
 * those by the same rule, and with them the open possible-duplicate tasks
 * that name only survivors, which stay open. `openTaskLines` and
 * `openTaskSummary` say so in the report and on the console.
 *
 * @version v0.12.0
 */
import { RECORD_TASK_KINDS } from "../../app/lib/tasks/program-withdraw";
import { OPEN_TASK_STATES } from "../../app/lib/tasks/types";
import { escapeSql } from "./sql";

export interface MergeTask {
  id: string;
  kind: string;
  subject: string;
  state: string;
  /** The merges withdraw it; otherwise it stays open. */
  withdrawn: boolean;
}

type Read = <T>(sql: string) => T[];
/** Ids named in one read. */
const PART = 100;
const quoted = (list: readonly string[]) => list.map(escapeSql).join(", ");

/** The open tasks that the merges of `loserIds` withdraw, and the open pairs on the rest of `involvedIds`, by id. */
export function readOpenTasks(read: Read, recordType: "entity" | "place", loserIds: readonly string[], involvedIds: readonly string[]): MergeTask[] {
  const out = new Map<string, MergeTask>();
  const collect = (ids: readonly string[], withdrawn: boolean, kinds: readonly string[], covers: (part: string) => string) => {
    for (let i = 0; i < ids.length; i += PART) {
      const rows = read<{ id: string; kind: string; subject_id: string; state: string }>(
        `SELECT t.id, t.kind, t.subject_id, t.state FROM tasks t WHERE t.kind IN (${quoted(kinds)}) AND t.state IN (${quoted(OPEN_TASK_STATES)}) ` +
          `AND t.id IN (SELECT r.task_id FROM task_records r WHERE ${covers(quoted(ids.slice(i, i + PART)))}) ORDER BY t.id`,
      );
      for (const r of rows) if (!out.has(r.id)) out.set(r.id, { id: r.id, kind: r.kind, subject: r.subject_id, state: r.state, withdrawn });
    }
  };
  const covering = (part: string) => `r.record_type = ${escapeSql(recordType)} AND r.record_id IN (${part})`;
  collect(loserIds, true, RECORD_TASK_KINDS, covering);
  if (recordType === "entity") {
    collect(loserIds, true, RECORD_TASK_KINDS, (part) => `r.record_type = 'entity-link' AND r.record_id IN (SELECT id FROM description_entities WHERE entity_id IN (${part}))`);
  }
  collect(involvedIds, false, ["authorities.duplicate-pair"], covering);
  return [...out.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The two sections of the report. */
export function openTaskLines(tasks: readonly MergeTask[]): string[] {
  const section = (title: string, list: readonly MergeTask[]) => ["", title, "", ...(list.length === 0 ? ["None."] : list.map((t) => `- ${t.id} (${t.kind}, ${t.subject}, ${t.state})`))];
  return [
    ...section("## Open tasks the merges withdraw", tasks.filter((t) => t.withdrawn)),
    ...section("## Open possible-duplicate tasks on survivors, left open", tasks.filter((t) => !t.withdrawn)),
  ];
}

export function openTaskSummary(tasks: readonly MergeTask[]): string {
  const n = tasks.filter((t) => t.withdrawn).length;
  return `${n} open task(s) withdrawn by the merges; ${tasks.length - n} possible-duplicate task(s) on survivors left open`;
}

// @version v0.12.0
