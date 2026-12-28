/**
 * Scripts — change files that cite a query task
 *
 * This module deals with what the two change-file formats (descriptions
 * and authorities) share when a row carries out the approved ruling of
 * a reading or name-form query task, naming the task's id in its `task`
 * column: reading the cited tasks, deciding whether a task can be cited
 * at all, checking that a row that changes a field's value carries out
 * what the ruling says, and the report's tally of rows per task. What
 * is particular to each format (which operations fit which kinds, how a
 * row names its record) lives with the format, in
 * `../descriptions-cli/decisions.ts` and `../authorities-cli/decisions.ts`.
 *
 * The column is `task` (`TASK_COLUMN`). The `decision` column of the
 * decisions queue is retired: a file whose header has it is refused, with
 * a message naming `task` (`RETIRED_DECISION_COLUMN`,
 * `retiredColumnProblem`).
 *
 * `readCitedTasks` reads the tasks a file cites, in the workspace, with
 * their query payload (`query_tasks`) and their ruling (the task's
 * `result`), in chunks of at most `TASK_CHUNK` ids. Whether a cited task
 * can be cited at all (`standingProblem`), and which targets a name form
 * ruled for a group covers, is the rule the query's own page uses too,
 * in `app/lib/queries/standing.ts`. The planners call `standingProblem`
 * first for every row that cites a task, so a row is refused before any
 * check reads the ruling. A task is closed once done (migration 0140's
 * trigger), so the state the plan read is the state at apply, and no
 * opening guard is needed for it.
 *
 * A row that changes values (`ValueCitation`) names its record and the
 * fields it changes, each with the value before (null when the format
 * does not say and the row writes nothing) and after. Against a
 * `reading` ruling (`checkReading`):
 *
 *   - every field is one of the query's targets on that record; a
 *     description's date query also covers `date_certainty`, which its
 *     ruling sets;
 *   - `keep-uncertain`, `omit`, `read-as`: the new value is the value
 *     before with the target's passage, which occurs in it exactly once,
 *     replaced by the ruling's `text`; for a whole-field target, the new
 *     value is the text. A date ruling's `date_start`, `date_end` and
 *     `date_certainty` rows carry its `dateStart`, `dateEnd` and
 *     `dateCertainty` (blank for none); a ruling without dates (`omit`)
 *     can be cited only by the `date_expression` row. That the
 *     expression, the bounds and the certainty each end as the ruling
 *     says, a row or no row, is checked record by record
 *     (`missingDateRows`);
 *   - `not-settled`: no value is checked; the row carries a
 *     `changelog_note`, and the report lists it apart.
 *
 * Against a `name-form` ruling (`checkNameForm`): every field is one of
 * the targets the ruling applies to (`nameFormTargets`), and the new
 * value is the value before with every variant replaced by the chosen
 * form as a whole word (`nameFormResult` in `app/lib/queries/passage.ts`,
 * which the run started from the query's page uses too). Nothing else
 * may differ. A value in which the variants overlap, so that applying
 * the form a second time would change it again, is refused.
 *
 * Values are compared exactly, line endings aside (`\r\n` reads as
 * `\n`); the authorities format compares names after NFC, and passes
 * `nfc` for it.
 *
 * Writing. A changelog row a cited row writes carries the task in
 * `cited_task_id` (migration 0151), apart from `task_id`, which names
 * the task whose own work a row records: `citing` gives the column for
 * an insert the format composes itself, and `citingComposer` wraps a
 * Drizzle composer so that every changelog insert composed through it
 * carries the task, for the app's merge composers, which take a composer
 * and insert their own changelog rows. With no task, `citing` adds
 * nothing and `citingComposer` gives the composer itself.
 *
 * @version v0.12.0
 */

import {
  ENTITY_LINK,
  isDateQuery,
  nameFormTargets,
  type NameFormRuling,
  type QueryTarget,
  type ReadingRuling,
} from "../../../app/lib/decisions/queries/schemas";
import { changelog } from "../../../app/db/schema";
import { applyNameForm, nameFormResult, nameList, replacePassage } from "../../../app/lib/queries/passage";
import { readStoredRuling, ruledWithOthers, standingProblem, type CitedTask, type StoredQueryTask } from "../../../app/lib/queries/standing";
import type { RowReader } from "../authority-links";
import { escapeSql } from "../sql";

export { applyNameForm, replacePassage, standingProblem, type CitedTask };

