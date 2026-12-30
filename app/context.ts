/**
 * User Context
 *
 * This module deals with the typed slots that `authMiddleware` uses to
 * hand the signed-in user, the resolved tenant, and the impersonation
 * envelope to every loader and action in the authenticated tree.
 * Reading them in a
 * loader or action looks like `const user = context.get(userContext)` --
 * the middleware guarantees it is populated, so route code can assume
 * the user exists without re-querying the database.
 *
 * The `User` shape also defines the role-flag surface that gates access
 * across the app. A plain `isAdmin` is no longer enough at v0.3 -- the
 * admin back-office splits responsibilities across four role flags:
 *
 *   - `isSuperAdmin` unlocks the publish pipeline and promote, and is
 *     the only role that can flip other users' role flags.
 *   - `isCollabAdmin` unlocks project management, team invites, and
 *     the cross-project dashboard without reaching into records or
 *     publishing.
 *   - `isUserManager` unlocks day-to-day user administration --
 *     invites, profile edits, project assignment -- without publish
 *     rights.
 *   - `isArchiveUser` is the Reader: read-only access to the
 *     workspace's published records under `/records`. A Reader with
 *     no other role is kept to those pages (`app/lib/reader.server.ts`).
 *
 * Four area-admin flags sit beside them -- `isRecordsAdmin`,
 * `isAuthoritiesAdmin`, `isImportsAdmin`, `isDigitizationAdmin` -- each
 * passing one area of the workspace's administration, where `isAdmin`
 * passes all four. `app/lib/user-access.server.ts` holds the checks.
 * They are not role flags in the sense above: operators do not
 * impersonate them and a federation grant sets them all to false.
 * `worksInEveryArea` is set only by a federation grant: the holder does
 * the work of every area without administering one.
 *
 * `standing` is the person's standing (Volunteer, Cataloguer or
 * Reviewer) in the request workspace, or null for none, and
 * `standingSource` says where it comes from: the workspace's own row,
 * the federation's default for a grant-holder with no row, or the
 * platform admin's fixed Reviewer (`app/lib/standings.server.ts`). A
 * person with a standing sees collaborative cataloguing and can be
 * added to projects. `pronouns` is the person's own choice of she, he
 * or they, or null; screens show it beside the name and the Spanish
 * bundle chooses the form of every noun about the person from it.
 *
 * Plus `githubId` for users who signed in with GitHub OAuth, so the
 * profile UI can show the link and prevent accidental duplicate accounts.
 *
 * Multi-tenancy adds the `tenantId` field to `User`. Every authenticated
 * request now resolves both the user and the tenant the request
 * targets, and `authMiddleware` asserts `user.tenantId === tenant.id`
 * at the request boundary -- the per-request invariant that downstream
 * loaders rely on. The matching `tenantContext` slot below carries
 * the resolved tenant row (capability flags, descriptive standard,
 * status -- the full Drizzle inference of the `tenants` table)
 * alongside the user; loaders in the `_auth` tree read both via
 * `context.get(userContext)` and `context.get(tenantContext)`. The
 * attachment point is `app/middleware/auth.server.ts`, which
 * resolves the tenant from the request `Host` header right after
 * the user lookup. `requestTenantContext` holds that lookup for the
 * whole request, so a tenant the i18next middleware already read for
 * its default language is not read twice.
 *
 * `impersonationContext` is a third typed slot that carries the
 * operator's impersonation state (role being impersonated, the handoff
 * session id, and `lastActivityAt`) when the request is inside an
 * impersonation envelope, or `null` otherwise. Layouts read it to
 * render the persistent banner and routes that gate on role read it
 * to honour the role-override semantics. The middleware populates it
 * from the session payload's optional `impersonating` field.
 *
 * `grantContext` is a fourth typed slot carrying the federation grant
 * under which the request is being served (federation role, the covered
 * federation, and the grant-holder's home tenant), or `null` for the
 * common home-access request. When it is populated the middleware has
 * ALSO replaced `userContext`'s role flags with the grant's effective
 * member-tenant flags (see `app/lib/federation.server.ts`), so ordinary
 * role gates need no grant awareness; `grantContext` is for surfaces
 * that must know a request is cross-tenant (a grant banner, the
 * steward-gate helpers, grant-write audit).
 *
 * `d1OverloadedContext` records that the error that failed the request
 * was a D1 overload refusal, and `d1FailedReadsContext` names the reads
 * D1 refused after their retries in this request, so the root
 * `serviceBusyMiddleware` can answer that request's 500 with a 503 and
 * name the reads in its log line.
 *
 * @version v0.12.0
 */

