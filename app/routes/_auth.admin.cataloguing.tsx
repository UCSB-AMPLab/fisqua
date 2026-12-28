/**
 * Cataloguing Admin Layout
 *
 * This layout is the parent route for the cataloguing admin subsection in the sidebar.
 * Holds the guard, `requireCollabAdmin`, that admits cataloguing
 * admins, tenant admins and superadmins to Projects and Team. Create
 * descriptions sits outside it, with its own checks. Renders the active
 * child route through `<Outlet />`.
 *
 * Capability gate. The first data-access action in the loader is
 * `requireWorkSystem(tenant)`, which throws a bare
 * `Response(null, {status: 404})` when the tenant has the work system
 * off. Every child's loader and action checks it again itself, since a
 * client can ask for a child's loader alone and this loader then does
 * not run. The 404 is the structural
 * backstop for the sidebar gate: a UI user never sees the link, but
 * a direct-URL hit (or a dormant `isCataloguer=true` flag from a
 * prior tenant configuration) cannot reach the cataloguing surface
 * either.
 *
 * @version v0.12.0
 */

import { Outlet } from "react-router";
import { tenantContext, userContext } from "../context";
import { requireWorkSystem } from "../lib/tenant";
import type { Route } from "./+types/_auth.admin.cataloguing";

export async function loader({ context }: Route.LoaderArgs) {
  const { requireCollabAdmin } = await import("../lib/permissions.server");

  const user = context.get(userContext);
  requireCollabAdmin(user);
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);

  return { user };
}

export default function AdminCataloguingLayout() {
  return (
    <div className="mx-auto max-w-7xl px-8 py-8">
      <Outlet />
    </div>
  );
}

// @version v0.12.0
