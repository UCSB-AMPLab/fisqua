/**
 * Task envelope — the registry of kinds
 *
 * This module deals with which kinds of task exist and where each is
 * available. A kind is a contract (`./contract.ts`) its module writes;
 * the registry is the one place the envelope looks it up, so `tasks.kind`
 * and `tasks.subject_type` can stay open text in the database, as
 * `external_authority_links.scheme` does: a new kind needs no migration.
 *
 *   - `buildRegistry` checks a list of contracts and returns them by
 *     kind. It throws when two contracts share a kind; when a kind's
 *     prefix is not its `module` (a kind is `<module>.<name>`, lower
 *     case); when a kind has no label key, the i18n key of the name
 *     the notification digest shows; when a kind has no subject type; when a review-first kind has
 *     no result schema, since its result waits for approval and must have
 *     a shape; and when a review-after kind has no `isDone`,
 *     since its work lives in the subject and `isDone` is what says it is
 *     finished when the doer submits it. A mistake in a contract fails
 *     when the module loads, not when a task is filed.
 *   - `TASK_KINDS` is the registry the app uses: segmentation of a
 *     volume and description of an entry, and the reading and name-form
 *     queries of the records and authorities areas, the possible
 *     duplicates and splits of authority records, record proposals, and
 *     the creation of descriptions from a volume's approved entries,
 *     the capture QC review of a delivery, the page check of a
 *     processed volume, the follow-up of a comment thread on a record,
 *     and the headings of a subject index (`./kinds/`).
 *   - `kindAvailable` says whether a workspace can have tasks of a kind:
 *     the work system must be on, and every capability the kind
 *     `requires` (the authority kinds need authorities, for instance).
 *   - `kindOf` looks a kind up, NULL when it is unknown.
 *
 * @version v0.12.0
 */

import type { Tenant } from "../../context";
import { hasCapability, type FederationCapabilities } from "../tenant";
import type { TaskKindContract } from "./contract";
import { TASK_MODULES } from "./types";
import { segmentationKind } from "./kinds/segmentation.server";
import { descriptionKind } from "./kinds/description.server";
import { authoritiesNameFormKind, authoritiesReadingKind, recordsNameFormKind, recordsReadingKind } from "./kinds/query.server";
import { duplicatePairKind, splitKind } from "./kinds/duplicate.server";
import { proposalKind } from "./kinds/proposal.server";
import { headingKind } from "./kinds/heading.server";
import { promotionKind } from "./kinds/promotion.server";
import { captureQcKind } from "./kinds/capture-qc.server";
import { pageCheckKind } from "./kinds/page-check.server";
import { authoritiesFollowUpKind, recordsFollowUpKind } from "./kinds/follow-up.server";

export type KindRegistry = ReadonlyMap<string, TaskKindContract<any>>;

const KIND_NAME = /^([a-z]+)\.[a-z][a-z0-9-]*$/;

export function buildRegistry(contracts: readonly TaskKindContract<any>[]): KindRegistry {
  const registry = new Map<string, TaskKindContract<any>>();
  for (const c of contracts) {
    if (registry.has(c.kind)) throw new Error(`Task kind ${c.kind}: duplicate kind`);
    const match = KIND_NAME.exec(c.kind);
    if (!match || match[1] !== c.module || !(TASK_MODULES as readonly string[]).includes(c.module)) {
      throw new Error(`Task kind ${c.kind}: its name must be <module>.<name> in its module (${c.module})`);
    }
    if (!c.labelKey) throw new Error(`Task kind ${c.kind}: no label key`);
    if (c.subjectTypes.length === 0) throw new Error(`Task kind ${c.kind}: no subject type`);
    if (c.review === "first" && c.result === null) throw new Error(`Task kind ${c.kind}: a review-first kind needs a result schema`);
    if (c.review === "after" && !c.isDone) throw new Error(`Task kind ${c.kind}: a review-after kind needs isDone`);
    registry.set(c.kind, c);
  }
  return registry;
}

export const TASK_KINDS: KindRegistry = buildRegistry([
  segmentationKind,
  descriptionKind,
  recordsReadingKind,
  authoritiesReadingKind,
  recordsNameFormKind,
  authoritiesNameFormKind,
  duplicatePairKind,
  splitKind,
  proposalKind,
  promotionKind,
  captureQcKind,
  pageCheckKind,
  recordsFollowUpKind,
  authoritiesFollowUpKind,
  headingKind,
]);

export function kindAvailable(tenant: Tenant & FederationCapabilities, contract: TaskKindContract<any>): boolean {
  return hasCapability(tenant, "work_system") && contract.requires.every((cap) => hasCapability(tenant, cap));
}

export function kindOf(kind: string, kinds: KindRegistry = TASK_KINDS): TaskKindContract<any> | null {
  return kinds.get(kind) ?? null;
}

// @version v0.12.0
