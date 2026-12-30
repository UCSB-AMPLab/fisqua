/**
 * Scripts — changing reference codes in the command line's descriptions
 *
 * This module deals with the `recode-description` operation of the
 * descriptions change file (`./change-file.ts`): the reference code of a
 * record changed, its id, parent, position, links, history, images and
 * preservation object left as they are. The editor never writes a code.
 * `readRecodeState` reads what the rows need beyond the descriptions
 * `./plan.ts` reads, `planRecodes` plans them, and `recodeStatements`
 * gives the statements `./statements.ts` adds for them.
 *
 * The file is planned as a whole, so records can exchange codes, and a
 * chain of records can each take the next one's. A file with a
 * `recode-description` row holds no other operation. A row is refused
 * when:
 *   - `fisqua_id`, `reference_code` or `new_code` is blank, or the row
 *     fills another operation's column;
 *   - no description of the tenant has the id, or its code is neither
 *     `reference_code` nor, for a row already applied, `new_code`;
 *   - `new_code` does not match the reference-code pattern a create is
 *     held to (`REFERENCE_CODE_PATTERN`), or is `reference_code`;
 *   - the record or the new code is named by an earlier row;
 *   - a description the file does not recode has the new code;
 *   - `legacy_ids` is not a JSON list;
 *   - the record's code is copied in another row (`CODE_COPIES`): a
 *     cataloguing volume, a media pipeline volume or one of its runs, or
 *     a capture delivery. These are found by the description's id, where
 *     the table has it, and by the present and the new code in the
 *     tenant. The copies name storage paths and scanner files, and would
 *     go on naming the other record. A record whose manifest is still to
 *     be written (`pending_manifests`) is refused as well, since the
 *     stored manifest was built with its present code;
 *   - an entry in cataloguing was promoted to the record: promoting and
 *     publishing its volume write the record's manifest at the address
 *     stored and under the code it has then;
 *   - the record has no parent and neither has a description of another
 *     workspace of the federation with the new code. The catalogue is
 *     published by fonds, and a fonds is found there by its code alone;
 *   - a preservation object of the tenant registered under the present
 *     or the new code is linked to no description: preservation intake
 *     would take it for the object of whichever record has the code. It
 *     has to be linked first. An object linked to a description is no
 *     obstacle, since intake finds it by its link. The object keeps its
 *     id and its registered code, and the plan says so.
 *
 * ## What is written
 *
 * Codes are unique in a tenant, and the unique index is checked as each
 * row is written, so an exchange cannot be written one record at a time.
 * There are two steps, in the one file D1 applies as a unit. First every
 * record takes a temporary code, `recode:` and its id; a code of the
 * pattern never has a colon, and an opening guard holds that no
 * description has one of these. This step leaves the version alone, so
 * the second step can be conditioned on the version read. Then each
 * record takes its new code in its own UPDATE, with its next version,
 * the acting user, and the code it leaves added to `legacy_ids` under
 * `former-reference-code`, unless it is there already. The code is
 * recorded even when another record now has it: the export leaves out a
 * former code in use, and it stays as history. It is not recorded when
 * another record of the federation has it as a former code already: the
 * federation is published together, and the export would give one old
 * address to two records. The plan prints a
 * line for each. The entries already in `legacy_ids` are kept, also when
 * one is the new code.
 *
 * Each record gets one `update` changelog row, with `referenceCode` and
 * `legacyIds` in its diff (`legacyIds` only when it changes). The
 * history page shows both. The row has no run id, and a revert reads the
 * changelog by run, so nothing reverts it: the way back is another file
 * that exchanges the codes again. A revert of an earlier import leaves
 * the record as it is, since its version is past that import's.
 *
 * The other descriptions of the federation that record one of the old or
 * new codes as a former code take a new version
 * (`formerCodeHoldersFollow` in `./statements.ts`), since the export
 * writes their former codes by which codes are in use.
 *
 * ## Done
 *
 * A record that has the new code is "already updated" when this file's
 * changelog row for it records the change from `reference_code` to
 * `new_code`, and is refused otherwise.
 *
 * ## What does not change
 *
 * `path_cache`, `root_description_id` and `parent_id` hold ids, and the
 * full-text index follows through its trigger. `local_identifier`, the
 * title, the position and `iiif_manifest_url` are left as they are: the
 * first three can be changed by other files or in the editor, and the
 * manifest at the address is brought into line by an `update-manifest`
 * row (`./images.ts`).
 *
 * @version v0.12.0
 */

