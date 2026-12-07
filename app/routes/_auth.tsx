/**
 * Authenticated App Shell
 *
 * This layout is the parent route for everything behind login. It
 * runs the auth guard, loads the sidebar payload — projects the
 * caller belongs to, plus
 * admin visibility flags — and renders the three-column shell:
 * sidebar, top bar, outlet. The Fisqua version and the partner logos
 * sit at the foot of the sidebar, so the content column holds the page
 * alone. The shell manages the sidebar collapse
 * state and the mobile drawer, exposing both through the outlet
 * context so nested pages can react.
 *
 * The loader reads `tenantContext` (populated by `authMiddleware`
 * after resolving the request `Host` header) and surfaces the
 * capability flags to the `<Sidebar>` so capability-off nav surfaces
 * are hidden. On a tenant with the digitization capability it also
 * reads whether the user works in capture or reviews one of the
 * tenant's volumes; on every tenant it reads whether they steward a
 * federation with the preservation capability. Together these decide
 * the Digitization section's items.
 *
 * Two middlewares run before any loader or action under this layout:
 * `authMiddleware`, which resolves the user and tenant, then
 * `confineMemberAccess`, which keeps a Reader with no other role on
 * `/records` and a member with no role, project membership or grant on
 * `/no-access` (both may also open their settings). The loader passes
 * the same kind of member (`access`) to the sidebar, which shows each
 * kind only what it can open.
 *
 * The loader also gives the top bar its workspace switcher: the
 * person's home workspace and every active workspace of a federation
 * they hold a grant in, or, for a platform admin outside an
 * impersonation session, every workspace of kind `tenant` that is not
 * disabled (`liveWorkspaces`, `app/lib/platform-admin.server.ts`). The
 * platform-admin flag is read from the user row for this request.
 *
 * Every read the loader makes, its own and those of the helpers it
 * calls, is retried while D1 refuses it as overloaded (`retryD1Read`,
 * `app/lib/d1-overload.ts`), under a name of its own and with the
 * request and its context. A refusal that outlasts the retries fails the
 * request; the app's `handleError` records it and the root
 * `serviceBusyMiddleware` answers 503 with the busy page in place of the
 * router's 500.
 *
 * @version v0.11.0
 */