// --- TEMPLATE INFRASTRUCTURE --- do not modify when extending

import { createContext } from "react-router";
import type { tenants } from "./db/schema";
import type { Standing } from "./lib/validation/enums";
import type { Pronouns, StandingSource } from "./lib/people";

export type User = {
  id: string;
  tenantId: string;
  email: string;
  name: string | null;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isCollabAdmin: boolean;
  isArchiveUser: boolean;
  isUserManager: boolean;
  isRecordsAdmin: boolean;
  isAuthoritiesAdmin: boolean;
  isImportsAdmin: boolean;
  isDigitizationAdmin: boolean;
  /**
   * Set only on the effective user of a federation grant: the holder
   * works in every area of the member workspace without administering
   * any (`canWorkInArea`). Never read from or written to `users`.
   */
  worksInEveryArea?: boolean;
  /** The standing in the request workspace; null for none. */
  standing: Standing | null;
  standingSource: StandingSource;
  pronouns: Pronouns | null;
  lastActiveAt: number | null;
  githubId: string | null;
};

/**
 * The Drizzle-inferred row shape for a single `tenants` table row,
 * including the boolean capability flags
 * (`workSystemEnabled`, `vocabularyHubEnabled`,
 * `publishPipelineEnabled`, `multiRepositoryEnabled`,
 * `authoritiesEnabled`, `importsEnabled`, `mediaPipelineEnabled`,
 * `digitizationEnabled`), the
 * `kind` discriminator (`"tenant"` | `"platform"`), and
 * descriptive-standard / status fields.
 */
export type Tenant = typeof tenants.$inferSelect;

export const userContext = createContext<User>();
export const tenantContext = createContext<Tenant>();

/**
 * The request's tenant lookup, shared by everything that resolves the
 * tenant from the `Host` header during one request. The i18next
 * middleware runs at the root and reads the tenant's default language
 * only when neither `?lang=` nor the `lang` cookie names one; the auth
 * middleware and the sign-in loader then take the same lookup through
 * `resolveRequestTenant` (`app/lib/tenant.ts`) instead of reading the
 * row again. `null` until something has resolved the tenant. A lookup
 * that failed is kept as the rejected promise, so every caller gets the
 * resolver's bare 404.
 */
export const requestTenantContext = createContext<Promise<Tenant> | null>(null);

/**
 * True once the router's error handling (`handleError` in
 * `app/entry.server.tsx`) has been given a D1 overload refusal for this
 * request: the error that failed the request was itself an overload. An
 * overload a caller caught and absorbed never reaches it. Set through
 * `noteD1Overload`; read by `serviceBusyMiddleware`.
 */
export const d1OverloadedContext = createContext<boolean>(false);

/**
 * The names of the reads and writes D1 refused as overloaded in this
 * request after their retries, absorbed or not, for the
 * `service_busy_503` log line. Set through `retryD1Read` and
 * `runD1Write` (`app/lib/d1-overload.ts`).
 */
export const d1FailedReadsContext = createContext<readonly string[]>([]);

/**
 * Operator impersonation envelope state.
 * Populated by `authMiddleware` from the session payload's optional
 * `impersonating` field. `null` when the current request is NOT an
 * impersonation envelope (the common case); a populated object when
 * it is. Layouts read it to render the persistent banner; routes
 * that gate on role read it to honour the role-override semantics.
 */
export type ImpersonatingState = {
  role:
    | "isAdmin"
    | "isSuperAdmin"
    | "isCollabAdmin"
    | "isArchiveUser"
    | "isUserManager"
    | "isCataloguer";
  sessionId: string;
  lastActivityAt: number;
};

export const impersonationContext = createContext<ImpersonatingState | null>();

/**
 * Federation grant envelope state. Populated by `authMiddleware` when a
 * user reaches a member tenant of a federation they hold a
 * `federation_memberships` row in (their home tenant is elsewhere);
 * `null` for the common home-access request. `role` is the federation
 * role (`steward` | `staff`), `federationId` the covered federation, and
 * `homeTenantId` the grant-holder's home tenant (the audit actor tenant).
 * When populated, `userContext`'s role flags are the grant's effective
 * member-tenant flags, not the user's home-tenant flags.
 */
export type GrantState = {
  role: "steward" | "staff";
  federationId: string;
  homeTenantId: string;
};

export const grantContext = createContext<GrantState | null>();

// @version v0.12.0
