/**
 * Scripts — change files that cite a ruling
 *
 * This module deals with what the two change-file formats (descriptions
 * and authorities) share when a row cites a cataloguing query's ruling
 * in its `decision` column: reading the cited decisions, deciding
 * whether a decision can be cited at all, checking that a row that
 * changes a field's value carries out what the ruling says, the opening
 * guards that hold each cited decision to the state the plan read, and
 * the report's tally of rows per decision. What is particular to each
 * format (which operations fit which kinds, how a row names its record,
 * the structure rulings) lives with the format, in
 * `../descriptions-cli/decisions.ts` and `../authorities-cli/decisions.ts`.
 *
 * No decision can be cited. Migration 0135 dropped the queries' storage
 * from the decisions queue (`pending_decisions.ruling_payload` and
 * `superseded_by` among it), and cataloguing queries are to return as
 * tasks. Until then `standingProblem` refuses every row whose
 * `decision` cell is not empty, with `DECISION_CITATIONS_UNAVAILABLE`,
 * and the plan reads no decision: `noCitedDecisions` gives the empty
 * map the formats' planners take. The column stays in both formats'
 * headers, so a file that has it, empty, reads and applies as before,
 * and every changelog row it writes reads `decision_id` NULL. A file
 * with any refusal writes nothing, so no row can carry a decision.
 *
 * The checks below are kept for the tasks that will carry rulings, and
 * no plan reaches them now: they read a decision as `CitedDecision`,
 * with its payload and ruling payload already parsed as its kind
 * (`parseQueryPayload`, `parseRulingPayload` in
 * `app/lib/decisions/queries/schemas.ts`), and none reads D1.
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
 * form as a whole word (`applyNameForm`): a variant counts only where no
 * letter, combining mark or digit touches it on either side, so a
 * decomposed accent belongs to the word it sits on. Nothing else may
 * differ.
 *
 * Values are compared exactly, line endings aside (`\r\n` reads as
 * `\n`); the authorities format compares names after NFC, and passes
 * `nfc` for it.
 *
 * Writing. A changelog row a cited row writes would carry the decision
 * in `decision_id`: `citing` gives the column for an insert the format
 * composes itself, and `citingComposer` wraps a Drizzle composer so that
 * every changelog insert composed through it carries the decision, for
 * the app's merge composers, which take a composer and insert their own
 * changelog rows. With no decision, as every row has now, `citing` adds
 * nothing and `citingComposer` gives the composer itself.
 *
 * @version v0.10.0
 */

import {
  ENTITY_LINK,
  isDateQuery,
  nameFormTargets,
  type NameFormRuling,
  type QueryPayload,
  type QueryTarget,
  type ReadingRuling,
  type RulingPayload,
} from "../../../app/lib/decisions/queries/schemas";
import { changelog } from "../../../app/db/schema";

/** The column a row cites a ruling in. */
export const DECISION_COLUMN = "decision";

/** Why a row that cites a decision is refused (module header). */
export const DECISION_CITATIONS_UNAVAILABLE = "decision citations are unavailable until cataloguing queries return as tasks";

/** A decision a file cites, with its payloads read as its kind. */
export interface CitedDecision {
  id: string;
  federationId: string;
  tenantId: string | null;
  kind: string;
  status: string;
  ruling: string | null;
  payload?: QueryPayload;
  rulingPayload?: RulingPayload;
}

/** The decisions a plan reads: none, since no decision can be cited (module header). */
export const noCitedDecisions = (): Map<string, CitedDecision> => new Map();

/**
 * Why decision `id` cannot be cited by a file acting in `scope`: always
 * `DECISION_CITATIONS_UNAVAILABLE` (module header). The planners call it
 * first for every row that cites a decision, so the row is refused
 * before any check reads the decision.
 */
export function standingProblem(
  _id: string,
  _d: CitedDecision | undefined,
  _scope: { federationId: string; tenantId: string; shared: boolean },
): string | null {
  return DECISION_CITATIONS_UNAVAILABLE;
}

