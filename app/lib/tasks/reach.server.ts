/**
 * Task envelope — the workspaces a person reaches
 *
 * This module deals with the set of workspaces one person can open from
 * the workspace they are on: the layout's workspace switcher lists them,
 * and the work board reads tasks from each of them.
 *
 *   - A person reaches their home workspace and, for each federation they
 *     hold a membership in (as steward or staff), every workspace of that
 *     federation whose grant is live: the workspace is active and not
 *     disabled, and its federation is active. These are the conditions
 *     `resolveGrant` asks before it admits a grant-holder, so a workspace
 *     listed here is one the person can open, and a grant revoked or a
 *     workspace suspended drops it on the next load.
 *   - A platform admin outside an impersonation session is at home in
 *     every workspace of kind `tenant` that is not disabled
 *     (`liveWorkspaces`), and reaches all of them.
 *
 * Each workspace comes back with its address (`origin`: the request's
 * scheme and the workspace's subdomain on the configured host suffix,
 * `workspaceOrigin`), whether it is the one the request is on, how the
 * person reaches it (`home`, `steward`, `staff`, `platform_admin`), the
 * person's standing there and whether they see every task there
 * (`seesAll`): on the request's workspace the request's own flags decide
 * (workspace admin, super admin, cataloguing admin); on their home
 * workspace, the flags stored on their user row; under a steward grant
 * and as a platform admin, always; under a staff grant, never. Someone
 * who does not see every task sees the tasks of the projects they belong
 * to and the tasks they do or review.
 *
 * Every read goes through the `read` wrapper the caller passes, under a
 * name of its own (`{readPrefix}_{read}`), so the layout can retry each
 * one while D1 refuses it as overloaded.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { federationMemberships, federations, tenants, users, workspaceStandings } from "../../db/schema";
import { liveWorkspaces, readIsPlatformAdmin } from "../platform-admin.server";
import { effectiveStanding } from "../standings";
import { SUBDOMAIN_HOST_SUFFIXES } from "../tenant";
import type { Standing } from "./types";

export type ReachVia = "home" | "steward" | "staff" | "platform_admin";

export interface ReachedWorkspace {
  id: string;
  slug: string;
  name: string;
  workSystemEnabled: boolean;
  /** `https://{slug}.{host suffix}[:port]`, built from the request's address. */
  origin: string;
  /** The workspace the request is on. */
  current: boolean;
  via: ReachVia;
  viaGrant: boolean;
  /** Sees every task of the workspace, rather than those of their projects and their own. */
  seesAll: boolean;
  standing: Standing | null;
}

type Read = <T>(name: string, run: () => Promise<T>) => Promise<T>;
const direct: Read = (_name, run) => run();

interface Row {
  id: string;
  slug: string;
  name: string;
  workSystemEnabled: boolean;
}

/**
 * The address of workspace `slug`. On a local development host
 * (`localhost` or `*.localhost`) it keeps the request's scheme and port
 * on the local suffix, so links stay on the developer's machine.
 * Elsewhere it is the workspace's subdomain on the configured host
 * suffix (`PUBLIC_HOST_SUFFIX`), else on the subdomain suffix the
 * request's host ends with (`SUBDOMAIN_HOST_SUFFIXES`), else on
 * Fisqua's own, with the request's scheme. A host that is not a
 * workspace subdomain, such as a legacy address, never lends its parts.
 */
export function workspaceOrigin(requestUrl: string, slug: string, configuredSuffix?: string | null): string {
  const u = new URL(requestUrl);
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) {
    return `${u.protocol}//${slug}.localhost${u.port ? `:${u.port}` : ""}`;
  }
  const configured = configuredSuffix?.trim().toLowerCase();
  const suffix = configured
    ? configured.startsWith(".")
      ? configured
      : `.${configured}`
    : (SUBDOMAIN_HOST_SUFFIXES.find((s) => host.endsWith(s) && host.length > s.length) ?? ".fisqua.org");
  return `${u.protocol}//${slug}${suffix}`;
}