import { FORMER_REFERENCE_PROVIDER, legacyIdsOf } from "../../../app/lib/export/former-codes.server";
import type { RowReader } from "../authority-links";
import { chunks, guard, idList } from "../authority-merges";
import { appendAll } from "../arrays";
import { escapeSql } from "../sql";
import { changedSince, foreignColumns, opOf, type DescriptionChangeRow } from "./change-file";
import { appendFormerCodes, legacyIsArray } from "./manifests";
import type { DescriptionsState, RowPlan, StoredDescription } from "./plan";

export const isRecode = (r: DescriptionChangeRow) => opOf(r.cells) === "recode-description";

/** The tables that hold a copy of a description's code, with the column naming the description where there is one. */
export const CODE_COPIES = [
  { table: "volumes", what: "a volume in cataloguing", byId: true, byCode: true },
  { table: "pipeline_volumes", what: "a volume of the media pipeline", byId: true, byCode: true },
  { table: "pipeline_run_volumes", what: "a run of the media pipeline", byId: false, byCode: true },
  { table: "capture_deliveries", what: "a capture delivery", byId: false, byCode: true },
  { table: "pending_manifests", what: "a manifest still to be written", byId: true, byCode: false },
] as const;

/** A preservation object of the tenant, linked to a record of the file or registered under one of its codes. */
export interface RegisteredObject {
  ocflId: string;
  code: string;
  descriptionId: string | null;
}

export interface RecodeState {
  /** The descriptions of the tenant that have a new code of the file, by that code. */
  holders: Map<string, string>;
  /** What names each description by its id, and what holds each code. */
  copiesById: Map<string, string[]>;
  copiesByCode: Map<string, string[]>;
  objects: RegisteredObject[];
  /** The records an entry in cataloguing was promoted to. */
  promoted: Set<string>;
  /** The descriptions without a parent of the federation's other workspaces that have a new code of the file, by that code. */
  fondsElsewhere: Map<string, { id: string; tenant: string }>;
  /** The records of the tenant that have a code the file changes as a former one, by that code. */
  formerHolders: Map<string, Array<{ id: string; code: string }>>;
}

/** A record's change of code. */
export interface RecodePlan {
  from: string;
  to: string;
  /** `legacy_ids` once the code it leaves is recorded, or null when it was already. */
  legacyIds: string | null;
  /** The other record that has the code it leaves as a former one, so that this one does not record it. */
  recordedBy: { id: string; code: string } | null;
  /** The preservation object linked to the record. */
  object: RegisteredObject | null;
}

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

/** The code a record has between the two steps: no code of the pattern has a colon. */
export const temporaryCode = (id: string) => `recode:${id}`;

const codesOf = (rows: DescriptionChangeRow[]) => rows.flatMap((r) => [r.cells.reference_code, r.cells.new_code]);

async function readIn(rows: RowReader, values: string[], query: (part: string) => string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const part of chunks([...new Set(values)].filter(Boolean), 100)) appendAll(out, await rows(query(idList(part))));
  return out;
}

/** The other workspaces of the tenant's federation, as a condition's list. */
const otherWorkspaces = (T: string) =>
  `SELECT m.id FROM tenants m WHERE m.id <> ${T} AND m.federation_id = (SELECT t.federation_id FROM tenants t WHERE t.id = ${T})`;

/**
 * The records of the tenant's federation that have one of the codes as a
 * former one. The codes go as one JSON list, so they are read once for each
 * thousand of them; `legacy_ids` that is no JSON list records nothing.
 */
export const formerHoldersQuery = (T: string, codes: string[]) =>
  "SELECT d.id AS id, d.reference_code AS code, CAST(json_extract(e.value, '$.id') AS TEXT) AS former FROM descriptions d, " +
  "json_each(CASE WHEN json_valid(d.legacy_ids) THEN CASE WHEN json_type(d.legacy_ids) = 'array' THEN d.legacy_ids ELSE '[]' END ELSE '[]' END) e " +
  `WHERE (d.tenant_id = ${T} OR d.tenant_id IN (${otherWorkspaces(T)})) AND d.legacy_ids LIKE ${escapeSql(`%${FORMER_REFERENCE_PROVIDER}%`)} AND CASE WHEN e.type = 'object' THEN ` +
  `json_extract(e.value, '$.provider') = ${escapeSql(FORMER_REFERENCE_PROVIDER)} AND ` +
  `CAST(json_extract(e.value, '$.id') AS TEXT) IN (SELECT value FROM json_each(${escapeSql(JSON.stringify(codes))})) ELSE 0 END ORDER BY d.id`;

