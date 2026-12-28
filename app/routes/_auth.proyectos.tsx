/**
 * My Projects — /proyectos
 *
 * This page lists the projects the signed-in member belongs to in this
 * workspace, each as a card (a lead's card links to the project's
 * Volumes, Pendientes and Settings; anyone else's opens the project),
 * and the recent activity of those projects. The person's own tasks and
 * the work waiting for their review are on My work and To review.
 * Project administration (create, archive, delete) lives in
 * `/admin/cataloguing/projects`.
 *
 * Everything the page shows belongs to ONE tenant: the one whose host
 * is being served. The caller's memberships span every tenant their
 * account works in, so each query joins up to `projects` or filters on
 * the row's own `tenant_id` before anything reaches the page.
 *
 * @version v0.12.0
 */

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { BookOpen, ClipboardList, Settings, ArrowRight } from "lucide-react";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { useFormatters } from "../lib/use-formatters";
import type { Route } from "./+types/_auth.proyectos";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("dashboard:member_dashboard.page_title"),
  );
}

export async function loader({ context }: Route.LoaderArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, inArray, and, desc } = await import("drizzle-orm");
  const { projects, projectMembers, activityLog, users } = await import("../db/schema");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // Crowdsourcing surface: 404 where the tenant does not have the
  // module, rather than rendering the visitor's other tenants' work
  // under this tenant's name.
  requireCapability(tenant, "work_system");

  // 1. User's project memberships — in THIS tenant. `project_members`
  //    has no tenant_id of its own, so the scope comes from the
  //    owning project row.
  const memberships = await db
    .select({
      projectId: projectMembers.projectId,
      role: projectMembers.role,
    })
    .from(projectMembers)
    .innerJoin(projects, eq(projectMembers.projectId, projects.id))
    .where(
      and(
        eq(projectMembers.userId, user.id),
        eq(projects.tenantId, tenant.id)
      )
    )
    .all();

  const projectIds = [...new Set(memberships.map((m) => m.projectId))];

  const { heldWorkflowRoles } = await import("../lib/people");

  // Build per-project role map (a user can be lead of one and a member
  // of another); each project keeps the highest role the user holds
  // there, from the row and their standing.
  const { highestProjectRole } = await import("../lib/permissions.server");
  const membershipsByProject = new Map<string, { role: string }[]>();
  for (const m of memberships) {
    const rows = membershipsByProject.get(m.projectId) ?? [];
    rows.push(m);
    membershipsByProject.set(m.projectId, rows);
  }
  const projectRoleMap = new Map<string, string>();
  for (const [pid, rows] of membershipsByProject) {
    const top = highestProjectRole(heldWorkflowRoles(rows, user.standing));
    if (top) projectRoleMap.set(pid, top);
  }

  if (projectIds.length === 0) {
    return { userProjects: [], messages: [] };
  }

  // Fetch project names for labels
  const projectList = await db
    .select({ id: projects.id, name: projects.name, description: projects.description })
    .from(projects)
    .where(
      and(
        inArray(projects.id, projectIds),
        eq(projects.tenantId, tenant.id)
      )
    )
    .all();
  const projectNameMap = new Map(projectList.map((p) => [p.id, p.name]));

  // Build user's project list with roles for the management section
  const userProjects = projectList.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    role: projectRoleMap.get(p.id) || "cataloguer",
  }));

  // 2. Messages — activity log + comments from user's projects
  const recentActivity = await db
    .select({
      id: activityLog.id,
      event: activityLog.event,
      detail: activityLog.detail,
      createdAt: activityLog.createdAt,
      userId: activityLog.userId,
      projectId: activityLog.projectId,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.tenantId, tenant.id),
        inArray(activityLog.projectId, projectIds)
      )
    )
    .orderBy(desc(activityLog.createdAt))
    .limit(50)
    .all();

  // Resolve user names for activity
  const actorIds = [...new Set(recentActivity.map((a) => a.userId))];
  const actorMap = new Map<string, string>();
  if (actorIds.length > 0) {
    const actorRows = await db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, actorIds))
      .all();
    for (const u of actorRows) {
      actorMap.set(u.id, u.name ?? u.id);
    }
  }

  const messagesData = recentActivity.map((a) => ({
    id: a.id,
    type: "activity" as const,
    event: a.event,
    detail: a.detail,
    createdAt: a.createdAt,
    actorName: actorMap.get(a.userId) ?? "",
    projectName: a.projectId ? (projectNameMap.get(a.projectId) ?? "") : "",
  }));

  return { userProjects, messages: messagesData };
}

