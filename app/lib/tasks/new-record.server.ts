/**
 * A new record made by a task's answer
 *
 * This module deals with what the kinds of task that make authority
 * records share (`./kinds/proposal.server.ts`, `./kinds/heading.server.ts`):
 * the check that no record of the name exists already, and the statements
 * that make the record, for the batch that applies the answer.
 *
 * `readNames` asks whether a record of the name and type was made at or
 * after a moment (0 for every record), the names compared folded.
 * The batch compares only the records made or changed since that read
 * (`composeNameStillFree`). SQLite's `lower()` folds only ASCII letters,
 * so it folds the accented letters of `ACCENTED` itself, and stops for a
 * record whose name keeps any other letter outside ASCII; `namesRefusal`
 * then reads the names again to say whether this one is taken. Of two
 * answers at once with names that differ only in accented case ("José",
 * "JOSÉ"), one makes its record, and two of different names both do.
 *
 * `composeNewRecord` gives the record's id and its statements: its code,
 * the vocabulary term of a person's office, the record with its journal
 * row and its link to the cited description or entry
 * (`../authority-create.server.ts`). The code is chosen before the batch,
 * so a code taken meanwhile fails it on its unique index; an agency with
 * no prefix for codes is the refusal `no_code_prefix`. The guards of
 * the sharing (`MINT_SHARING_GONE`) and of the name are the caller's.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, gte, isNull, sql, type SQL } from "drizzle-orm";
import type { Tenant } from "../../context";
import { entities, places } from "../../db/schema";
import { composeEntityCreateWithLink, composePlaceCreateWithLink, type AuthorityCreateJournal, type CreateWithLinkInput } from "../authority-create.server";
import { isPlaceMinimum, sortNameOf, type RecordMinimum } from "../authority-minimum";
import { authorityScope } from "../authority-ownership.server";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { foldName } from "../fold-name";
import { TaskHookRefusal } from "./contract";
import { composeTermCounts, resolveFunctionTerm, type FunctionTerm } from "../function-term.server";

/** The code of the guard that stops an answer planned as a shared record once the federation stops sharing records. */
export const MINT_SHARING_GONE = "mint_sharing_gone";

/** The code of the guard that stops an answer when a record made or changed since the names were read may have its name. */
const NAME_MAY_BE_TAKEN = "name_may_be_taken";

/** The names one read of `readNames` takes. */
const NAME_ROWS = 2000;

/** The records whose names are compared: those of the record's type in the workspace's scope, made at or after `since`. */
function sameKind(tenant: Tenant, record: RecordMinimum, since: number) {
  const place = isPlaceMinimum(record);
  const table = place ? places : entities;
  return {
    table,
    name: place ? places.label : entities.displayName,
    rowid: sql<number>`${table}.rowid`,
    where: and(authorityScope(table, tenant.federationId, tenant.id), isNull(table.mergedInto), gte(table.createdAt, since), place ? eq(places.placeType, record.placeType) : eq(entities.entityType, record.type))!,
  };
}

/** What `readNames` read: whether a record has the name, and the last row and the latest version among those it compared. */
export interface NamesRead {
  taken: boolean;
  lastRow: number;
  lastVersion: number;
  /** The rows compared that have the latest version: one that changes has a later one. */
  atLastVersion: number[];
}

/**
 * Whether a record of the name and type was made in the workspace's
 * scope at or after `since`, the names compared folded (`foldName`), so
 * a name that differs only in accented case is the same name. The names
 * are read in parts, in the order of the rows.
 */
export async function readNames(db: DrizzleD1Database<any>, tenant: Tenant, record: RecordMinimum, since: number): Promise<NamesRead> {
  const folded = foldName(record.name);
  const { table, name, rowid, where } = sameKind(tenant, record, since);
  const read: NamesRead = { taken: false, lastRow: 0, lastVersion: 0, atLastVersion: [] };
  for (;;) {
    const rows = await db
      .select({ at: rowid, name, version: table.updatedAt })
      .from(table)
      .where(and(sql`${rowid} > ${read.lastRow}`, where))
      .orderBy(rowid)
      .limit(NAME_ROWS)
      .all();
    for (const row of rows) {
      read.lastRow = row.at;
      if (row.version > read.lastVersion) {
        read.lastVersion = row.version;
        read.atLastVersion = [];
      }
      if (row.version === read.lastVersion) read.atLastVersion.push(row.at);
      if (foldName(row.name) === folded) return { ...read, taken: true };
    }
    if (rows.length < NAME_ROWS) return read;
  }
}

/** The accented letters the guard folds, by the letter each folds to. */
const ACCENTED = { a: "áàâäãå", c: "ç", e: "éèêë", i: "íìîï", n: "ñ", o: "óòôöõ", u: "úùûü", y: "ýÿ" };

/** A name folded as `foldName` does, for the letters SQLite folds and those of `ACCENTED`; any other stays outside ASCII. */
function foldedSql(name: SQL): SQL {
  return Object.entries(ACCENTED)
    .flatMap(([plain, accented]) => [...accented].flatMap((c) => [c, c.toUpperCase()]).map((c) => [c, plain]))
    .reduce((of, [c, plain]) => sql`replace(${of}, ${sql.raw(`'${c}'`)}, ${sql.raw(`'${plain}'`)})`, sql`trim(lower(${name}))`);
}

