/**
 * Scripts — the rulings an authorities change file cites
 *
 * This module deals with the `decision` column of an authorities change
 * file (`./change-file.ts`), kept apart from the reviewer's free-text
 * `evidence`: a row that carries out a cataloguing query's ruling names
 * the query's id there. `./plan.ts` calls `planAuthorityCitations` once
 * every row is planned.
 *
 * No decision can be cited until cataloguing queries return as tasks
 * (`../cli/decision-citations.ts`): a `record-split` row that cites one
 * is refused as below, and `standingProblem` refuses every other row
 * whose `decision` is not empty, so none of the checks after it is
 * reached. They are kept for the tasks that will carry rulings: the
 * decision is to exist, belong to the file's federation and to its
 * workspace or the shared space, be ruled and read as its kind, and the
 * row's operation must fit the decision's kind:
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
 *   - `authority-structure` is carried out by the structure operations.
 *     A `join` is cited by `merge-entity` rows (a join of people) or
 *     `merge-place` rows (a join of places) whose record and target are
 *     both records of the ruling. A `split` is cited by the moves that
 *     split the ruled record, `move-link`, `move-function` and
 *     `copy-function` rows whose `authority_code` is the ruled record and
 *     whose every target is a record made citing the same decision:
 *     either a new record (`new:<key>`) of a `create-entity` row of this
 *     file that cites it, or an existing entity whose create changelog
 *     row cites it (`createdCiting`), made by an earlier file, so a split
 *     can be done in two files, the creates first and the moves after.
 *     The SQL file guards that each such creation row still cites the
 *     decision. A move to any other existing record under a split is
 *     refused. The `create-entity` rows of a split cite it on their own,
 *     and only the split of a person (an entity record). A `keep` changes
 *     nothing, so no row can cite it.
 *   - a `record-split` row cannot cite a decision: it records a split
 *     made before, and the citation goes on the split's create-entity
 *     and move rows.
 *   - any other operation cannot cite a decision.
 *
 * A row already refused for another reason is not checked against the
 * ruling.
 *
 * The merges of a file are composed together (`../entity-merges.ts`,
 * and the place merges in `./places.ts`), and their changelog rows, the
 * link repoints among them, are not one row's: every `merge-entity` row
 * of a file cites the same decision, or none does, and likewise every
 * `merge-place` row. Otherwise each merge row is refused, with a message
 * saying to put the merges of each decision in a separate change file.
 * The link moves from one record to one other are recorded in one
 * ledger row (`./ledger.ts`), so they cite one decision or none.
 * Every other changelog row the file writes is one row's, and carries
 * that row's decision (`decisionOf`). The ledger rows a cited row writes
 * (a merge, a split) carry the decision in their `detail` as `decision`.
 *
 * The report counts, per decision cited, the rows that cite it, and
 * lists apart the rows citing a ruling that is not settled.
 *
 * @version v0.10.0
 */

import {
  checkValueCitation,
  standingProblem,
  tallyDecisions,
  type CitedDecision,
  type DecisionTally,
  type FieldChange,
  type UnsettledRow,
  type ValueCitation,
} from "../cli/decision-citations";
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
  /** Per decision cited: the rows that cite it. */
  tally: DecisionTally[];
  /** The rows citing a ruling that is not settled. */
  unsettled: UnsettledRow[];
  /** The decision each row cites, for the changelog rows it writes. */
  decisionOf: Map<ChangeRow, string>;
  /** The decision every merge-entity row of the file cites, or null. */
  mergeDecision: string | null;
  /** The decision every merge-place row of the file cites, or null. */
  placeMergeDecision: string | null;
  /** The decisions cited that the plan accepted, for the opening guards. */
  cited: CitedDecision[];
  /** The records an earlier file made citing a split that this file's moves go to, for the guards on their creation rows. */
  madeEarlier: Array<{ entityId: string; decisionId: string }>;
}

export interface CitationState {
  tenantId: string;
  federationId: string;
  decisions: Map<string, CitedDecision>;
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
  /** For each entity a split move names by code: the decisions its create changelog row cites. */
  createdCiting: Map<string, Set<string>>;
}

/** A stored or planned value as text: NULL is empty. */
const shownValue = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** The planner's changes of a row, by column, as fields changed from their value before to their value after. */
function fieldsOf(changes: Record<string, { old: unknown; new: unknown }>): FieldChange[] {
  return Object.entries(changes).map(([field, c]) => ({ field, before: shownValue(c.old), after: shownValue(c.new) }));
}

