/**
 * Preservation Stage of a Volume
 *
 * This module deals with the preservation registry's answer to "what
 * stage is this volume at", for a list of volume descriptions
 * (`../volume-stage.ts` gives the contract). A description's OCFL object
 * is the `preservation_objects` row of its workspace linked to it
 * (`description_id`); a workspace links at most one object to a
 * description. Objects with no description are not reached. Nothing is
 * written, and nothing is read from intake runs.
 *
 * `preservationStageOf` is the pure rule, on the ledger's statuses
 * (`copyStatus` and `latestCheckOf` in `./ledger.ts`). Only `present`
 * copies are read; missing and retired ones count for nothing.
 *
 *   - No object, or a withdrawn one: `none`, with neither mark below.
 *     The read still names a withdrawn object (`objectId`).
 *   - A present copy counts toward `preserved` when its latest full
 *     fixity check passed and it is not behind the object's head, which
 *     is when the ledger calls it `ok`, `due` or `overdue`. A `stale`
 *     copy does not count, and does not hold the object back either.
 *   - A present copy the ledger calls `failing` or `never-checked`
 *     keeps the object `registered`, whatever the other copies are.
 *   - Otherwise the object is `preserved` when the counted copies number
 *     at least the policy's `minCopies` over at least its
 *     `minLocationTypes` location types (`./policy.ts`), and
 *     `registered` when they do not. Under the default policy (three
 *     copies over two location types) an object fresh from intake reads
 *     `registered` until its third copy has been checked.
 *
 * When the federation's stored policy cannot be read, no copy's status
 * can be told, as on the preservation pages: the stage of an object is
 * `unknown`, with neither mark.
 *
 * Two marks ride along with the stage, whatever it is: `overdue`, when
 * the ledger calls any present copy overdue, and `failing`, when it
 * calls any present copy failing.
 *
 * `readPreservationStages` reads, once, the tenant's federation and its
 * policy (`tryPreservationPolicy`), and then, for each chunk of ids: the
 * tenant's descriptions among them; the objects linked to those; and the
 * objects' present copies, each with its latest full fixity check as the
 * copy's row keeps it (`last_check_*`, kept by every writer that records
 * a check; `./copy-status-sql.ts`). No event is read. Each of the three
 * is one statement keyed by a JSON list of ids (`json_each`), on an index
 * led by those ids: the objects by `description_id`, the copies by
 * `object_id`. So each reads only the rows of the ids it is given, never
 * all of a federation's or a workspace's, and the number of statements
 * does not grow with the number of descriptions. The objects are not
 * filtered by federation as well: the tenant belongs to one federation,
 * and a filter on it would let SQLite pick the federation-led indexes
 * instead. Copies are read in pages of `CHECK_PAGE` rows by id.
 *
 * @version v0.12.0
 */
import { and, asc, eq, gt, sql, type SQL } from "drizzle-orm";
import { descriptions, federations, preservationCopies, preservationObjects, tenants } from "../../db/schema";
import { copyStatus, latestCheckOf, type LedgerCheck, type LedgerCopy, type LedgerEvent, type LedgerObject } from "./ledger";
import { tryPreservationPolicy, type PreservationPolicy } from "./policy";
import { chunked, type StageRead } from "../volume-stage";

/** Rows per page when copies are read. */
export const CHECK_PAGE = 500;

export type PreservationStage = "none" | "registered" | "preserved" | "unknown";

export interface PreservationStageRead {
  stage: PreservationStage;
  overdue: boolean;
  failing: boolean;
  /** The description's OCFL object in the registry; null when there is none. */
  objectId: string | null;
}

/** A description's preservation stage from its object, copies and checks; see the module header. */
export function preservationStageOf(
  object: LedgerObject | null,
  copies: readonly LedgerCopy[],
  events: readonly LedgerEvent[],
  policy: PreservationPolicy,
  now: number,
): Omit<PreservationStageRead, "objectId"> {
  return stageOf(object, copies, (copyId) => latestCheckOf(copyId, events), policy, now);
}

/** The same rule, given each copy's latest check rather than the events it is chosen from. */
function stageOf(
  object: LedgerObject | null,
  copies: readonly LedgerCopy[],
  latestCheck: (copyId: string) => LedgerCheck | null,
  policy: PreservationPolicy | null,
  now: number,
): Omit<PreservationStageRead, "objectId"> {
  if (!object || object.state === "withdrawn") return { stage: "none", overdue: false, failing: false };
  if (policy === null) return { stage: "unknown", overdue: false, failing: false };
  let overdue = false;
  let failing = false;
  let heldBack = false;
  const counted: LedgerCopy[] = [];
  for (const c of copies) {
    if (c.objectId !== object.id || c.state !== "present") continue;
    const status = copyStatus(c, latestCheck(c.id), object, policy, now);
    if (status === "overdue") overdue = true;
    if (status === "failing") failing = true;
    if (status === "failing" || status === "never-checked") heldBack = true;
    if (status === "ok" || status === "due" || status === "overdue") counted.push(c);
  }
  const types = new Set(counted.map((c) => c.locationType)).size;
  const met = counted.length >= policy.minCopies && types >= policy.minLocationTypes;
  return { stage: met && !heldBack ? "preserved" : "registered", overdue, failing };
}