/** The guard that no record made or changed since `readNames` read them has the name, or a name SQLite cannot compare with it. */
export function composeNameStillFree(db: DrizzleD1Database<any>, tenant: Tenant, record: RecordMinimum, since: number, read: NamesRead): BatchItem<"sqlite"> {
  const { table, name, rowid, where } = sameKind(tenant, record, since);
  return composeBatchGuard(
    db,
    sql`NOT EXISTS (SELECT 1 FROM (SELECT ${foldedSql(sql`${name}`)} AS folded FROM ${table} WHERE ${where} AND (${rowid} > ${read.lastRow} OR ${table.updatedAt} > ${read.lastVersion}
        OR (${table.updatedAt} = ${read.lastVersion} AND ${rowid} NOT IN (SELECT value FROM json_each(${JSON.stringify(read.atLastVersion)})))))
      WHERE folded = ${foldName(record.name)} OR length(CAST(folded AS BLOB)) <> length(folded))`,
    NAME_MAY_BE_TAKEN,
  );
}

/** The refusal of a batch `composeNameStillFree` stopped: a record of the name exists now, or one whose name SQLite cannot compare was changed; null for any other error. */
export async function namesRefusal(db: DrizzleD1Database<any>, tenant: Tenant, record: RecordMinimum, since: number, err: unknown): Promise<TaskHookRefusal | null> {
  if (!isBatchGuardError(err, NAME_MAY_BE_TAKEN)) return null;
  return new TaskHookRefusal((await readNames(db, tenant, record, since)).taken ? "record_exists" : "record_changed");
}

/** The new record's id and the statements that make it (module header). `owner` is null for a record the federation shares. */
export async function composeNewRecord(
  db: DrizzleD1Database<any>,
  input: {
    tenant: Tenant;
    owner: string | null;
    record: RecordMinimum;
    linkTo: CreateWithLinkInput<unknown>["linkTo"];
    citedDates: CreateWithLinkInput<unknown>["citedDates"];
    journal: AuthorityCreateJournal;
  },
): Promise<{ id: string; items: BatchItem<"sqlite">[] }> {
  const { resolveAuthorityCodePrefix, generateUniqueCode, noPrefixAsNull } = await import("../codes.server");
  const { tenant, owner, record, linkTo, journal } = input;
  const { federationId } = tenant;
  const prefix = await resolveAuthorityCodePrefix(db, isPlaceMinimum(record) ? "place" : "entity", federationId, owner).catch(noPrefixAsNull);
  if (prefix === null) throw new TaskHookRefusal("no_code_prefix");
  const id = crypto.randomUUID();
  const variants = JSON.stringify(record.variants ?? []);
  const shared = { id, federationId, tenantId: owner, displayName: record.name, nameVariants: variants, createdAt: journal.now, updatedAt: journal.now };
  if (isPlaceMinimum(record)) {
    const known = !record.coordinatesUnknown;
    const items = composePlaceCreateWithLink(db, {
      values: {
        ...shared,
        placeCode: await generateUniqueCode(db, prefix, places, places.placeCode),
        label: record.name,
        placeType: record.placeType,
        latitude: known ? (record.latitude ?? null) : null,
        longitude: known ? (record.longitude ?? null) : null,
        coordinatePrecision: known ? (record.precision ?? null) : null,
        uncertaintyM: known ? (record.uncertaintyM ?? null) : null,
        locationText: known ? null : (record.locationText ?? null),
      },
      federationId,
      cited: record.cited,
      citedDates: null,
      linkTo,
      journal,
    });
    return { id, items };
  }
  const term: FunctionTerm = await resolveFunctionTerm(db, federationId, record.office, journal.userId, journal.now);
  const items = composeEntityCreateWithLink(db, {
    values: {
      ...shared,
      entityCode: await generateUniqueCode(db, prefix, entities, entities.entityCode),
      sortName: sortNameOf(record),
      entityType: record.type,
      surname: record.surname || null,
      givenName: record.givenName || null,
      primaryFunction: record.office || null,
      // A term the batch writes is named once it is written, below.
      primaryFunctionId: term.insert ? null : term.id,
    },
    federationId,
    cited: { ...record.cited, office: record.office ?? null },
    citedDates: input.citedDates,
    linkTo,
    journal,
    // The office's term link is derived from the office text, which the row records.
    journalOmit: ["primaryFunctionId"],
  });
  return {
    id,
    items: [
      ...(term.insert ? [term.insert] : []),
      ...items,
      // The new record names the office's term once the batch has written or found it.
      ...(term.insert && term.idSql ? [db.update(entities).set({ primaryFunctionId: term.idSql as unknown as string, updatedBy: journal.userId }).where(eq(entities.id, id))] : []),
      ...composeTermCounts(db, federationId, [term.insert ? term.idSql : term.id], journal.now),
    ],
  };
}

// @version v0.12.0
