/**
 * Scripts — the query tasks a descriptions change file cites
 *
 * This module deals with the `task` column of a descriptions change file
 * (`./change-file.ts`): a row that carries out a reading or name-form
 * query's approved ruling names the query task there. `./plan.ts` reads
 * the cited tasks (`readCitedTasks` in `../cli/task-citations.ts`) and
 * calls `planDescriptionCitations` once every row is planned. A row
 * citing a task is accepted only when:
 *
 *   - the task can be cited (`standingProblem`): a reading or name-form
 *     query of the file's workspace, done, and approved as submitted or
 *     with changes;
 *   - the row is an `update-field` row; a create, a delete, a set-images
 *     or an add-former-code row that cites one is refused;
 *   - the row's record and field are among the query's targets (for a
 *     name form, the targets its ruling applies to), and its `new_value`
 *     is what the ruling makes of `current_value`, as
 *     `checkValueCitation` reads them. A row already refused for another
 *     reason is not checked against the ruling;
 *   - for a date ruling, the whole record: each of `date_expression`,
 *     `date_start`, `date_end` and `date_certainty` that would not end as
 *     the ruling says must have a row citing it (`missingDateRows`). The
 *     first cited row of the record is refused, naming each field to
 *     add.
 *
 * One journal row per record. The descriptions apply writes one
 * changelog row for each record it changes (`./statements.ts`), folding
 * in every `update-field`, `set-images`, `update-manifest` and
 * `add-former-code` row of the record, and that row carries one `cited_task_id`. A record whose rows
 * cite different tasks, or some a task and some none, is refused row by
 * row, with a message saying to put the rows of each task in a separate
 * change file. Otherwise the record's changelog row takes the task its
 * rows cite (`decisionOfRecord`).
 *
 * The report counts, per task cited, the rows that cite it, and lists
 * apart the rows citing a ruling that is not settled.
 *
 * @version v0.12.0
 */

import {
  checkValueCitation,
  missingDateRows,
  standingProblem,
  tallyTasks,
  type CitedTask,
  type TaskTally,
  type UnsettledRow,
} from "../cli/task-citations";
import { opOf, type DescriptionChangeRow } from "./change-file";

/** What the plan needs of a row: its row, status and record once resolved. */
interface PlannedRow {
  row: DescriptionChangeRow;
  status: string;
  description?: Record<string, string | number | null>;
  spec?: { field: string };
}

export interface DescriptionCitations {
  /** Per task cited: the rows that cite it. */
  tally: TaskTally[];
  /** The rows citing a ruling that is not settled. */
  unsettled: UnsettledRow[];
  /** The task each record's changelog row cites, for the records whose rows cite one. */
  decisionOfRecord: Map<string, string>;
  /** The tasks cited that the plan accepted. */
  cited: CitedTask[];
}

/** The rows folded into a record's one changelog row. */
const JOURNALED_TOGETHER = ["update-field", "set-images", "update-manifest", "add-former-code"];

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** Checks every row that cites a task, and the records whose rows cite different ones (module header). */
export function planDescriptionCitations(
  plans: PlannedRow[],
  state: {
    tenantId: string;
    federationId: string | null;
    decisions: Map<string, CitedTask>;
    byCode: Map<string, Record<string, string | number | null>>;
  },
  refuse: (r: DescriptionChangeRow, reason: string) => void,
): DescriptionCitations {
  const no = (p: PlannedRow, reason: string) => {
    refuse(p.row, reason);
    p.status = "refused";
  };
  const unsettled: UnsettledRow[] = [];
  const accepted = new Map<string, CitedTask>();
  const citing = plans.filter((p) => p.row.cells.task !== "");

  for (const p of citing) {
    const id = p.row.cells.task;
    const op = opOf(p.row.cells);
    const d = state.decisions.get(id);
    const standing = standingProblem(id, d);
    if (standing) { no(p, standing); continue; }
    if (op !== "update-field") { no(p, `a ${op} row cannot carry out a ruling: only update-field rows cite a task`); continue; }
    if (!d!.taskKind.startsWith("records.")) {
      no(p, `task ${id} is a query on people or places, which an authorities change file carries out`);
      continue;
    }
    if (p.status === "refused" || !p.description || !p.spec) continue;
    const check = checkValueCitation(d!, {
      target: { recordType: "description", id: text(p.description.id) },
      fields: [{ field: p.spec.field, before: p.row.cells.current_value, after: p.row.cells.new_value }],
      note: p.row.cells.changelog_note,
    });
    if (check.problems.length > 0) { no(p, check.problems.join("; ")); continue; }
    if (check.unsettled) {
      unsettled.push({ line: p.row.line, task: id, record: text(p.description.reference_code), field: p.spec.field, note: p.row.cells.changelog_note });
    }
    accepted.set(id, d!);
  }

  // A date ruling, record by record: each date field it sets ends as it rules, by a cited row or as stored.
  const dated = new Map<string, PlannedRow[]>();
  for (const p of citing) {
    if (p.status === "refused" || !p.description || !p.spec) continue;
    const key = JSON.stringify([text(p.description.id), p.row.cells.task]);
    dated.set(key, [...(dated.get(key) ?? []), p]);
  }
  for (const rows of dated.values()) {
    const d = state.decisions.get(rows[0].row.cells.task)!;
    const desc = rows[0].description!;
    const cited = Object.fromEntries(rows.map((p) => [p.spec!.field, p.row.cells.new_value]));
    const citedBefore = Object.fromEntries(rows.map((p) => [p.spec!.field, p.row.cells.current_value]));
    const stored = Object.fromEntries(["date_expression", "date_start", "date_end", "date_certainty"].map((f) => [f, text(desc[f])]));
    const missing = missingDateRows(d, { stored, cited, citedBefore });
    if (missing.length === 0) continue;
    no(rows[0], `task ${d.id} rules the date of ${text(desc.reference_code)}, and the file leaves ` +
      missing.map((m) => `${m.field} ${JSON.stringify(m.leaves)} (ruled ${JSON.stringify(m.ruled)})`).join(", ") +
      `: add a row citing ${d.id} for each`);
  }

  // One changelog row per record: its rows cite one task, or none.
  const byRecord = new Map<string, PlannedRow[]>();
  for (const p of plans) {
    if (!JOURNALED_TOGETHER.includes(opOf(p.row.cells))) continue;
    const id = p.description ? text(p.description.id) : text(state.byCode.get(p.row.cells.reference_code)?.id);
    if (!id) continue;
    byRecord.set(id, [...(byRecord.get(id) ?? []), p]);
  }
  const decisionOfRecord = new Map<string, string>();
  for (const [id, rows] of byRecord) {
    const cites = [...new Set(rows.map((p) => p.row.cells.task))];
    if (cites.length === 1) {
      if (cites[0] !== "") decisionOfRecord.set(id, cites[0]);
      continue;
    }
    const code = text(rows[0].description?.reference_code) || rows[0].row.cells.reference_code;
    const named = cites.map((c) => (c === "" ? "none" : c)).join(", ");
    for (const p of rows) {
      no(p, `the rows of ${code} cite different tasks (${named}), and the record's changes go into one changelog row: ` +
        "put the rows of each task in a separate change file");
    }
  }

  return {
    tally: tallyTasks(citing.map((p) => ({ task: p.row.cells.task })), state.decisions),
    unsettled,
    decisionOfRecord,
    cited: [...accepted.values()],
  };
}

// @version v0.12.0
