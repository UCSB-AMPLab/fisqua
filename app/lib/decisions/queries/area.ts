/**
 * Cataloguing queries — the area a query belongs to
 *
 * This module deals with which area of a workspace a question belongs
 * to, which settles who may see it, comment on it and rule it, and who
 * hears that it was filed. Two areas hold questions: `records`, the
 * descriptions, and `authorities`, the people and places.
 *
 * `queryAreaOf` works the area out for a query being filed, from its
 * kind and targets. A `reading` or `name-form` query on descriptions is
 * in the records area; on people or places, in the authorities area,
 * and so is one on the name as recorded of a description's link to a
 * person (`entity-link`), because the authorities change file is what
 * edits link fields.
 * An `authority-structure` query is always in the authorities area. A
 * query whose targets mix descriptions with people or places belongs to
 * no single area and is refused: its filer files one query per area.
 *
 * `decisionAreaOf` gives the area of a stored decision, from its kind
 * and its payload as stored: the earlier kinds, authority proposals and
 * duplicate pairs, are in the authorities area, and a query's area is
 * read from its targets' record types. A payload that cannot be read,
 * or whose targets mix areas, gives null, and the caller decides what
 * that means (the fan-out notifies nobody).
 *
 * Pure: no D1, so the app and the command line read the same rule.
 *
 * @version v0.10.0
 */

import type { QueryKind } from "../../../db/schema";
import { isQueryKind, TARGET_RECORD_TYPES, type QueryTarget, type TargetRecordType } from "./schemas";

/** The areas that hold questions. */
export type DecisionArea = "records" | "authorities";

const areaOfRecordType = (t: TargetRecordType): DecisionArea => (t === "description" ? "records" : "authorities");

export type AreaResult = { ok: true; area: DecisionArea } | { ok: false; problem: string };

/** The area of a query being filed, or why it has none. */
export function queryAreaOf(kind: QueryKind, targets: Array<Pick<QueryTarget, "recordType">>): AreaResult {
  if (targets.length === 0) return { ok: false, problem: "a query names at least one target" };
  if (kind === "authority-structure") {
    return targets.every((t) => t.recordType === "entity" || t.recordType === "place")
      ? { ok: true, area: "authorities" }
      : { ok: false, problem: "an authority-structure query names people or places, not descriptions or links" };
  }
  const areas = new Set(targets.map((t) => areaOfRecordType(t.recordType)));
  if (areas.size > 1) {
    return { ok: false, problem: "the targets mix descriptions with people or places; file one query per area" };
  }
  return { ok: true, area: [...areas][0] };
}

/** The area of a stored decision, or null when its payload gives none. */
export function decisionAreaOf(kind: string, payload: string): DecisionArea | null {
  if (!isQueryKind(kind)) return "authorities";
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  const targets = (parsed as { targets?: unknown })?.targets;
  if (!Array.isArray(targets)) return null;
  const known = targets.filter(
    (t): t is { recordType: TargetRecordType } =>
      !!t && (TARGET_RECORD_TYPES as readonly string[]).includes((t as { recordType?: unknown }).recordType as string),
  );
  if (known.length !== targets.length) return null;
  const result = queryAreaOf(kind, known);
  return result.ok ? result.area : null;
}

// @version v0.10.0