/** The column a row cites a query task in. */
export const TASK_COLUMN = "task";
/** The decisions queue's column, retired: a file that has it is refused. */
export const RETIRED_DECISION_COLUMN = "decision";

/** Why a file whose header has the retired `decision` column is refused. */
export function retiredColumnProblem(header: readonly string[]): string | null {
  return header.includes(RETIRED_DECISION_COLUMN)
    ? `the ${RETIRED_DECISION_COLUMN} column is retired: name the query task a row carries out in the ${TASK_COLUMN} column`
    : null;
}

/** At most this many task ids are read in one statement. */
export const TASK_CHUNK = 50;

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

const nullable = (v: unknown) => (v === null || v === undefined ? null : String(v));

/** The tasks of the workspace with these ids, joined to their query rows, as stored; ids that name none are absent. */
async function readStored(rows: RowReader, tenantId: string, ids: readonly string[]): Promise<Map<string, StoredQueryTask>> {
  const out = new Map<string, StoredQueryTask>();
  for (let i = 0; i < ids.length; i += TASK_CHUNK) {
    const list = ids.slice(i, i + TASK_CHUNK).map(escapeSql).join(", ");
    for (const r of await rows(
      "SELECT t.id, t.tenant_id, t.kind, t.state, t.review_outcome, t.result, q.query_kind, q.payload, q.ruled_with " +
        `FROM tasks t LEFT JOIN query_tasks q ON q.task_id = t.id WHERE t.tenant_id = ${escapeSql(tenantId)} AND t.id IN (${list})`,
    )) {
      out.set(text(r.id), {
        id: text(r.id),
        tenantId: text(r.tenant_id),
        taskKind: text(r.kind),
        state: text(r.state),
        reviewOutcome: nullable(r.review_outcome),
        result: nullable(r.result),
        queryKind: nullable(r.query_kind),
        payload: nullable(r.payload),
        ruledWith: nullable(r.ruled_with),
      });
    }
  }
  return out;
}

/** The tasks of the workspace a file cites, by id; ids that name none are absent. */
export async function readCitedTasks(rows: RowReader, tenantId: string, ids: readonly string[]): Promise<Map<string, CitedTask>> {
  const tasks = await readStored(rows, tenantId, [...new Set(ids.filter(Boolean))]);
  const others = await readStored(rows, tenantId, [...new Set([...tasks.values()].flatMap(ruledWithOthers))]);
  return new Map([...tasks].map(([id, task]) => [id, readStoredRuling(task, ruledWithOthers(task).flatMap((o) => others.get(o) ?? []))]));
}

/** The task ids a file's rows cite, for `readCitedTasks`. */
export const citedIds = (rows: ReadonlyArray<{ cells: Record<string, string> }>): string[] =>
  [...new Set(rows.map((r) => r.cells[TASK_COLUMN] ?? "").filter(Boolean))];

/** The `cited_task_id` of a changelog insert: the task, or nothing when the row cites none. */
export const citing = (taskId: string | null | undefined): { citedTaskId?: string } => (taskId ? { citedTaskId: taskId } : {});

/**
 * A composer whose changelog inserts carry `citedTaskId`; every other
 * statement composes as through `db`. With no task, `db` itself.
 */