/** What `recode-description` rows need, besides the descriptions `./plan.ts` reads. */
export async function readRecodeState(rows: RowReader, input: { rows: DescriptionChangeRow[] }, tenantId: string): Promise<RecodeState> {
  const T = escapeSql(tenantId);
  const recodes = input.rows.filter(isRecode);
  const ids = recodes.map((r) => r.cells.fisqua_id);
  const codes = codesOf(recodes);
  const holders = new Map<string, string>();
  for (const r of await readIn(rows, recodes.map((x) => x.cells.new_code), (p) =>
    `SELECT id, reference_code FROM descriptions WHERE tenant_id = ${T} AND reference_code IN (${p})`,
  )) holders.set(text(r.reference_code), text(r.id));
  const copiesById = new Map<string, string[]>();
  const copiesByCode = new Map<string, string[]>();
  const found = (map: Map<string, string[]>, key: string, what: string) => map.set(key, [...(map.get(key) ?? []), what]);
  for (const c of CODE_COPIES) {
    if (c.byId) {
      for (const r of await readIn(rows, ids, (p) => `SELECT DISTINCT description_id AS k FROM ${c.table} WHERE tenant_id = ${T} AND description_id IN (${p})`)) {
        found(copiesById, text(r.k), c.what);
      }
    }
    if (c.byCode) {
      for (const r of await readIn(rows, codes, (p) => `SELECT DISTINCT reference_code AS k FROM ${c.table} WHERE tenant_id = ${T} AND reference_code IN (${p})`)) {
        found(copiesByCode, text(r.k), c.what);
      }
    }
  }
  const objects = new Map<string, RegisteredObject>();
  for (const [column, values] of [["description_id", ids], ["reference_code", codes]] as const) {
    for (const r of await readIn(rows, values, (p) =>
      `SELECT id, ocfl_id, reference_code, description_id FROM preservation_objects WHERE tenant_id = ${T} AND ${column} IN (${p})`,
    )) objects.set(text(r.id), { ocflId: text(r.ocfl_id), code: text(r.reference_code), descriptionId: r.description_id === null ? null : text(r.description_id) });
  }
  const promoted = new Set((await readIn(rows, ids, (p) =>
    `SELECT DISTINCT promoted_description_id AS k FROM entries WHERE promoted_description_id IN (${p})`,
  )).map((r) => text(r.k)));
  const fondsElsewhere = new Map<string, { id: string; tenant: string }>();
  for (const r of await readIn(rows, recodes.map((x) => x.cells.new_code), (p) =>
    `SELECT d.id AS id, d.reference_code AS code, t.slug AS tenant FROM descriptions d JOIN tenants t ON t.id = d.tenant_id ` +
      `WHERE d.reference_code IN (${p}) AND d.parent_id IS NULL AND d.tenant_id IN (${otherWorkspaces(T)})`,
  )) fondsElsewhere.set(text(r.code), { id: text(r.id), tenant: text(r.tenant) });
  const formerHolders = new Map<string, Array<{ id: string; code: string }>>();
  for (const part of chunks([...new Set(recodes.map((r) => r.cells.reference_code))].filter(Boolean), 1000)) {
    for (const r of await rows(formerHoldersQuery(T, part))) {
      const former = text(r.former);
      formerHolders.set(former, [...(formerHolders.get(former) ?? []), { id: text(r.id), code: text(r.code) }]);
    }
  }
  return { holders, copiesById, copiesByCode, objects: [...objects.values()], promoted, fondsElsewhere, formerHolders };
}

