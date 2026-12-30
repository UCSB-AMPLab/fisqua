/**
 * Cataloguing queries — whether a ruling can be carried out, and on what
 *
 * This module deals with reading the approved ruling of a reading or
 * name-form query task from the task's stored row: whether it can be
 * carried out at all, and which targets it covers. Two callers carry
 * rulings out, and both read them here, so they agree: the query's own
 * page, from which an administrator applies a name form to the records
 * (`./apply.server.ts`), and the change files an operator writes
 * (`scripts/lib/cli/task-citations.ts`). It is pure: each caller reads
 * the rows its own way and passes them in.
 *
 * `readStoredRuling` parses the task's payload and ruling as its kind of
 * query. A name form ruled for a group (one ruling submitted for every
 * query of a group key) is read against its cover, `coveredTargets`: the
 * task's own targets, then those of every other task of the recorded set
 * (`query_tasks.ruled_with`) that still records the same set, is done,
 * and holds a result identical to the task's. One sent back, withdrawn,
 * still open, ruled again alone, or edited at approval is left out, and
 * so are other queries sharing the group key. The ruling's `appliesTo`
 * is cut to that cover, so a target outside it is dropped, never a
 * reason to refuse. `ruledWithOthers` gives the ids of the other tasks,
 * which the caller reads and passes as `others`.
 *
 * `standingProblem` says why a task's ruling cannot be carried out: it
 * is not a task of the workspace, it is not a reading or name-form
 * query, it is not done, it was not approved (as submitted or with
 * changes), or its ruling cannot be read as its kind. A task is closed
 * once done (migration 0140's trigger), so what was read holds.
 *
 * @version v0.12.0
 */

import {
  parseQueryPayload,
  parseRulingPayload,
  targetKey,
  type QueryPayload,
  type QueryTarget,
  type RulingPayload,
  type TargetName,
} from "../decisions/queries/schemas";

/** The kinds of task whose rulings are carried out. */
const CITABLE_KINDS = ["records.reading", "authorities.reading", "records.name-form", "authorities.name-form"];

/** A task with its payload and ruling read as its kind of query. */
export interface CitedTask {
  id: string;
  tenantId: string;
  /** The task's kind (`records.reading`, …). */
  taskKind: string;
  /** The kind of query: `reading` or `name-form`; empty for a task that is not a query. */
  kind: string;
  state: string;
  reviewOutcome: string | null;
  /** The ruling's outcome, for the report. */
  ruling: string | null;
  payload?: QueryPayload;
  rulingPayload?: RulingPayload;
  /** Why the payload or the ruling could not be read as the kind. */
  unreadable?: string;
}

/** A task joined to its `query_tasks` row, as stored; the last four are null for a task that is not a query. */
export interface StoredQueryTask {
  id: string;
  tenantId: string;
  taskKind: string;
  state: string;
  reviewOutcome: string | null;
  result: string | null;
  queryKind: string | null;
  payload: string | null;
  ruledWith: string | null;
}

const listOf = (json: string): unknown[] => {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed : [];
};

/** The ids of the other tasks a name-form task was ruled with in one group move; empty when it was ruled alone, or has no ruling. */
export function ruledWithOthers(task: Pick<StoredQueryTask, "id" | "queryKind" | "ruledWith" | "result">): string[] {
  if (task.queryKind !== "name-form" || !task.ruledWith || task.result === null) return [];
  try {
    return listOf(task.ruledWith).filter((x): x is string => typeof x === "string" && x !== task.id);
  } catch {
    return [];
  }
}

/** The cover of a task ruled with others in one group move (module header): its own targets, then theirs. */
export function coveredTargets(
  own: readonly QueryTarget[],
  task: { ruledWith: string; result: string },
  others: readonly Pick<StoredQueryTask, "state" | "result" | "payload" | "ruledWith">[],
): QueryTarget[] {
  const out = [...own];
  const seen = new Set(own.map(targetKey));
  const set = JSON.stringify([...listOf(task.ruledWith)].sort());
  const same = JSON.stringify(JSON.parse(task.result));
  for (const other of others) {
    if (other.state !== "done" || other.result === null || other.ruledWith === null || other.payload === null) continue;
    if (JSON.stringify(JSON.parse(other.result)) !== same) continue;
    const theirs: unknown = JSON.parse(other.ruledWith);
    if (!Array.isArray(theirs) || JSON.stringify([...theirs].sort()) !== set) continue;
    const payload = parseQueryPayload("name-form", JSON.parse(other.payload));
    if (!payload.ok) continue;
    for (const t of payload.value.targets) {
      if (seen.has(targetKey(t))) continue;
      seen.add(targetKey(t));
      out.push(t);
    }
  }
  return out;
}

/** The task's payload and ruling read as its kind of query; `others` are the tasks `ruledWithOthers` names. */
export function readStoredRuling(task: StoredQueryTask, others: readonly StoredQueryTask[]): CitedTask {
  const kind = task.queryKind ?? "";
  const out: CitedTask = {
    id: task.id,
    tenantId: task.tenantId,
    taskKind: task.taskKind,
    kind,
    state: task.state,
    reviewOutcome: task.reviewOutcome,
    ruling: null,
  };
  if (kind !== "reading" && kind !== "name-form") return out;
  try {
    const payload = parseQueryPayload(kind, JSON.parse(task.payload ?? ""));
    if (!payload.ok) {
      out.unreadable = payload.problems.join("; ");
      return out;
    }
    if (kind === "name-form" && task.ruledWith && task.result !== null) {
      payload.value.targets = coveredTargets(payload.value.targets, { ruledWith: task.ruledWith, result: task.result }, others);
    }
    out.payload = payload.value;
    if (task.result === null) return out;
    let raw = JSON.parse(task.result) as Record<string, unknown>;
    if (kind === "name-form" && Array.isArray(raw.appliesTo)) {
      const cover = new Set(payload.value.targets.map(targetKey));
      raw = { ...raw, appliesTo: (raw.appliesTo as TargetName[]).filter((t) => cover.has(targetKey(t))) };
    }
    const ruling = parseRulingPayload(kind, payload.value, raw);
    if (!ruling.ok) out.unreadable = ruling.problems.join("; ");
    else {
      out.rulingPayload = ruling.value;
      out.ruling = ruling.value.outcome;
    }
  } catch (e) {
    out.unreadable = e instanceof Error ? e.message : String(e);
  }
  return out;
}

/** Why the ruling of task `id` cannot be carried out (module header); null when it can. */
export function standingProblem(id: string, t: CitedTask | undefined): string | null {
  if (!t) return `task ${id} is not a task of this workspace`;
  if (!CITABLE_KINDS.includes(t.taskKind) || (t.kind !== "reading" && t.kind !== "name-form")) {
    return `task ${id} is not a reading or name-form query; only an approved query can be cited`;
  }
  if (t.state !== "done") return `task ${id} is ${t.state.replace("_", " ")}, not done: only an approved ruling can be carried out`;
  if (t.reviewOutcome !== null && t.reviewOutcome !== "approved" && t.reviewOutcome !== "edited") {
    return `task ${id} was not approved`;
  }
  if (t.unreadable || !t.payload || !t.rulingPayload) return `task ${id}'s ruling cannot be read: ${t.unreadable ?? "no ruling"}`;
  return null;
}

// @version v0.12.0