import { useState, useEffect } from "react";
import { Form, Outlet, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import {
  grantContext,
  impersonationContext,
  tenantContext,
  userContext,
} from "../context";
import { Sidebar } from "../components/layout/sidebar";
import { ImpersonationBanner } from "../components/layout/impersonation-banner";
import { WorkspaceSwitcher } from "../components/layout/workspace-switcher";
import { FisquaMark } from "../components/landing/landing-mark";
import type { Route } from "./+types/_auth";

export const middleware = [
  async (args: any, next: any) => {
    const { authMiddleware } = await import("../middleware/auth.server");
    return authMiddleware(args, next);
  },
  // Keeps a Reader with no other role inside /records and a member with
  // no role, project membership or grant on /no-access.
  async (args: any, next: any) => {
    const { confineMemberAccess } = await import("../lib/reader.server");
    return confineMemberAccess(args, next);
  },
];

export async function loader({ request, context }: Route.LoaderArgs) {
  const { getAppConfig } = await import("../lib/config.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { projectMembers, projects } = await import("../db/schema");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  // Read the impersonation envelope so the layout can render the
  // persistent banner. Always populated (the middleware attaches
  // `null` when no envelope is active) per the
  // `impersonationContext` contract in `app/context.ts`.
  const impersonating = context.get(impersonationContext);
  const env = context.cloudflare.env;
  const { appName } = getAppConfig(env);

  // Compute hasAnyProjectMembership so the sidebar can show the
  // Collaborative Cataloguing section to project-member-only users.
  // Memberships held on other tenants' projects must not raise the
  // section here: it is the affordance that leads into the
  // crowdsourcing tree, and on this host that tree holds this
  // tenant's work only.
  const db = drizzle(env.DB);
  const { retryD1Read } = await import("../lib/d1-overload");
  const site = { request, context };
  const read = <T,>(name: string, run: () => Promise<T>): Promise<T> =>
    retryD1Read(run, undefined, undefined, { ...site, read: name });
  // Memberships count only where the work system is on.
  const { activeProjectMemberships } = await import("../lib/projects.server");
  const membershipRows = await read("layout_project_membership", () => activeProjectMemberships(db, tenant, user.id, 1));
  const hasAnyProjectMembership = membershipRows.length > 0;

  // What kind of member this is, for the sidebar: a Reader with no
  // other role sees only the records pages, a member with no access
  // sees none. The same rule `confineMemberAccess` enforces.
  const { memberAccess } = await import("../lib/reader.server");
  const access = await memberAccess(
    db,
    tenant,
    user,
    {
      hasGrant: context.get(grantContext) !== null,
      isImpersonating: impersonating !== null,
    },
    site,
  );

  // Surface only the capability flags the sidebar needs;
  // structurally matches `SidebarTenant` so the prop typecheck is a
  // simple shape match rather than a wider Tenant cast. Keeping the
  // payload narrow also avoids accidentally serialising capability
  // flags that future surfaces gate on but the layout itself does
  // not consume.
  const tenantCaps = {
    workSystemEnabled: tenant.workSystemEnabled,
    vocabularyHubEnabled: tenant.vocabularyHubEnabled,
    publishPipelineEnabled: tenant.publishPipelineEnabled,
    multiRepositoryEnabled: tenant.multiRepositoryEnabled,
    authoritiesEnabled: tenant.authoritiesEnabled,
    importsEnabled: tenant.importsEnabled,
    digitizationEnabled: tenant.digitizationEnabled,
  };

  // Who the user is to capture work, for the Digitization section: read
  // only where the capability is on, since the section is gone elsewhere.
  let capture = { manager: false, worker: false, reviewer: false };
  if (tenant.digitizationEnabled) {
    const { captureAccess } = await import("../lib/capture/screens.server");
    capture = await captureAccess(db, tenant, user, site);
  }
  // The Preservation item, last in the Digitization section, or alone
  // under its heading where the capability is off: for the stewards of a
  // federation with the preservation capability, on every tenant.
  const { canOpenPreservation } = await import("../lib/preservation/access.server");
  const preservation = (await canOpenPreservation(db, user, tenant, site)) !== null;

  // Pending-decisions badge for its sidebar entry: the whole open
  // queue, not one tab — candidate duplicate pairs plus open authority
  // proposals plus proposed vocabulary terms. Computed only for those
  // who pass the authorities area on authorities-on tenants, and only
  // on the duplicates worklist itself (`showsDuplicateBadge`): the
  // duplicates part is two GROUP BY scans over lower(display_name),
  // which no index serves, over every entity and place, plus a join
  // over the ledger. On a federation of 82,000 records one scan reads
  // about 164,000 rows, and running it on every page of the
  // authorities section overloaded D1. Every other page renders the
  // nav entry without a pill. A stored candidate list will
  // make the count cheap enough to show everywhere.
  // The duplicates part is the CHEAP approximation (exact
  // lowercase-name collision pairs minus dismissed pairs), not the
  // worklist's accent-normalised number; see `getDuplicateBadgeCounts`.
  let duplicateCount = 0;
  const { canWorkInArea } = await import("../lib/user-access.server");
  const { showsDuplicateBadge } = await import("../lib/authority-duplicates.server");
  const onDuplicatesPage = showsDuplicateBadge(new URL(request.url).pathname);
  if (
    onDuplicatesPage &&
    tenant.authoritiesEnabled &&
    canWorkInArea(user, "authorities")
  ) {
    const { getDuplicateBadgeCounts } = await import(
      "../lib/authority-duplicates.server"
    );
    const { loadPendingDecisionCounts } = await import(
      "../lib/pending-decisions.server"
    );
    // Duplicates are counted over what this tenant can see: the shared
    // space and its own records, never another tenant's private ones.
    // Vocabulary proposals join the count only for someone who can open
    // the vocabulary tab (the records area, on a tenant with the hub).
    const [counts, pending] = await Promise.all([
      getDuplicateBadgeCounts(db, tenant.federationId, tenant.id, site),
      loadPendingDecisionCounts(db, tenant, site),
    ]);
    const vocabularyTab =
      canWorkInArea(user, "records") && tenant.vocabularyHubEnabled;
    duplicateCount =
      counts.entities +
      counts.places +
      pending.authorityProposals +
      (vocabularyTab ? pending.vocabularyProposals : 0);
  }

  // Surface a narrow `impersonating` payload for the banner. Empty
  // shape (null) when no envelope is active. We deliberately do NOT
  // expose `sessionId` or `lastActivityAt` to client-side render —
  // role + tenant name are sufficient for the banner copy.
  const impersonatingForBanner = impersonating
    ? { role: impersonating.role, tenantName: tenant.name }
    : null;

  // Workspace switcher (multi-workspace users only): the user's home
  // tenant plus every active tenant in a federation they hold a grant
  // into, or, for a platform admin, every live workspace, since they
  // are at home in each. Single-workspace users get `null` and the top bar renders
  // the tenant name as plain text — the switcher affordance exists
  // only where there is somewhere to switch to. Links are absolute
  // (sessions are host-scoped; a first hop may ask for a sign-in).
  let workspaces: Array<{ name: string; url: string; current: boolean }> | null =
    null;
  {
    const { federationMemberships, tenants } = await import("../db/schema");
    const { inArray, isNull, and: andOp, eq: eqOp } = await import("drizzle-orm");
    const { liveWorkspaces, readIsPlatformAdmin } = await import(
      "../lib/platform-admin.server"
    );
    let byId: Map<string, { id: string; slug: string; name: string }> | null = null;
    if (
      impersonating === null &&
      (await read("layout_platform_admin", () => readIsPlatformAdmin(db, user.id)))
    ) {
      byId = new Map(
        (await read("layout_live_workspaces", () => liveWorkspaces(db))).map((t) => [t.id, t]),
      );
    }
    const grants = byId
      ? []
      : await read("layout_federation_grants", () =>
          db
            .select({ federationId: federationMemberships.federationId })
            .from(federationMemberships)
            .where(eqOp(federationMemberships.userId, user.id))
            .all(),
        );
    if (grants.length > 0) {
      const fedIds = grants.map((g) => g.federationId);
      const reachable = await read("layout_reachable_workspaces", () =>
        db
          .select({ id: tenants.id, slug: tenants.slug, name: tenants.name })
          .from(tenants)
          .where(
            andOp(
              inArray(tenants.federationId, fedIds),
              eqOp(tenants.status, "active"),
              isNull(tenants.disabledAt),
            ),
          )
          .all(),
      );
      const home = await read("layout_home_workspace", () =>
        db
          .select({ id: tenants.id, slug: tenants.slug, name: tenants.name })
          .from(tenants)
          .where(eqOp(tenants.id, user.tenantId))
          .get(),
      );
      byId = new Map(reachable.map((t) => [t.id, t]));
      if (home) byId.set(home.id, home);
    }
    if (byId && byId.size > 1) {
      const reqUrl = new URL(request.url);
      const hostSuffix = reqUrl.hostname.split(".").slice(1).join(".");
      workspaces = [...byId.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((t2) => ({
          name: t2.name,
          url: `${reqUrl.protocol}//${t2.slug}.${hostSuffix}${reqUrl.port ? ":" + reqUrl.port : ""}/dashboard`,
          current: t2.id === tenant.id,
        }));
    }
  }

  return {
    user,
    appName,
    tenantName: tenant.name,
    workspaces,
    hasAnyProjectMembership,
    access,
    tenant: tenantCaps,
    impersonating: impersonatingForBanner,
    preservation,
    duplicateCount,
    capture,
  };
}

export default function CatalogacionLayout({ loaderData }: Route.ComponentProps) {
  const location = useLocation();
  const { t } = useTranslation("common");
  const { t: tDashboard } = useTranslation("dashboard");

  // Detect the focused work surfaces — volume viewer, description
  // editor and capture QC viewer. Their URL paths are
  // /projects/:projectId/volumes/:volumeId,
  // /projects/:projectId/describe/:entryId and
  // /admin/capture/qc/:volumeId; matching by file name
  // substrings ("/viewer/", "/describe/") miss the volume URL because
  // the route file name contains "viewer" but the URL does not.
  const isViewer = /^\/projects\/[^/]+\/volumes\/[^/]+\/?$/.test(
    location.pathname,
  );
  const isDescriptionEditor = /^\/projects\/[^/]+\/describe\/[^/]+\/?$/.test(
    location.pathname,
  );
  const isCaptureViewer = /^\/admin\/capture\/qc\/[^/]+\/?$/.test(location.pathname);
  // All three render their own full-height layouts, so the chrome's content
  // slot drops its padding and overflow behaviour for them and defaults
  // the sidebar to its narrow rail to maximise working space.
  const isFocusedSurface = isViewer || isDescriptionEditor || isCaptureViewer;

  // Sidebar collapse state — initialise false, read localStorage on mount
  const [collapsed, setCollapsed] = useState(false);
  // Per-visit override for focused surfaces. The narrow rail is the
  // default on viewer/describer, but the toggle still works; resets to
  // `null` (i.e. back to default) when navigating between focused and
  // non-focused routes so the saved preference doesn't get clobbered.
  const [focusedOverride, setFocusedOverride] = useState<boolean | null>(null);

  useEffect(() => {
    const stored = localStorage.getItem("sidebar-collapsed");
    if (stored === "true") {
      setCollapsed(true);
    }
  }, []);

  useEffect(() => {
    setFocusedOverride(null);
  }, [isFocusedSurface]);

  const effectiveCollapsed = isFocusedSurface
    ? (focusedOverride ?? true)
    : collapsed;

  const toggleCollapsed = () => {
    if (isFocusedSurface) {
      setFocusedOverride((prev) => !(prev ?? true));
      return;
    }
    setCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem("sidebar-collapsed", String(next));
      return next;
    });
  };

  return (
    <div className="flex h-screen flex-col bg-white">
      {/* Persistent impersonation banner. Renders above the existing
          chrome on every tenant subdomain page during an operator
          impersonation envelope. Cannot be dismissed; the only exit
          is the End-impersonation button which posts to
          `/end-impersonation`. */}
      {loaderData.impersonating ? (
        <ImpersonationBanner
          role={loaderData.impersonating.role}
          tenantName={loaderData.impersonating.tenantName}
        />
      ) : null}
      {/* Header bar — wordmark in verdigris (Spectral 22px), partner
          name in stone-500 sans. Per design-system §Chrome. */}
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-stone-200 bg-stone-50 px-4">
        <div className="flex items-center">
          <FisquaMark className="h-7 w-7 shrink-0" color="var(--verdigris)" />
          <span className="ml-2 font-display text-2xl font-semibold leading-none text-verdigris">
            Fisqua
          </span>
          <div className="mx-3 h-5 w-px bg-stone-200" aria-hidden="true" />
          <WorkspaceSwitcher />
        </div>
        <div className="flex items-center gap-3">
          <span className="font-sans text-sm text-stone-500">
            {loaderData.user.email}
          </span>
          <Form method="post" action="/auth/logout">
            <button
              type="submit"
              className="font-sans text-sm font-medium text-indigo hover:underline"
            >
              {tDashboard("nav.log_out")}
            </button>
          </Form>
        </div>
      </header>

      {/* Main area: sidebar + content */}
      <div className="flex flex-1 overflow-hidden">
        {isFocusedSurface ? (
          // On focused surfaces the sidebar floats above the work area
          // when expanded, so the viewer/describer keeps its column
          // widths instead of reflowing. The fixed-width 64 px slot in
          // the flex row matches the collapsed rail; the absolute layer
          // overlays when the user expands.
          <div className="relative w-16 shrink-0">
            <div className="absolute inset-y-0 left-0 z-30 flex">
              <Sidebar
                user={{
                  isAdmin: loaderData.user.isAdmin,
                  isSuperAdmin: loaderData.user.isSuperAdmin,
                  isCollabAdmin: loaderData.user.isCollabAdmin,
                  isArchiveUser: loaderData.user.isArchiveUser,
                  isUserManager: loaderData.user.isUserManager,
                  isCataloguer: loaderData.user.isCataloguer,
                  isRecordsAdmin: loaderData.user.isRecordsAdmin,
                  isAuthoritiesAdmin: loaderData.user.isAuthoritiesAdmin,
                  isImportsAdmin: loaderData.user.isImportsAdmin,
                  worksInEveryArea: loaderData.user.worksInEveryArea,
                  hasAnyProjectMembership: loaderData.hasAnyProjectMembership,
                  access: loaderData.access,
                  isCaptureWorker: loaderData.capture.worker,
                  isCaptureReviewer: loaderData.capture.reviewer,
                  canOpenPreservation: loaderData.preservation,
                }}
                tenant={loaderData.tenant}
                collapsed={effectiveCollapsed}
                onToggle={toggleCollapsed}
                duplicateCount={loaderData.duplicateCount}
              />
            </div>
          </div>
        ) : (
          <Sidebar
            user={{
              isAdmin: loaderData.user.isAdmin,
              isSuperAdmin: loaderData.user.isSuperAdmin,
              isCollabAdmin: loaderData.user.isCollabAdmin,
              isArchiveUser: loaderData.user.isArchiveUser,
              isUserManager: loaderData.user.isUserManager,
              isCataloguer: loaderData.user.isCataloguer,
              isRecordsAdmin: loaderData.user.isRecordsAdmin,
              isAuthoritiesAdmin: loaderData.user.isAuthoritiesAdmin,
              isImportsAdmin: loaderData.user.isImportsAdmin,
              worksInEveryArea: loaderData.user.worksInEveryArea,
              hasAnyProjectMembership: loaderData.hasAnyProjectMembership,
              access: loaderData.access,
              isCaptureWorker: loaderData.capture.worker,
              isCaptureReviewer: loaderData.capture.reviewer,
              canOpenPreservation: loaderData.preservation,
            }}
            tenant={loaderData.tenant}
            collapsed={effectiveCollapsed}
            onToggle={toggleCollapsed}
            duplicateCount={loaderData.duplicateCount}
          />
        )}
        <div
          className={
            isFocusedSurface
              ? "flex min-w-0 flex-1 flex-col"
              : "relative flex flex-1 flex-col"
          }
        >
          <div
            className={
              isFocusedSurface
                ? "min-h-0 flex-1"
                : "flex-1 overflow-y-auto px-6 py-6"
            }
          >
            <Outlet />
          </div>
        </div>
      </div>
    </div>
  );
}

// @version v0.11.0