/** Plans the `recode-description` rows, and refuses every other row beside one (module header). */
export function planRecodes(
  plans: RowPlan[],
  state: DescriptionsState,
  pattern: RegExp,
  refuse: (r: DescriptionChangeRow, reason: string) => void,
): void {
  const recodes = state.recodes;
  if (!recodes) return;
  const no = (p: RowPlan, reason: string) => {
    refuse(p.row, reason);
    p.status = "refused";
  };
  const mine = plans.filter((p) => isRecode(p.row));
  const first = mine[0].row.line;
  for (const p of plans) {
    if (!isRecode(p.row)) no(p, `a file with recode-description rows (line ${first}) holds no other operation; put this ${opOf(p.row.cells)} row in another file`);
  }

  const recoded = new Set(mine.map((p) => p.row.cells.fisqua_id));
  const byDescription = new Map(recodes.objects.filter((o) => o.descriptionId !== null).map((o) => [o.descriptionId!, o]));
  const unlinked = new Map(recodes.objects.filter((o) => o.descriptionId === null).map((o) => [o.code, o]));
  const lineOfRecord = new Map<string, number>();
  const lineOfCode = new Map<string, number>();
  for (const p of mine) {
    const { fisqua_id: id, reference_code: from, new_code: to } = p.row.cells;
    const given = foreignColumns("recode-description").filter((col) => p.row.cells[col] !== "");
    if (given.length > 0) { no(p, `a recode-description row fills only its own columns; this one gives ${given.join(", ")}`); continue; }
    const missing = ["fisqua_id", "reference_code", "new_code"].filter((col) => p.row.cells[col] === "");
    if (missing.length > 0) { no(p, `${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} blank`); continue; }
    const recordTwice = lineOfRecord.get(id);
    if (recordTwice !== undefined) { no(p, `${id} is recoded again (line ${recordTwice})`); continue; }
    lineOfRecord.set(id, p.row.line);
    const codeTwice = lineOfCode.get(to);
    if (codeTwice !== undefined) { no(p, `the new code ${to} is given again (line ${codeTwice})`); continue; }
    lineOfCode.set(to, p.row.line);
    if (from === to) { no(p, `the new code ${to} is the present one`); continue; }
    if (!pattern.test(to)) {
      no(p, `new code ${JSON.stringify(to)} does not match the reference-code pattern (letters, digits and hyphens, 1 to 50 characters)`);
      continue;
    }
    const d: StoredDescription | undefined = state.byId.get(id);
    if (!d) { no(p, `no description of ${state.tenantSlug} has the id ${id}`); continue; }
    p.description = d;
    const now = text(d.reference_code);
    const journal = state.journalFound.get(state.journalIds.get(id) ?? "");
    if (now === to) {
      const e = journal?.recordId === id && journal.kind === "update" ? journal.diff?.referenceCode : undefined;
      if (!e || e.old !== from || e.new !== to) { no(p, `${id} has the code ${to} already, and this file's changelog does not record that it was changed from ${from}`); continue; }
      p.status = "already updated";
      continue;
    }
    if (now !== from) { no(p, `fisqua_id ${id} is ${now}, not ${from}`); continue; }
    if (journal) { no(p, changedSince(p.row, `this file's changelog row for ${from} is already written`)); continue; }
    const holder = recodes.holders.get(to);
    if (holder !== undefined && !recoded.has(holder)) { no(p, `the new code ${to} is the code of ${holder}, which this file does not recode`); continue; }
    const legacy = d.legacy_ids as string | null;
    if (!legacyIsArray(legacy)) { no(p, `legacy_ids of ${from} is not a JSON list`); continue; }
    const copies = [
      ...(recodes.copiesById.get(id) ?? []).map((what) => `${what} is of this record`),
      ...[from, to].flatMap((code) => (recodes.copiesByCode.get(code) ?? []).map((what) => `${what} has the code ${code}`)),
    ];
    if (copies.length > 0) { no(p, `the code is copied elsewhere, where this file does not change it: ${copies.join("; ")}`); continue; }
    if (recodes.promoted.has(id)) { no(p, `an entry in cataloguing was promoted to ${from}, and its volume writes the record's manifest under its code`); continue; }
    const fonds = d.parent_id === null ? recodes.fondsElsewhere.get(to) : undefined;
    if (fonds) { no(p, `${from} has no parent, and the new code ${to} is that of a description without a parent in ${fonds.tenant} (${fonds.id}), a workspace of the same federation`); continue; }
    const loose = [from, to].map((code) => unlinked.get(code)).find((o) => o !== undefined);
    if (loose) { no(p, `the preservation object ${loose.ocflId}, registered under ${loose.code}, is linked to no description; link it first`); continue; }
    const recorded = legacyIdsOf(legacy, FORMER_REFERENCE_PROVIDER).includes(from);
    const recordedBy = recorded ? null : (recodes.formerHolders.get(from) ?? []).find((h) => h.id !== id) ?? null;
    p.recode = {
      from, to, object: byDescription.get(id) ?? null, recordedBy,
      legacyIds: recorded || recordedBy ? null : appendFormerCodes(legacy, [from]),
    };
    p.status = "update";
  }
}

