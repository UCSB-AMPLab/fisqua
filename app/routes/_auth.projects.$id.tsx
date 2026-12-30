/**
 * Project Layout
 *
 * This layout is the shared frame for every project-scoped page: the
 * sidebar project selector, the secondary navigation pills (Overview,
 * Volumes, Pendientes, Users, General settings), and the project header.
 * Pendientes, the project's backlog, shows to whoever may assign the
 * project's work: its Lead, a workspace admin or the cataloguing area's
 * admin. The loader admits them whether or not they belong to the
 * project, as Pendientes does; anyone else needs a membership. It loads the project
 * record once and passes it to children through the React Router
 * outlet context.
 *
 * The layout's loader checks the work system (`requireWorkSystem`), and
 * so does every loader and action of every child: a client can ask
 * for a child's loader alone (single fetch, `.data?_routes=`), and then
 * this loader does not run, so no child's gate may rest on it.
 * `tests/lib/work-system-capability.test.ts` fails when a child route
 * is added without its own gate.
 *
 * @version v0.12.0
 */

import { Outlet, NavLink, Link } from "react-router";
import { useTranslation } from "react-i18next";
import { userContext, tenantContext } from "../context";
import { requireWorkSystem } from "../lib/tenant";
import { PROJECT_ROLES } from "../lib/validation/enums";
import type { Route } from "./+types/_auth.projects.$id";
import { pageMeta } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.project?.name,
  );
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and } = await import("drizzle-orm");
  const { getProject } = await import("../lib/projects.server");
  const { requireProjectRole } = await import("../lib/permissions.server");
  const { projectMembers } = await import("../db/schema");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  requireWorkSystem(tenant);

  const project = await getProject(db, tenant.id, params.id);
  if (!project) {
    throw new Response("Not Found", { status: 404 });
  }

  // Whoever may assign the project's work (`mayAssign`: its Lead, a
  // workspace admin, the cataloguing area's admin) opens the project, as
  // its Pendientes does; anyone else needs a membership (an admin
  // bypasses the role check, not the tenant scope).
  const { loadTaskActor } = await import("../lib/tasks/actor.server");
  const { mayAssign } = await import("../lib/tasks/policy");
  const assigner = mayAssign(await loadTaskActor(db, tenant, user), { projectId: params.id, module: "cataloguing" });
  if (!assigner) {
    await requireProjectRole(db, tenant.id, user.id, params.id, [...PROJECT_ROLES], user.isAdmin);
  }

  // Get user's specific role for conditional UI
  const membership = await db
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.projectId, params.id),
        eq(projectMembers.userId, user.id)
      )
    )
    .get();

  return { project, user, userRole: membership?.role || null, mayAssign: assigner };
}

export default function ProjectLayout({ loaderData }: Route.ComponentProps) {
  const { project, user, userRole } = loaderData;
  const isLead = userRole === "lead" || user.isAdmin;
  const mayAssignWork = loaderData.mayAssign;
  const { t } = useTranslation("project");

  const tabClass = ({ isActive }: { isActive: boolean }) =>
    `border-b-2 px-1 pb-2 text-sm font-medium ${
      isActive
        ? "border-stone-900 text-stone-900"
        : "border-transparent text-stone-500 hover:border-stone-300 hover:text-stone-700"
    }`;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8">
      {/* Breadcrumb */}
      <nav className="mb-4 text-sm text-stone-500">
        <Link to="/admin/cataloguing/projects" className="hover:text-stone-700">
          {t("nav.all_projects")}
        </Link>
        <span className="mx-2">/</span>
        <span className="text-stone-900">{project.name}</span>
      </nav>

      {/* Section navigation */}
      <div className="mb-6 flex gap-4 border-b border-stone-200">
        <NavLink to={`/projects/${project.id}/overview`} className={tabClass}>
          {t("tab.overview")}
        </NavLink>
        {isLead && (
          <NavLink to={`/projects/${project.id}/volumes`} className={tabClass}>
            {t("tab.volumes")}
          </NavLink>
        )}
        {mayAssignWork && (
          <NavLink to={`/projects/${project.id}/pendientes`} className={tabClass}>
            {t("tab.backlog")}
          </NavLink>
        )}
        {isLead && (
          <NavLink to={`/projects/${project.id}/members`} className={tabClass}>
            {t("tab.users")}
          </NavLink>
        )}
        {isLead && (
          <NavLink to={`/projects/${project.id}/settings`} className={tabClass}>
            {t("tab.general_settings")}
          </NavLink>
        )}
      </div>

      <Outlet />
    </div>
  );
}

// @version v0.12.0