export async function reachableWorkspaces(
  db: DrizzleD1Database<any>,
  user: User,
  current: Tenant,
  opts: { requestUrl: string; impersonating: boolean; read?: Read; readPrefix?: string; hostSuffix?: string | null },
): Promise<ReachedWorkspace[]> {
  const prefix = opts.readPrefix ?? "reach";
  const read: Read = (name, run) => (opts.read ?? direct)(`${prefix}_${name}`, run);
  const columns = { id: tenants.id, slug: tenants.slug, name: tenants.name, workSystemEnabled: tenants.workSystemEnabled };
  const byId = new Map<string, Row & { via: ReachVia }>();

  const platformAdmin = !opts.impersonating && (await read("platform_admin", () => readIsPlatformAdmin(db, user.id)));
  if (platformAdmin) {
    const live = await read("live_workspaces", () => liveWorkspaces(db));
    const flags = await read("live_flags", () =>
      live.length === 0
        ? Promise.resolve([] as Row[])
        : db.select(columns).from(tenants).where(inArray(tenants.id, live.map((t) => t.id))).all(),
    );
    for (const t of flags) byId.set(t.id, { ...t, via: "platform_admin" });
  } else {
    // The home workspace is the stored one: a grant leaves `user.tenantId` at home.
    const home = await read("home_workspace", () => db.select(columns).from(tenants).where(eq(tenants.id, user.tenantId)).get());
    if (home) byId.set(home.id, { ...home, via: "home" });
    const grants = await read("federation_grants", () =>
      db
        .select({ federationId: federationMemberships.federationId, role: federationMemberships.role })
        .from(federationMemberships)
        .where(eq(federationMemberships.userId, user.id))
        .all(),
    );
    if (grants.length > 0) {
      const roleOf = new Map(grants.map((g) => [g.federationId, g.role as "steward" | "staff"]));
      const reached = await read("grant_workspaces", () =>
        db
          .select({ ...columns, federationId: tenants.federationId })
          .from(tenants)
          .innerJoin(federations, eq(federations.id, tenants.federationId))
          .where(
            and(
              inArray(tenants.federationId, [...roleOf.keys()]),
              eq(tenants.kind, "tenant"),
              eq(tenants.status, "active"),
              isNull(tenants.disabledAt),
              eq(federations.status, "active"),
            ),
          )
          .all(),
      );
      for (const t of reached) {
        if (byId.has(t.id)) continue;
        byId.set(t.id, { id: t.id, slug: t.slug, name: t.name, workSystemEnabled: t.workSystemEnabled, via: roleOf.get(t.federationId)! });
      }
    }
  }

  const ids = [...byId.keys()];
  const others = ids.filter((id) => id !== current.id);
  const stored = new Map<string, Standing | null>();
  if (others.length > 0 && !platformAdmin) {
    const rows = await read("standings", () =>
      db
        .select({ tenantId: workspaceStandings.tenantId, standing: workspaceStandings.standing })
        .from(workspaceStandings)
        .where(and(eq(workspaceStandings.userId, user.id), inArray(workspaceStandings.tenantId, others)))
        .all(),
    );
    for (const r of rows) stored.set(r.tenantId, (r.standing ?? null) as Standing | null);
  }
  let homeAdmin = false;
  if (!platformAdmin && byId.has(user.tenantId) && user.tenantId !== current.id) {
    const row = await read("home_flags", () =>
      db
        .select({ isAdmin: users.isAdmin, isSuperAdmin: users.isSuperAdmin, isCollabAdmin: users.isCollabAdmin })
        .from(users)
        .where(eq(users.id, user.id))
        .get(),
    );
    homeAdmin = !!row && (row.isAdmin || row.isSuperAdmin || row.isCollabAdmin);
  }

  return [...byId.values()]
    .map((t): ReachedWorkspace => {
      const isCurrent = t.id === current.id;
      const viaGrant = t.via === "steward" || t.via === "staff";
      const seesAll = isCurrent
        ? user.isAdmin || user.isSuperAdmin || user.isCollabAdmin
        : t.via === "platform_admin" || t.via === "steward" || (t.via === "home" && homeAdmin);
      const standing = isCurrent
        ? user.standing
        : t.via === "platform_admin"
          ? "reviewer"
          : effectiveStanding(stored.has(t.id) ? stored.get(t.id) : undefined, viaGrant).standing;
      return {
        id: t.id,
        slug: t.slug,
        name: t.name,
        workSystemEnabled: t.workSystemEnabled,
        origin: workspaceOrigin(opts.requestUrl, t.slug, opts.hostSuffix),
        current: isCurrent,
        via: t.via,
        viaGrant,
        seesAll,
        standing,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// @version v0.12.0