/** The `decision_id` of a changelog insert: the decision, or nothing when the row cites none. */
export const citing = (decisionId: string | null | undefined): { decisionId?: string } => (decisionId ? { decisionId } : {});

/**
 * A composer whose changelog inserts carry `decisionId`; every other
 * statement composes as through `db`. With no decision, `db` itself.
 */
export function citingComposer<T extends object>(db: T, decisionId: string | null | undefined): T {
  if (!decisionId) return db;
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== "insert" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
      return (table: unknown) => {
        const builder = (value as (t: unknown) => { values: (v: unknown) => unknown }).call(target, table);
        if (table !== changelog) return builder;
        const stamp = (v: unknown) => ({ ...(v as Record<string, unknown>), decisionId });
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

/** `value` with `passage`, which must occur in it exactly once, replaced by `replacement`; null when it does not occur once. */
export function replacePassage(value: string, passage: string, replacement: string): string | null {
  const at = value.indexOf(passage);
  if (at < 0 || value.indexOf(passage, at + 1) >= 0) return null;
  return value.slice(0, at) + replacement + value.slice(at + passage.length);
}

const escapeRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `value` with every variant, as a whole word, replaced by `form`; the longer variants are tried first. */
export function applyNameForm(value: string, variants: readonly string[], form: string): string {
  const alternatives = [...new Set(variants)].sort((a, b) => b.length - a.length).map(escapeRegExp);
  if (alternatives.length === 0) return value;
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${alternatives.join("|")})(?![\\p{L}\\p{M}\\p{N}])`, "gu");
  return value.replace(pattern, () => form);
}

function sameTarget(t: QueryTarget, c: ChangeTarget): boolean {
  if (t.recordType === ENTITY_LINK || c.recordType === ENTITY_LINK) {
    return t.recordType === ENTITY_LINK && c.recordType === ENTITY_LINK &&
      t.referenceCode === c.referenceCode && t.entityCode === c.entityCode && t.role === c.role;
  }
  return t.recordType === c.recordType && t.id === c.id;
}

const shown = (v: string) => JSON.stringify(v.length > 200 ? `${v.slice(0, 200)}…` : v);

/** Checks a row that changes values against the ruling of a `reading` query. */
export function checkReading(d: CitedDecision, c: ValueCitation, opts: { nfc?: boolean } = {}): CitationCheck {
  const payload = d.payload!;
  const r = d.rulingPayload as ReadingRuling;
  const norm = (v: string) => (opts.nfc ? breaks(v).normalize("NFC") : breaks(v));
  const problems: string[] = [];
  const own = payload.targets.filter((t) => sameTarget(t, c.target));
  if (own.length === 0) return { problems: [`decision ${d.id} rules on another record`], unsettled: false };
  const dated = isDateQuery(payload);
  const covers = (field: string) => own.find((t) => t.field === field) ?? (dated && field === "date_certainty" ? own[0] : undefined);
  for (const f of c.fields) {
    const t = covers(f.field);
    if (!t) problems.push(`decision ${d.id} does not rule on ${f.field} of this record`);
  }
  if (problems.length > 0) return { problems, unsettled: false };
  if (r.outcome === "not-settled") {
    if (!c.note.trim()) problems.push(`decision ${d.id} is ruled not settled: the row says in changelog_note what it does instead`);
    return { problems, unsettled: true };
  }
  for (const f of c.fields) {
    const after = norm(f.after);
    if (dated && f.field !== "date_expression") {
      if (!("date" in r) || !r.date) {
        problems.push(`decision ${d.id} is ruled ${r.outcome} and gives no date: only the date_expression row can cite it`);
        continue;
      }
      const want = f.field === "date_start" ? r.date.dateStart : f.field === "date_end" ? r.date.dateEnd : r.date.dateCertainty;
      if (after !== (want ?? "")) problems.push(`${f.field} is ${shown(f.after)}; decision ${d.id} rules it ${shown(want ?? "")}`);
      continue;
    }
    const t = covers(f.field)!;
    if (t.passage === undefined) {
      if (after !== norm(r.text)) problems.push(`${f.field} is ${shown(f.after)}; decision ${d.id} rules the field ${shown(r.text)}`);
      continue;
    }
    if (f.before === null) continue;
    const want = replacePassage(norm(f.before), norm(t.passage), norm(r.text));
    if (want === null) {
      problems.push(`the passage ${shown(t.passage)} that decision ${d.id} rules on does not occur exactly once in ${f.field} as it stands`);
      continue;
    }
    if (after !== want) problems.push(`${f.field} is ${shown(f.after)}; decision ${d.id} replaces the passage ${shown(t.passage)} with ${shown(r.text)}, giving ${shown(want)}`);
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
  d: CitedDecision,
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
export function checkNameForm(d: CitedDecision, c: ValueCitation, opts: { nfc?: boolean } = {}): CitationCheck {
  const r = d.rulingPayload as NameFormRuling;
  const norm = (v: string) => (opts.nfc ? breaks(v).normalize("NFC") : breaks(v));
  const applies = nameFormTargets(d.payload!, r).filter((t) => sameTarget(t, c.target));
  const problems: string[] = [];
  for (const f of c.fields) {
    if (!applies.some((t) => t.field === f.field)) {
      problems.push(`decision ${d.id} does not apply its name form to ${f.field} of this record`);
      continue;
    }
    if (f.before === null) continue;
    const want = applyNameForm(norm(f.before), r.variants.map(norm), norm(r.form));
    if (norm(f.after) !== want) {
      problems.push(`${f.field} is ${shown(f.after)}; decision ${d.id} replaces ${r.variants.map((v) => JSON.stringify(v)).join(", ")} with ${JSON.stringify(r.form)}, giving ${shown(want)}`);
    }
  }
  return { problems, unsettled: false };
}

/** Checks a row that changes values against its decision's kind: `reading` or `name-form`. */
export function checkValueCitation(d: CitedDecision, c: ValueCitation, opts: { nfc?: boolean } = {}): CitationCheck {
  return d.kind === "reading" ? checkReading(d, c, opts) : checkNameForm(d, c, opts);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface DecisionTally {
  id: string;
  kind: string;
  ruling: string | null;
  /** How many rows of the file cite it. */
  rows: number;
}

/** A row citing a ruling that is not settled, listed apart for the operator. */
export interface UnsettledRow {
  line: number;
  decision: string;
  record: string;
  field: string;
  note: string;
}

/** Per decision the file cites, in the order first cited: how many rows cite it. */
export function tallyDecisions(cited: Array<{ decision: string }>, decisions: Map<string, CitedDecision>): DecisionTally[] {
  const out = new Map<string, DecisionTally>();
  for (const { decision } of cited) {
    if (!decision) continue;
    const d = decisions.get(decision);
    const t = out.get(decision) ?? { id: decision, kind: d?.kind ?? "", ruling: d?.ruling ?? null, rows: 0 };
    t.rows += 1;
    out.set(decision, t);
  }
  return [...out.values()];
}

/** The report's sections on the decisions cited, in Markdown. */
export function decisionsMarkdown(tally: DecisionTally[], unsettled: UnsettledRow[], cell: (v: unknown) => string): string[] {
  return [
    "## Decisions cited",
    "",
    ...(tally.length === 0 ? ["None."] : [
      "| Decision | Kind | Ruling | Rows |",
      "|---|---|---|---|",
      ...tally.map((t) => `| ${cell(t.id)} | ${cell(t.kind)} | ${cell(t.ruling)} | ${t.rows} |`),
    ]),
    "",
    "## Rows citing a ruling that is not settled",
    "",
    ...(unsettled.length === 0 ? ["None."] : unsettled.map((u) =>
      `- line ${u.line}: ${cell(u.record)} ${cell(u.field)}, decision ${cell(u.decision)}: ${cell(u.note)}`)),
    "",
  ];
}

// @version v0.10.0
