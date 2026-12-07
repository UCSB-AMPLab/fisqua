/**
 * Preservation — who opens the preservation pages
 *
 * This module deals with the gate of the read-only preservation pages,
 * the sidebar's Preservation item and the dashboard's count of copies
 * that need a check. They are for the stewards of a federation that has
 * the preservation capability (`federations.preservation_enabled`), as
 * the other federation surfaces are: `isFederationSteward` decides who a
 * steward is (a home admin of the federation's lead workspace, or a
 * holder of a `steward` membership).
 *
 * `readPreservationFederation(db, tenant)` reads the request
 * workspace's federation once: its name, whether preservation is on,
 * and, only when it is on, its stored policy (`readPreservationPolicy`,
 * the defaults when none is stored). The layout calls this on every
 * page, so a stored policy is never parsed for a federation without the
 * capability, and a policy that does not parse never throws here: the
 * federation comes back with `policy` null, and a log line names the
 * federation and the error's class, never the stored value.
 * `requirePreservationSteward` is the pages' gate: a bare 404 when the
 * federation does not have the capability, so the pages look like a
 * route that does not exist, and a bare 403 for anyone who is not a
 * steward; it returns the federation, and each page shows an error
 * state when its policy is null. `canOpenPreservation` is the same rule
 * as a value, for the sidebar and the dashboard, which read the steward
 * rows only when the capability is on; the dashboard leaves its count
 * out when the policy is null.
 *
 * @version v0.11.0
 */

import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { federations } from "../../db/schema";
import type { Tenant, User } from "../../context";
import { isFederationSteward } from "../federation.server";
import { retryD1Read, type D1Site } from "../d1-overload";
import { readPreservationPolicy, type PreservationPolicy } from "./policy";

export interface PreservationFederation {
  id: string;
  name: string;
  enabled: boolean;
  /** The policy; null when the capability is off or the stored policy does not parse. */
  policy: PreservationPolicy | null;
  /** True when the federation stores no policy of its own and the defaults apply. */
  policyIsDefault: boolean;
}

/** The request workspace's federation, as the preservation pages need it; null when it is not found. */
export async function readPreservationFederation(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  site: Omit<D1Site, "read"> = {},
): Promise<PreservationFederation | null> {
  const row = await retryD1Read(
    () =>
      db
        .select({
          id: federations.id,
          name: federations.name,
          enabled: federations.preservationEnabled,
          stored: federations.preservationPolicy,
        })
        .from(federations)
        .where(eq(federations.id, tenant.federationId))
        .get(),
    undefined,
    undefined,
    { ...site, read: "preservation_federation" },
  );
  if (!row) return null;
  const enabled = row.enabled === true;
  let policy: PreservationPolicy | null = null;
  if (enabled) {
    try {
      policy = readPreservationPolicy(row.stored);
    } catch (err) {
      console.error(`preservation policy of federation ${row.id} does not parse (${err instanceof Error ? err.name : "error"})`);
    }
  }
  return { id: row.id, name: row.name, enabled, policy, policyIsDefault: row.stored === null };
}

/** The pages' gate; see the module header. */
export async function requirePreservationSteward(
  db: DrizzleD1Database<any>,
  user: User,
  tenant: Tenant,
  site: Omit<D1Site, "read"> = {},
): Promise<PreservationFederation> {
  const federation = await readPreservationFederation(db, tenant, site);
  if (!federation || !federation.enabled) throw new Response(null, { status: 404 });
  if (!(await isFederationSteward(db, user, tenant, site))) throw new Response(null, { status: 403 });
  return federation;
}

/** Whether `user` may open the preservation pages on `tenant`, with the federation when they may. */
export async function canOpenPreservation(
  db: DrizzleD1Database<any>,
  user: User,
  tenant: Tenant,
  site: Omit<D1Site, "read"> = {},
): Promise<PreservationFederation | null> {
  const federation = await readPreservationFederation(db, tenant, site);
  if (!federation || !federation.enabled) return null;
  return (await isFederationSteward(db, user, tenant, site)) ? federation : null;
}

// @version v0.11.0
