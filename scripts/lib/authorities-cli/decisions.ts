/**
 * Scripts — the query tasks an authorities change file cites
 *
 * This module deals with the `task` column of an authorities change file
 * (`./change-file.ts`), kept apart from the reviewer's free-text
 * `evidence`: a row that carries out a query's approved ruling names
 * the query task there. `./plan.ts` reads the cited tasks
 * (`readCitedTasks` in `../cli/task-citations.ts`) and calls
 * `planAuthorityCitations` once every row is planned. The task must be
 * one that can be cited (`standingProblem`: a reading or name-form
 * query of the file's workspace, done, and approved as submitted or
 * with changes), in the authorities area (a query on descriptions is
 * carried out by a descriptions change file), and the row's operation
 * must fit its kind:
 *
 *   - `reading` and `name-form` are carried out by the value updates:
 *     `update-entity` and `update-place` on the ruled record, and
 *     `update-link` on the ruled link (an `entity-link` target, named by
 *     the description's code, the entity's code and the role). The
 *     fields and values checked are the ones the operation's own planner
 *     computed for the row (`changesOf`): each field it changes, from the
 *     value as stored to the value it writes, with `NULL` and the
 *     `current_*` columns read as that planner reads them, not decoded
 *     again here. Every field changed is one the ruling covers, and each
 *     new value is what the ruling makes of the value before
 *     (`checkValueCitation`, names compared after NFC). A row found done
 *     or "same" writes nothing, and is not checked against the ruling.
 *   - an authority's structure (a join carried out by `merge-entity` or
 *     `merge-place` rows, a split by `create-entity` and the moves) is
 *     ruled by authority-structure queries, which are not tasks yet; the
 *     checks for them are kept below, and a structure row that cites a
 *     reading or name-form task is refused.
 *   - a `record-split` row cannot cite a task: it records a split made
 *     before, and the citation goes on the split's create-entity and
 *     move rows.
 *   - any other operation cannot cite a task.
 *
 * A row already refused for another reason is not checked against the
 * ruling.
 *
 * The merges of a file are composed together (`../entity-merges.ts`,
 * and the place merges in `./places.ts`), and their changelog rows, the
 * link repoints among them, are not one row's: every `merge-entity` row
 * of a file cites the same task, or none does, and likewise every
 * `merge-place` row. Otherwise each merge row is refused, with a message
 * saying to put the merges of each task in a separate change file. The
 * link moves from one record to one other are recorded in one ledger
 * row (`./ledger.ts`), so they cite one task or none. Every other
 * changelog row the file writes is one row's, and carries that row's
 * task (`decisionOf`) in `cited_task_id`. The ledger rows a cited row
 * writes (a merge, a split) carry the task in their `detail` as `task`.
 *
 * The report counts, per task cited, the rows that cite it, and lists
 * apart the rows citing a ruling that is not settled.
 *
 * @version v0.12.0
 */

import {
  checkValueCitation,
  standingProblem,
  tallyTasks,
  type CitedTask,
  type TaskTally,
  type FieldChange,
  type UnsettledRow,
  type ValueCitation,
} from "../cli/task-citations";
import type { AuthorityStructureRuling } from "../../../app/lib/decisions/queries/schemas";
import { targetCodes, type ChangeRow } from "./change-file";

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** The value updates, which carry out readings and name forms. */
const VALUE_OPS = ["update-entity", "update-place", "update-link"];
/** The moves that split a record: each goes to a record the split makes. */
const SPLIT_OPS = ["move-link", "move-function", "copy-function"];
/** The merges, which carry out a join: of people and of places. */
const MERGE_OPS = ["merge-entity", "merge-place"];
/** The structure operations: a join's merges, and a split's moves and the records they make. */
const STRUCTURE_OPS = [...MERGE_OPS, ...SPLIT_OPS, "create-entity"];
const NEW = "new:";

/** What the plan needs of a row. */
interface PlannedRow {
  row: ChangeRow;
  status: string;
}

export interface AuthorityCitations {
  /** Per task cited: the rows that cite it. */
  tally: TaskTally[];
  /** The rows citing a ruling that is not settled. */
  unsettled: UnsettledRow[];
  /** The task each row cites, for the changelog rows it writes. */
  decisionOf: Map<ChangeRow, string>;
  /** The task every merge-entity row of the file cites, or null. */
  mergeDecision: string | null;
  /** The task every merge-place row of the file cites, or null. */
  placeMergeDecision: string | null;
  /** The tasks cited that the plan accepted. */
  cited: CitedTask[];
  /** The records an earlier file made citing a split that this file's moves go to, for the guards on their creation rows. */
  madeEarlier: Array<{ entityId: string; decisionId: string }>;
}

