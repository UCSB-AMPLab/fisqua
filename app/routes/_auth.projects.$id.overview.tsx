/**
 * Project Overview Page
 *
 * This page is the landing surface for one project: the table of the
 * volume board for the volumes the project holds, with how far each
 * module has taken each one and its open tasks. It changes nothing;
 * work is given out on the project's Pendientes.
 *
 * A project's volume with no description is not a row of the table,
 * which lists descriptions; the page says how many there are and, to
 * whoever may open them, links to the project's Volumes, where they are
 * listed.
 *
 * Any member of the project opens it, as does a workspace admin.
 *
 * @version v0.12.0
 */
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { userContext, tenantContext } from "../context";
import { VolumeFilters } from "../components/work/volume-filters";
import { VolumeTable } from "../components/work/volume-table";
import { requireWorkSystem } from "../lib/tenant";
import { PROJECT_ROLES } from "../lib/validation/enums";
import { pageMeta, heading, projectName } from "../lib/page-title";
import type { Route } from "./+types/_auth.projects.$id.overview";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("project:tab.overview"), projectName(args));
}

export async function loader({ request, params, context }: Route.LoaderArgs) {
  // Its own work-system gate: no gate rests on the layout above.
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  const { drizzle } = await import("drizzle-orm/d1");
  const { holdsProjectRole, requireProjectRole, PROJECT_VOLUMES_ROLES } = await import("../lib/permissions.server");
  const { loadProjectBoard } = await import("../lib/volume-board.server");
  const user = context.get(userContext);
  const memberships = await requireProjectRole(drizzle(context.cloudflare.env.DB), tenant.id, user.id, params.id, [...PROJECT_ROLES], user.isAdmin);
  const mayOpenVolumes = holdsProjectRole(memberships, PROJECT_VOLUMES_ROLES, user.isAdmin);
  return { projectId: params.id, mayOpenVolumes, ...(await loadProjectBoard(request, context as any, params.id)) };
}

export default function ProjectOverview({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("volume_board");
  const { board, unlinked, projectId, mayOpenVolumes } = loaderData;
  const { q, held, tasks } = board.filter;
  return (
    <div>
      <div className="mb-4">
        <VolumeFilters filter={board.filter} projects={null} />
      </div>
      <VolumeTable board={board} empty={q !== "" || held !== "" || tasks ? t("empty_filtered") : t("empty_project")} />
      {unlinked > 0 && (
        <p className="mt-4 font-sans text-13 text-stone-600">
          {t("unlinked", { count: unlinked })}
          {mayOpenVolumes && (
            <>
              {" "}
              <Link to={`/projects/${projectId}/volumes`} className="font-semibold text-indigo hover:underline">
                {t("open_volumes")}
              </Link>
            </>
          )}
        </p>
      )}
    </div>
  );
}

// @version v0.12.0