/** Why a former code is not recorded, and what follows for a manifest at its address, which `own-manifests.server.ts` finds by the codes recorded. */
export const notRecordedLine = (from: string, by: { id: string; code: string }) =>
  `${from} is not added to its former codes, because ${by.code} (${by.id}) has it already; later publications will not refresh a manifest at the address made from ${from}`;

/** The lines the plan prints for a record: its preservation object keeps its id and code, and its old code is recorded by another record. */
export const recodeLines = (r: RecodePlan): string[] => [
  ...(r.object ? [`${r.from} becomes ${r.to}: its preservation object keeps its id, ${r.object.ocflId}, and its registered code, ${r.object.code}`] : []),
  ...(r.recordedBy ? [`${r.from} becomes ${r.to}: ${notRecordedLine(r.from, r.recordedBy)}`] : []),
];

const MESSAGES = {
  taken: "a description the file does not recode has one of its new codes",
  temporary: "a description has one of the file's temporary codes",
  copies: "a code the file changes is copied in a volume, a run, a delivery or a manifest to be written",
  promoted: "an entry in cataloguing was promoted to a description the file recodes",
  fonds: "a description without a parent in another workspace of the federation has a new code of the file",
  objects: "a preservation object registered under a code of the file is linked to no description",
} as const;

/** The opening guards for the records recoded, and the statement of the first step (module header). */
export function recodeStatements(records: Array<{ id: string; read: StoredDescription; recode: RecodePlan }>, tenantId: string): { before: string[]; first: string[] } {
  const T = escapeSql(tenantId);
  const before: string[] = [];
  const first: string[] = [];
  const ids = records.map((r) => r.id);
  const byNewCode = `SELECT 1 FROM descriptions WHERE tenant_id = ${T} AND reference_code IN`;
  // Every record of the file is held to the code read, so a holder of a new code is one of them when it has a code the file leaves.
  const left = new Set(records.map((r) => r.recode.from));
  const taking = records.map((r) => r.recode.to).filter((c) => !left.has(c));
  for (const part of chunks(taking, 100)) before.push(guard(`NOT EXISTS (${byNewCode} (${idList(part)}))`, MESSAGES.taken));
  for (const part of chunks(ids, 100)) {
    before.push(guard(`NOT EXISTS (${byNewCode} (${idList(part.map(temporaryCode))}))`, MESSAGES.temporary));
    for (const c of CODE_COPIES) {
      if (c.byId) before.push(guard(`NOT EXISTS (SELECT 1 FROM ${c.table} WHERE tenant_id = ${T} AND description_id IN (${idList(part)}))`, MESSAGES.copies));
    }
    before.push(guard(`NOT EXISTS (SELECT 1 FROM entries WHERE promoted_description_id IN (${idList(part)}))`, MESSAGES.promoted));
    first.push(`UPDATE descriptions SET reference_code = 'recode:' || id WHERE tenant_id = ${T} AND id IN (${idList(part)});`);
  }
  for (const part of chunks(records.filter((r) => r.read.parent_id === null).map((r) => r.recode.to), 100)) {
    before.push(guard(
      `NOT EXISTS (SELECT 1 FROM descriptions WHERE reference_code IN (${idList(part)}) AND parent_id IS NULL AND tenant_id IN (${otherWorkspaces(T)}))`,
      MESSAGES.fonds,
    ));
  }
  for (const part of chunks([...new Set(records.flatMap((r) => [r.recode.from, r.recode.to]))], 100)) {
    for (const c of CODE_COPIES) {
      if (c.byCode) before.push(guard(`NOT EXISTS (SELECT 1 FROM ${c.table} WHERE tenant_id = ${T} AND reference_code IN (${idList(part)}))`, MESSAGES.copies));
    }
    before.push(guard(
      `NOT EXISTS (SELECT 1 FROM preservation_objects WHERE tenant_id = ${T} AND description_id IS NULL AND reference_code IN (${idList(part)}))`,
      MESSAGES.objects,
    ));
  }
  return { before, first };
}

// @version v0.12.0