/** A copy as the read gives it: the ledger's fields and its stored latest check. */
interface StoredCopy extends LedgerCopy {
  lastCheckEventId: string | null;
  lastCheckResult: LedgerCheck["result"] | null;
  lastCheckAt: number | null;
  lastCheckRecordedAt: number | null;
}

/** The copy's stored latest check as the ledger's check; the stage reads only its result and time. */
const storedCheckOf = (c: StoredCopy): LedgerCheck | null =>
  c.lastCheckEventId === null || c.lastCheckResult === null || c.lastCheckAt === null
    ? null
    : { id: c.lastCheckEventId, copyId: c.id, result: c.lastCheckResult, method: null, origin: "run", occurredAt: c.lastCheckAt, recordedAt: c.lastCheckRecordedAt ?? c.lastCheckAt };

/** `column IN` the ids of `ids`, bound as one JSON list. */
const inList = (column: SQL, ids: readonly string[]) => sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/** `rows` grouped by `key`. */
function groupBy<R>(rows: readonly R[], key: (row: R) => string): Map<string, R[]> {
  const out = new Map<string, R[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

/** Every row `read` gives, a page of `CHECK_PAGE` rows by id after `after` at a time. */
async function paged<R extends { id: string }>(read: (after: string) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  let after = "";
  for (;;) {
    const page = await read(after);
    out.push(...page);
    if (page.length < CHECK_PAGE) return out;
    after = page[page.length - 1].id;
  }
}

export const readPreservationStages: StageRead<PreservationStageRead> = async (db, tenantId, descriptionIds, now) => {
  const out = new Map<string, PreservationStageRead>();
  // The tenant's federation and its policy, read once.
  const fed = await db
    .select({ id: federations.id, stored: federations.preservationPolicy })
    .from(tenants)
    .innerJoin(federations, eq(federations.id, tenants.federationId))
    .where(eq(tenants.id, tenantId))
    .get();
  if (!fed) return out;
  const policy = tryPreservationPolicy(fed.id, fed.stored);

  for (const ids of chunked(descriptionIds)) {
    const known = await db
      .select({ id: descriptions.id })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), inList(sql`${descriptions.id}`, ids)))
      .all();
    if (known.length === 0) continue;

    const objects = await db
      .select({
        id: preservationObjects.id,
        descriptionId: preservationObjects.descriptionId,
        headVersion: preservationObjects.headVersion,
        state: preservationObjects.state,
      })
      .from(preservationObjects)
      .where(
        and(
          sql`${preservationObjects.descriptionId} IS NOT NULL`,
          inList(sql`${preservationObjects.descriptionId}`, known.map((k) => k.id)),
          eq(preservationObjects.tenantId, tenantId),
        ),
      )
      .all();

    const objectIds = objects.map((o) => o.id);
    const copies: StoredCopy[] =
      objectIds.length === 0
        ? []
        : await paged((after) =>
            db
              .select({
                id: preservationCopies.id,
                objectId: preservationCopies.objectId,
                locationType: preservationCopies.locationType,
                role: preservationCopies.role,
                state: preservationCopies.state,
                headVersionSeen: preservationCopies.headVersionSeen,
                lastCheckEventId: preservationCopies.lastCheckEventId,
                lastCheckResult: preservationCopies.lastCheckResult,
                lastCheckAt: preservationCopies.lastCheckAt,
                lastCheckRecordedAt: preservationCopies.lastCheckRecordedAt,
              })
              .from(preservationCopies)
              .where(
                and(
                  eq(preservationCopies.tenantId, tenantId),
                  inList(sql`${preservationCopies.objectId}`, objectIds),
                  eq(preservationCopies.state, "present"),
                  gt(preservationCopies.id, after),
                ),
              )
              .orderBy(asc(preservationCopies.id))
              .limit(CHECK_PAGE)
              .all(),
          );

    const copiesOf = groupBy(copies, (c) => c.objectId);
    const latest = new Map(copies.map((c) => [c.id, storedCheckOf(c)]));
    const objectOf = new Map(objects.map((o) => [o.descriptionId!, o]));

    for (const { id } of known) {
      const object = objectOf.get(id) ?? null;
      const theirCopies = object ? (copiesOf.get(object.id) ?? []) : [];
      out.set(id, { ...stageOf(object, theirCopies, (copyId) => latest.get(copyId) ?? null, policy, now), objectId: object?.id ?? null });
    }
  }
  return out;
};

// @version v0.12.0
