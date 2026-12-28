/**
 * Who Can Review a Task Now
 *
 * This module deals with the one question asked wherever a reviewer is
 * offered, named or kept: could this person approve this work today. The
 * envelope takes an approval from the person named on the task whatever
 * else they are, but never from someone who no longer reaches the
 * workspace (`actingUsersOn`; a standing outlives the federation
 * membership it was given under), nor from one with no standing in it,
 * nor from a volunteer while the workspace takes none
 * (`standingReviews`), and a kind whose work only some people can open
 * says who they are (`mayDo`). A volunteer reviews no work of a kind
 * closed to them (`closedToVolunteers`); and the pages where a query, a
 * description creation task and a page check are approved refuse a person
 * who is only a volunteer (`volunteersAmong`), even one who leads the
 * project. `ableToReview` answers all of it for many people at once,
 * from what is stored.
 *
 * The envelope asks it when a reviewer is named and again when the work
 * is submitted, since a person can lose the standing or the access in
 * between, and when it tells a project's Leads, or the federation's
 * stewards, that work waits. `./reviewer-change.server.ts` asks more of
 * the task itself, once it waits for review. `heldScopes` says whether
 * the results that tasks hold are the workspace's own matter or the
 * federation's now, as approval decides it.
 *
 * Whether an answer may be applied by the person (`mayApply`) is not
 * asked here: it depends on the answer, and someone who may not apply it
 * can still send it back.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant } from "../../context";
import { actingUsersOn } from "../acting-user.server";
import type { TaskRow } from "../../db/schema";
import { volunteersAmong } from "../volunteer.server";
import type { ReviewScope, TaskKindContract } from "./contract";
import { isQueryTaskKind } from "./kinds/query.server";
import { standingReviews } from "./policy";
import { PAGE_CHECK_KIND, PROMOTION_KIND } from "./types";

/** Whether the page where the kind's work is approved refuses a person who is only a volunteer. */
export const refusesOnlyVolunteers = (kind: string): boolean => isQueryTaskKind(kind) || kind === PROMOTION_KIND || kind === PAGE_CHECK_KIND;

/** Those of `userIds` who could approve the kind's work in the workspace. */
export async function ableToReview(db: DrizzleD1Database<any>, tenant: Tenant, contract: Pick<TaskKindContract<any>, "kind" | "mayDo" | "closedToVolunteers">, userIds: readonly string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const people = await actingUsersOn(db, userIds, tenant);
  const standingOf = (id: string) => people.get(id)?.user.standing ?? null;
  let able = userIds.filter((id) => {
    const standing = standingOf(id);
    return standingReviews(tenant, standing) && !(contract.closedToVolunteers && standing === "volunteer");
  });
  const volunteers = refusesOnlyVolunteers(contract.kind) ? able.filter((id) => standingOf(id) === "volunteer") : [];
  if (volunteers.length > 0) {
    const refused = await volunteersAmong(db, tenant, volunteers.map((id) => people.get(id)!));
    able = able.filter((id) => !refused.has(id));
  }
  if (!contract.mayDo || able.length === 0) return new Set(able);
  return contract.mayDo(db, tenant, able);
}

/** The scope of the result each task of the kind holds, by task id (module header). */
export async function heldScopes(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  contract: Pick<TaskKindContract<any>, "resultScopes">,
  tasks: ReadonlyArray<Pick<TaskRow, "id" | "result" | "stewardRequired">>,
): Promise<Map<string, ReviewScope>> {
  const out = new Map<string, ReviewScope>(tasks.map((t) => [t.id, t.stewardRequired ? "federation" : "workspace"]));
  const held = contract.resultScopes ? tasks.filter((t) => t.result !== null) : [];
  if (held.length === 0) return out;
  const scopes = await contract.resultScopes!(db, tenant, held.map((t) => JSON.parse(t.result!)));
  held.forEach((t, i) => out.set(t.id, scopes[i]));
  return out;
}

// @version v0.12.0