export function citingComposer<T extends object>(db: T, taskId: string | null | undefined): T {
  if (!taskId) return db;
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== "insert" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
      return (table: unknown) => {
        const builder = (value as (t: unknown) => { values: (v: unknown) => unknown }).call(target, table);
        if (table !== changelog) return builder;
        const stamp = (v: unknown) => ({ ...(v as Record<string, unknown>), citedTaskId: taskId });
        return { values: (v: unknown) => builder.values(Array.isArray(v) ? v.map(stamp) : stamp(v)) };
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/** What a row changes names: a record by type and id, or a description's link to a person by its codes and role. */
export type ChangeTarget =
  | { recordType: "description" | "entity" | "place"; id: string }
  | { recordType: typeof ENTITY_LINK; referenceCode: string; entityCode: string; role: string };

export interface FieldChange {
  field: string;
  /** The value before; null when the row does not say and writes nothing. */
  before: string | null;
  after: string;
}

export interface ValueCitation {
  target: ChangeTarget;
  fields: FieldChange[];
  /** The row's `changelog_note`. */
  note: string;
}

export interface CitationCheck {
  problems: string[];
  /** Whether the ruling is `not-settled`: the report lists the row apart. */
  unsettled: boolean;
}

const breaks = (v: string) => v.replace(/\r\n/g, "\n");

function sameTarget(t: QueryTarget, c: ChangeTarget): boolean {
  if (t.recordType === ENTITY_LINK || c.recordType === ENTITY_LINK) {
    return t.recordType === ENTITY_LINK && c.recordType === ENTITY_LINK &&
      t.referenceCode === c.referenceCode && t.entityCode === c.entityCode && t.role === c.role;
  }
  return t.recordType === c.recordType && t.id === c.id;
}

const shown = (v: string) => JSON.stringify(v.length > 200 ? `${v.slice(0, 200)}…` : v);

/** Checks a row that changes values against the ruling of a `reading` query. */
export function checkReading(d: CitedTask, c: ValueCitation, opts: { nfc?: boolean } = {}): CitationCheck {
  const payload = d.payload!;
  const r = d.rulingPayload as ReadingRuling;
  const norm = (v: string) => (opts.nfc ? breaks(v).normalize("NFC") : breaks(v));
  const problems: string[] = [];
  const own = payload.targets.filter((t) => sameTarget(t, c.target));
  if (own.length === 0) return { problems: [`task ${d.id} rules on another record`], unsettled: false };
  const dated = isDateQuery(payload);
  const covers = (field: string) => own.find((t) => t.field === field) ?? (dated && field === "date_certainty" ? own[0] : undefined);
  for (const f of c.fields) {
    const t = covers(f.field);
    if (!t) problems.push(`task ${d.id} does not rule on ${f.field} of this record`);
  }
  if (problems.length > 0) return { problems, unsettled: false };
  if (r.outcome === "not-settled") {
    if (!c.note.trim()) problems.push(`task ${d.id} is ruled not settled: the row says in changelog_note what it does instead`);
    return { problems, unsettled: true };
  }
  for (const f of c.fields) {
    const after = norm(f.after);
    if (dated && f.field !== "date_expression") {
      if (!("date" in r) || !r.date) {
        problems.push(`task ${d.id} is ruled ${r.outcome} and gives no date: only the date_expression row can cite it`);
        continue;
      }
      const want = f.field === "date_start" ? r.date.dateStart : f.field === "date_end" ? r.date.dateEnd : r.date.dateCertainty;
      if (after !== (want ?? "")) problems.push(`${f.field} is ${shown(f.after)}; task ${d.id} rules it ${shown(want ?? "")}`);
      continue;
    }
    const t = covers(f.field)!;
    if (t.passage === undefined) {
      if (after !== norm(r.text)) problems.push(`${f.field} is ${shown(f.after)}; task ${d.id} rules the field ${shown(r.text)}`);
      continue;
    }
    if (f.before === null) continue;
    const want = replacePassage(norm(f.before), norm(t.passage), norm(r.text));
    if (want === null) {
      problems.push(`the passage ${shown(t.passage)} that task ${d.id} rules on does not occur exactly once in ${f.field} as it stands`);
      continue;
    }
    if (after !== want) problems.push(`${f.field} is ${shown(f.after)}; task ${d.id} replaces the passage ${shown(t.passage)} with ${shown(r.text)}, giving ${shown(want)}`);
  }
  return { problems, unsettled: false };
}

/**
 * The date fields a date ruling sets whose value the file leaves other
 * than the ruling's. Each of `date_expression`, `date_start`, `date_end`
 * and `date_certainty` ends as the new value of the row that cites the
 * ruling on it, or else as its stored value. The expression is ruled as
 * the value before with the target's passage replaced by the ruling's
 * text, or the text for a whole-field target. The value before is the
 * cited row's `current_value`; with no row it is the value the query
 * was filed on (the target's `currentValue`), so a stored expression
 * that already reads as ruled needs no row, and a text kept uncertain
 * that holds the passage is not marked twice; the bounds and the certainty as the
 * ruling's date gives them. Empty for a ruling that gives no date.
 */
export function missingDateRows(
  d: CitedTask,
  values: { stored: Record<string, string>; cited: Record<string, string>; citedBefore: Record<string, string> },
): Array<{ field: string; leaves: string; ruled: string }> {
  const r = d.rulingPayload as ReadingRuling;
  if (!isDateQuery(d.payload!) || !("date" in r) || !r.date) return [];
  const t = d.payload!.targets[0];
  // The value before: the cited row's current_value, or without a row the value the query was filed on, so a
  // stored expression that already reads as ruled holds.
  const before = breaks("date_expression" in values.citedBefore ? values.citedBefore.date_expression : t.currentValue);
  const expression = t.passage === undefined ? breaks(r.text) : replacePassage(before, breaks(t.passage), breaks(r.text));
  const ruled: Record<string, string> = {
    date_expression: expression ?? `the passage ${JSON.stringify(t.passage)} replaced by ${JSON.stringify(r.text)}`,
    date_start: r.date.dateStart ?? "", date_end: r.date.dateEnd ?? "", date_certainty: r.date.dateCertainty ?? "",
  };
  return Object.entries(ruled)
    .map(([field, want]) => ({ field, leaves: breaks(field in values.cited ? values.cited[field] : values.stored[field] ?? ""), ruled: want }))
    .filter((x) => x.leaves !== x.ruled);
}

/** Checks a row that changes values against a `name-form` ruling. */
export function checkNameForm(d: CitedTask, c: ValueCitation, opts: { nfc?: boolean } = {}): CitationCheck {
  const r = d.rulingPayload as NameFormRuling;
  const norm = (v: string) => (opts.nfc ? breaks(v).normalize("NFC") : breaks(v));
  const applies = nameFormTargets(d.payload!, r).filter((t) => sameTarget(t, c.target));
  const problems: string[] = [];
  for (const f of c.fields) {
    if (!applies.some((t) => t.field === f.field)) {
      problems.push(`task ${d.id} does not apply its name form to ${f.field} of this record`);
      continue;
    }
    if (f.before === null) continue;
    const want = nameFormResult(f.field, norm(f.before), { form: norm(r.form), variants: r.variants.map(norm) });
    if (want.tooLong) {
      problems.push(`the name form of task ${d.id} would make ${f.field} longer than a record can hold`);
      continue;
    }
    if (!want.settled) {
      problems.push(`the variants of task ${d.id} overlap in ${f.field}: correct this field by hand, in a row that cites no task`);
      continue;
    }
    // However the file spaces a list.
    const spaced = (v: string) => JSON.stringify(nameList(f.field, v) ?? v);
    if (spaced(norm(f.after)) !== spaced(want.value)) {
      problems.push(`${f.field} is ${shown(f.after)}; task ${d.id} replaces ${r.variants.map((v) => JSON.stringify(v)).join(", ")} with ${JSON.stringify(r.form)}, giving ${shown(want.value)}`);
    }
  }
  return { problems, unsettled: false };
}

/** Checks a row that changes values against its task's kind of query: `reading` or `name-form`. */
export function checkValueCitation(d: CitedTask, c: ValueCitation, opts: { nfc?: boolean } = {}): CitationCheck {
  return d.kind === "reading" ? checkReading(d, c, opts) : checkNameForm(d, c, opts);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface TaskTally {
  id: string;
  kind: string;
  ruling: string | null;
  /** How many rows of the file cite it. */
  rows: number;
}

/** A row citing a ruling that is not settled, listed apart for the operator. */
export interface UnsettledRow {
  line: number;
  task: string;
  record: string;
  field: string;
  note: string;
}

/** Per task the file cites, in the order first cited: how many rows cite it. */
export function tallyTasks(cited: Array<{ task: string }>, tasks: Map<string, CitedTask>): TaskTally[] {
  const out = new Map<string, TaskTally>();
  for (const { task } of cited) {
    if (!task) continue;
    const d = tasks.get(task);
    const t = out.get(task) ?? { id: task, kind: d?.kind ?? "", ruling: d?.ruling ?? null, rows: 0 };
    t.rows += 1;
    out.set(task, t);
  }
  return [...out.values()];
}

/** The report's sections on the tasks cited, in Markdown. */
export function tasksMarkdown(tally: TaskTally[], unsettled: UnsettledRow[], cell: (v: unknown) => string): string[] {
  return [
    "## Tasks cited",
    "",
    ...(tally.length === 0 ? ["None."] : [
      "| Task | Kind | Ruling | Rows |",
      "|---|---|---|---|",
      ...tally.map((t) => `| ${cell(t.id)} | ${cell(t.kind)} | ${cell(t.ruling)} | ${t.rows} |`),
    ]),
    "",
    "## Rows citing a ruling that is not settled",
    "",
    ...(unsettled.length === 0 ? ["None."] : unsettled.map((u) =>
      `- line ${u.line}: ${cell(u.record)} ${cell(u.field)}, task ${cell(u.task)}: ${cell(u.note)}`)),
    "",
  ];
}

// @version v0.12.0