export interface CitationState {
  tenantId: string;
  federationId: string;
  decisions: Map<string, CitedTask>;
  /** Entities by code, as read. */
  byCode: Map<string, Record<string, string | number | null>>;
  /** Places by code, as read. */
  placesByCode: Map<string, Record<string, string | number | null>>;
  /**
   * The changes the planner of a value update (update-entity,
   * update-place, update-link) computed for the row, by column, each
   * from the value as stored to the value it writes: empty when it
   * writes none.
   */
  changesOf: (row: ChangeRow) => Record<string, { old: unknown; new: unknown }>;
  /** For each entity a split move names by code: the tasks its create changelog row cites. */
  createdCiting: Map<string, Set<string>>;
}

/** A stored or planned value as text: NULL is empty. */
const shownValue = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** The planner's changes of a row, by column, as fields changed from their value before to their value after. */
function fieldsOf(changes: Record<string, { old: unknown; new: unknown }>): FieldChange[] {
  return Object.entries(changes).map(([field, c]) => ({ field, before: shownValue(c.old), after: shownValue(c.new) }));
}

/** Checks every row that cites a task, and the merge rows together (module header). */
export function planAuthorityCitations(
  plans: PlannedRow[],
  state: CitationState,
  refuse: (where: string, reason: string) => void,
): AuthorityCitations {
  const ref = (r: ChangeRow) => `${r.file} line ${r.line}`;
  const no = (p: PlannedRow, reason: string) => {
    refuse(ref(p.row), reason);
    p.status = "refused";
  };
  const unsettled: UnsettledRow[] = [];
  const accepted = new Map<string, CitedTask>();
  const decisionOf = new Map<ChangeRow, string>();
  const citing = plans.filter((p) => p.row.cells.task !== "");
  const idOf = (code: string) => text(state.byCode.get(code)?.id);
  const madeEarlier = new Map<string, { entityId: string; decisionId: string }>();

  for (const p of citing) {
    const c = p.row.cells;
    const id = c.task;
    const op = c.op;
    if (op === "record-split") {
      no(p, "a record-split row cannot cite a task: the citation goes on the split's create-entity and move rows");
      continue;
    }
    const d = state.decisions.get(id);
    const standing = standingProblem(id, d);
    if (standing) { no(p, standing); continue; }
    if (!d!.taskKind.startsWith("authorities.")) {
      no(p, `task ${id} is a query on descriptions, which a descriptions change file carries out`);
      continue;
    }
    const structural = d!.kind === "authority-structure";
    if (VALUE_OPS.includes(op) && structural) {
      no(p, `task ${id} rules on an authority's structure, which a ${op} row does not carry out`);
      continue;
    }
    if (STRUCTURE_OPS.includes(op) && !structural) {
      no(p, `task ${id} is a ${d!.kind} query, which a ${op} row does not carry out`);
      continue;
    }
    if (!VALUE_OPS.includes(op) && !STRUCTURE_OPS.includes(op)) { no(p, `a ${op} row cannot carry out a ruling`); continue; }
    if (p.status === "refused") continue;

    if (!structural) {
      const fields = fieldsOf(state.changesOf(p.row));
      const citation: ValueCitation =
        op === "update-entity"
          ? { target: { recordType: "entity", id: idOf(c.authority_code) }, fields, note: c.changelog_note }
          : op === "update-place"
            ? { target: { recordType: "place", id: text(state.placesByCode.get(c.authority_code)?.id) }, fields, note: c.changelog_note }
            : { target: { recordType: "entity-link", referenceCode: c.description_code, entityCode: c.authority_code, role: c.role }, fields, note: c.changelog_note };
      const check = checkValueCitation(d!, citation, { nfc: true });
      if (check.problems.length > 0) { no(p, check.problems.join("; ")); continue; }
      if (check.unsettled) {
        unsettled.push({ line: p.row.line, task: id, record: c.description_code ? `${c.description_code} ${c.authority_code}` : c.authority_code, field: citation.fields.map((f) => f.field).join(" "), note: c.changelog_note });
      }
    } else {
      const r = d!.rulingPayload as AuthorityStructureRuling;
      const entityIds = r.records.filter((x) => x.recordType === "entity").map((x) => x.id);
      const codes = r.records.map((x) => x.referenceCode).join(", ");
      if (r.outcome === "keep") { no(p, `task ${id} is ruled keep, which changes nothing: no row can cite it`); continue; }
      if (MERGE_OPS.includes(op)) {
        if (r.outcome !== "join") { no(p, `a ${op} row carries out a join; task ${id} is ruled ${r.outcome}`); continue; }
        const [target] = targetCodes(p.row);
        // A merge of people names entities of the ruling; a merge of places, places of it.
        const place = op === "merge-place";
        const ids = r.records.filter((x) => x.recordType === (place ? "place" : "entity")).map((x) => x.id);
        const resolve = (code: string) => (place ? text(state.placesByCode.get(code)?.id) : idOf(code));
        if (!ids.includes(resolve(c.authority_code)) || !ids.includes(resolve(target))) {
          no(p, `task ${id} joins ${codes}; this row merges ${c.authority_code} into ${target}`);
          continue;
        }
      } else {
        if (r.outcome !== "split") { no(p, `a ${op} row carries out a split; task ${id} is ruled ${r.outcome}`); continue; }
        if (op === "create-entity") {
          // The record a split makes, which this file's moves or a later file's go to: only a person's split makes one.
          if (r.records.length !== 1 || r.records[0].recordType !== "entity") {
            no(p, `task ${id} splits ${codes}, a place: a create-entity row cites only the split of a person`);
            continue;
          }
        } else {
          if (!entityIds.includes(idOf(c.authority_code)) || r.records.length !== 1) {
            no(p, `task ${id} splits ${codes}; this row acts on ${c.authority_code}`);
            continue;
          }
          // Each move goes to a record made citing the same task: by a create-entity row of this
          // file, or by an earlier file, whose create changelog row cites it.
          const made = (code: string) =>
            code.startsWith(NEW)
              ? citing.some((x) => x.row.cells.op === "create-entity" && x.row.cells.task === id && `${NEW}${x.row.cells.new_key}` === code)
              : (state.createdCiting.get(idOf(code))?.has(id) ?? false);
          const elsewhere = targetCodes(p.row).filter((code) => !made(code));
          if (elsewhere.length > 0) {
            no(p, `task ${id} splits ${codes}: its moves go to a record made citing ${id}, by a create-entity row of this file (new:<key>) or of an earlier one, not to ${elsewhere.join(", ")}`);
            continue;
          }
          for (const code of targetCodes(p.row)) if (!code.startsWith(NEW)) madeEarlier.set(`${idOf(code)}|${id}`, { entityId: idOf(code), decisionId: id });
        }
      }
    }
    accepted.set(id, d!);
    decisionOf.set(p.row, id);
  }

  // The merges of each kind are composed together: one task for all of them, or none.
  const oneDecision = (op: string): string | null => {
    const merges = plans.filter((p) => p.row.cells.op === op);
    const cites = [...new Set(merges.map((p) => p.row.cells.task))];
    if (cites.length > 1) {
      const named = cites.map((x) => (x === "" ? "none" : x)).join(", ");
      for (const p of merges) {
        no(p, `the merge rows of the file cite different tasks (${named}), and the merges are written together: ` +
          "put the merges of each task in a separate change file");
      }
    }
    return cites.length === 1 && cites[0] !== "" ? cites[0] : null;
  };
  const mergeDecision = oneDecision("merge-entity");
  const placeMergeDecision = oneDecision("merge-place");

  // The link moves from one record to one other share one ledger row, which carries one task.
  const splitGroups = new Map<string, PlannedRow[]>();
  for (const p of plans) {
    if (p.row.cells.op !== "move-link") continue;
    const [target] = targetCodes(p.row);
    if (!target) continue;
    const key = JSON.stringify([p.row.cells.authority_code, target]);
    splitGroups.set(key, [...(splitGroups.get(key) ?? []), p]);
  }
  for (const [key, rows] of splitGroups) {
    const cites = [...new Set(rows.map((p) => p.row.cells.task))];
    if (cites.length < 2) continue;
    const [from, to] = JSON.parse(key) as [string, string];
    const named = cites.map((x) => (x === "" ? "none" : x)).join(", ");
    for (const p of rows) {
      no(p, `the moves from ${from} to ${to} cite different tasks (${named}), and they are recorded in one ledger row: ` +
        "cite the same task on each, or put them in separate change files");
    }
  }

  return {
    tally: tallyTasks(citing.map((p) => ({ task: p.row.cells.task })), state.decisions),
    unsettled,
    decisionOf,
    mergeDecision,
    placeMergeDecision,
    cited: [...accepted.values()],
    madeEarlier: [...madeEarlier.values()],
  };
}

// @version v0.12.0