export default function ProyectosPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation(["dashboard", "project", "workflow"]);
  const { userProjects, messages } = loaderData;

  return (
    <div className="mx-auto max-w-7xl px-8 py-12">
      <h1 className="font-serif text-2xl font-semibold text-stone-900">
        {t("dashboard:member_dashboard.page_title")}
      </h1>

      {userProjects.length > 0 && (
        <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2">
          {userProjects.map((p) => (
            <ProjectManagementCard key={p.id} project={p} />
          ))}
        </div>
      )}

      <section className="mt-10">
        <h2 className="font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">
          {t("dashboard:heading.recent_activity")}
        </h2>
        <div className="mt-3 rounded-lg border border-stone-200 bg-white p-4">
          {messages.length > 0 ? (
            <ActivityFeed items={messages} />
          ) : (
            <p className="font-sans text-sm text-stone-500">{t("dashboard:member_dashboard.empty_messages")}</p>
          )}
        </div>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Activity feed for messages section
// ---------------------------------------------------------------------------

type ActivityItem = {
  id: string;
  type: "activity";
  event: string;
  detail: string | null;
  createdAt: number;
  actorName: string;
  projectName: string;
};

function ActivityFeed({ items }: { items: ActivityItem[] }) {
  const { t } = useTranslation("dashboard");
  const { formatIsoDateTime } = useFormatters();

  return (
    <div className="divide-y divide-stone-100">
      {items.map((item) => (
        <div key={item.id} className="py-3 first:pt-0 last:pb-0">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm text-stone-900">
                <span className="font-medium">{item.actorName}</span>{" "}
                <span className="text-stone-600">
                  {t(`activity.event.${item.event}`)}
                </span>
              </p>
              {item.projectName && (
                <p className="mt-0.5 text-xs text-stone-500">
                  {item.projectName}
                </p>
              )}
            </div>
            <time className="shrink-0 text-xs text-stone-400">
              {formatIsoDateTime(item.createdAt).slice(0, 16)}
            </time>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Project management card — links to volumes, assignments, settings
// ---------------------------------------------------------------------------

function ProjectManagementCard({
  project,
}: {
  project: { id: string; name: string; description: string | null; role: string };
}) {
  const { t } = useTranslation(["project", "workflow"]);
  // Leads get the management links; no role pill shows here (the
  // project list is not project context).
  const isLead = project.role === "lead";

  return (
    <div className="rounded-lg border border-stone-200 bg-white p-5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-heading text-base font-semibold text-stone-700">
            {project.name}
          </h3>
          {project.description && (
            <p className="mt-0.5 text-xs text-stone-400 line-clamp-1">
              {project.description}
            </p>
          )}
        </div>
      </div>
      {isLead && (
        <div className="mt-3 flex items-center gap-3">
          <Link
            to={`/projects/${project.id}/volumes`}
            className="inline-flex items-center gap-1 rounded-md bg-stone-50 px-2.5 py-1.5 text-xs font-medium text-stone-700 ring-1 ring-stone-200 hover:bg-stone-100"
          >
            <BookOpen className="h-3.5 w-3.5" />
            {t("project:tab.volumes")}
          </Link>
          <Link
            to={`/projects/${project.id}/pendientes`}
            className="inline-flex items-center gap-1 rounded-md bg-stone-50 px-2.5 py-1.5 text-xs font-medium text-stone-700 ring-1 ring-stone-200 hover:bg-stone-100"
          >
            <ClipboardList className="h-3.5 w-3.5" />
            {t("project:tab.backlog")}
          </Link>
          <Link
            to={`/projects/${project.id}/settings`}
            className="inline-flex items-center gap-1 rounded-md bg-stone-50 px-2.5 py-1.5 text-xs font-medium text-stone-700 ring-1 ring-stone-200 hover:bg-stone-100"
          >
            <Settings className="h-3.5 w-3.5" />
            {t("project:tab.settings")}
          </Link>
        </div>
      )}
      {!isLead && (
        <div className="mt-3">
          <Link
            to={`/projects/${project.id}`}
            className="inline-flex items-center gap-1 text-xs font-medium text-indigo hover:underline"
          >
            {t("project:tab.open_project")}
            <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      )}
    </div>
  );
}

/* @version v0.12.0 */