/** Checks every row that cites a decision, and the merge rows together (module header). */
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
  const accepted = new Map<string, CitedDecision>();
  const decisionOf = new Map<ChangeRow, string>();
  const citing = plans.filter((p) => p.row.cells.decision !== "");
  const idOf = (code: string) => text(state.byCode.get(code)?.id);
  const madeEarlier = new Map<string, { entityId: string; decisionId: string }>();

  for (const p of citing) {
    const c = p.row.cells;
    const id = c.decision;
    const op = c.op;
    if (op === "record-split") {
      no(p, "a record-split row cannot cite a decision: the citation goes on the split's create-entity and move rows");
      continue;
    }
    const d = state.decisions.get(id);
    const standing = standingProblem(id, d, { federationId: state.federationId, tenantId: state.tenantId, shared: true });
    if (standing) { no(p, standing); continue; }
    const structural = d!.kind === "authority-structure";
    if (VALUE_OPS.includes(op) && structural) {
      no(p, `decision ${id} rules on an authority's structure, which a ${op} row does not carry out`);
      continue;
    }
    if (STRUCTURE_OPS.includes(op) && !structural) {
      no(p, `decision ${id} is a ${d!.kind} query, which a ${op} row does not carry out`);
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
        unsettled.push({ line: p.row.line, decision: id, record: c.description_code ? `${c.description_code} ${c.authority_code}` : c.authority_code, field: citation.fields.map((f) => f.field).join(" "), note: c.changelog_note });
      }
    } else {
      const r = d!.rulingPayload as AuthorityStructureRuling;
      const entityIds = r.records.filter((x) => x.recordType === "entity").map((x) => x.id);
      const codes = r.records.map((x) => x.referenceCode).join(", ");
      if (r.outcome === "keep") { no(p, `decision ${id} is ruled keep, which changes nothing: no row can cite it`); continue; }
      if (MERGE_OPS.includes(op)) {
        if (r.outcome !== "join") { no(p, `a ${op} row carries out a join; decision ${id} is ruled ${r.outcome}`); continue; }
        const [target] = targetCodes(p.row);
        // A merge of people names entities of the ruling; a merge of places, places of it.
        const place = op === "merge-place";
        const ids = r.records.filter((x) => x.recordType === (place ? "place" : "entity")).map((x) => x.id);
        const resolve = (code: string) => (place ? text(state.placesByCode.get(code)?.id) : idOf(code));
        if (!ids.includes(resolve(c.authority_code)) || !ids.includes(resolve(target))) {
          no(p, `decision ${id} joins ${codes}; this row merges ${c.authority_code} into ${target}`);
          continue;
        }
      } else {
        if (r.outcome !== "split") { no(p, `a ${op} row carries out a split; decision ${id} is ruled ${r.outcome}`); continue; }
        if (op === "create-entity") {
          // The record a split makes, which this file's moves or a later file's go to: only a person's split makes one.
          if (r.records.length !== 1 || r.records[0].recordType !== "entity") {
            no(p, `decision ${id} splits ${codes}, a place: a create-entity row cites only the split of a person`);
            continue;
          }
        } else {
          if (!entityIds.includes(idOf(c.authority_code)) || r.records.length !== 1) {
            no(p, `decision ${id} splits ${codes}; this row acts on ${c.authority_code}`);
            continue;
          }
          // Each move goes to a record made citing the same decision: by a create-entity row of this
          // file, or by an earlier file, whose create changelog row cites it.
          const made = (code: string) =>
            code.startsWith(NEW)
              ? citing.some((x) => x.row.cells.op === "create-entity" && x.row.cells.decision === id && `${NEW}${x.row.cells.new_key}` === code)
              : (state.createdCiting.get(idOf(code))?.has(id) ?? false);
          const elsewhere = targetCodes(p.row).filter((code) => !made(code));
          if (elsewhere.length > 0) {
            no(p, `decision ${id} splits ${codes}: its moves go to a record made citing ${id}, by a create-entity row of this file (new:<key>) or of an earlier one, not to ${elsewhere.join(", ")}`);
            continue;
          }
          for (const code of targetCodes(p.row)) if (!code.startsWith(NEW)) madeEarlier.set(`${idOf(code)}|${id}`, { entityId: idOf(code), decisionId: id });
        }
      }
    }
    accepted.set(id, d!);
    decisionOf.set(p.row, id);
  }

  // The merges of each kind are composed together: one decision for all of them, or none.
  const oneDecision = (op: string): string | null => {
    const merges = plans.filter((p) => p.row.cells.op === op);
    const cites = [...new Set(merges.map((p) => p.row.cells.decision))];
    if (cites.length > 1) {
      const named = cites.map((x) => (x === "" ? "none" : x)).join(", ");
      for (const p of merges) {
        no(p, `the merge rows of the file cite different decisions (${named}), and the merges are written together: ` +
          "put the merges of each decision in a separate change file");
      }
    }
    return cites.length === 1 && cites[0] !== "" ? cites[0] : null;
  };
  const mergeDecision = oneDecision("merge-entity");
  const placeMergeDecision = oneDecision("merge-place");

  // The link moves from one record to one other share one ledger row, which carries one decision.
  const splitGroups = new Map<string, PlannedRow[]>();
  for (const p of plans) {
    if (p.row.cells.op !== "move-link") continue;
    const [target] = targetCodes(p.row);
    if (!target) continue;
    const key = JSON.stringify([p.row.cells.authority_code, target]);
    splitGroups.set(key, [...(splitGroups.get(key) ?? []), p]);
  }
  for (const [key, rows] of splitGroups) {
    const cites = [...new Set(rows.map((p) => p.row.cells.decision))];
    if (cites.length < 2) continue;
    const [from, to] = JSON.parse(key) as [string, string];
    const named = cites.map((x) => (x === "" ? "none" : x)).join(", ");
    for (const p of rows) {
      no(p, `the moves from ${from} to ${to} cite different decisions (${named}), and they are recorded in one ledger row: ` +
        "cite the same decision on each, or put them in separate change files");
    }
  }

  return {
    tally: tallyDecisions(citing.map((p) => ({ decision: p.row.cells.decision })), state.decisions),
    unsettled,
    decisionOf,
    mergeDecision,
    placeMergeDecision,
    cited: [...accepted.values()],
    madeEarlier: [...madeEarlier.values()],
  };
}

// @version v0.10.0
