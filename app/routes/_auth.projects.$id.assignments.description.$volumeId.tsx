/**
 * Per-Volume Description Assignment
 *
 * This page is the lead-only entry-level assignment surface for one
 * volume's description workflow. It drills into the volume from the
 * project assignments tab and lists every entry the volume holds with
 * its current description status, the assigned cataloguer and
 * reviewer, and a per-row dropdown for reassignment. A stacked
 * progress bar at the top renders the status mix across the volume
 * (unassigned, assigned, in-progress, described, reviewed, approved,
 * sent back) so a lead can see at a glance whether the volume is
 * blocked. Bulk selection feeds the shared `DescriptionAssignmentTable`
 * actions.
 *
 * A re-segmentation warning surfaces when the volume has an open
 * resegmentation request — assigning new describers while the
 * outline is being reshaped would only churn the workflow, so the
 * banner prompts the lead to resolve the request first.
 *
 * @version v0.10.0
 */

import { Link } from "react-router";
import { requireWorkSystem } from "../lib/tenant";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { userContext, tenantContext } from "../context";
import {
  DescriptionAssignmentTable,
  type DescriptionEntryRow,
} from "../components/assignments/description-assignment-table";
import type { MemberOption } from "../components/assignments/assignment-table";
import type { Route } from "./+types/_auth.projects.$id.assignments.description.$volumeId";
import { pageMeta, heading, projectName } from "../lib/page-title";

/** Description status colours for progress bar segments */
const DESC_STATUS_ORDER = [
  "unassigned",
  "assigned",
  "in_progress",
  "described",
  "reviewed",
  "approved",
  "sent_back",
];

const DESC_SEGMENT_COLORS: Record<string, string> = {
  unassigned: "bg-stone-400",
  assigned: "bg-indigo",
  in_progress: "bg-saffron-deep",
  described: "bg-sage-deep",
  reviewed: "bg-verdigris",
  approved: "bg-verdigris",
  sent_back: "bg-indigo",
};

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.volume?.name,
    heading("project:tab.assignments"),
    projectName(args),
  );
}

export async function loader({ params, context }: Route.LoaderArgs) {
  // Its own work-system gate: no gate rests on the layout above.
  requireWorkSystem(context.get(tenantContext));
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and } = await import("drizzle-orm");
  const { requireProjectRole } = await import("../lib/permissions.server");
  const {
    loadVolumeEntriesForDescription,
    assignDescriber,
    assignDescriptionReviewer,
  } = await import("../lib/description.server");
  const { getOpenFlags } = await import("../lib/resegmentation.server");
  const { volumes, projectMembers, users } = await import("../db/schema");
  const { volumeInProjectSql } = await import("../lib/project-volumes.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  await requireProjectRole(db, tenant.id, user.id, params.id, ["lead"], user.isAdmin);

  // Load volume info
  const [volume] = await db
    .select({
      id: volumes.id,
      name: volumes.name,
    })
    .from(volumes)
    .where(
      and(eq(volumes.id, params.volumeId), eq(volumes.tenantId, tenant.id), volumeInProjectSql(params.id))
    )
    .limit(1)
    .all();

  if (!volume) {
    throw new Response("Volume not found", { status: 404 });
  }

  // Load entries with description fields
  const entryRows = await loadVolumeEntriesForDescription(db, params.volumeId);

  // Load project members
  const members = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: projectMembers.role,
    })
    .from(projectMembers)
    .innerJoin(users, eq(projectMembers.userId, users.id))
    .where(eq(projectMembers.projectId, params.id))
    .all();

  const cataloguers: MemberOption[] = members
    .filter((m) => m.role === "cataloguer")
    .map((m) => ({ id: m.id, name: m.name, email: m.email }));

  const reviewers: MemberOption[] = members
    .filter((m) => m.role === "reviewer")
    .map((m) => ({ id: m.id, name: m.name, email: m.email }));

  // Check for open resegmentation flags
  const openFlags = await getOpenFlags(db, params.volumeId);

  // Compute description progress
  const progress: Record<string, number> = {};
  for (const entry of entryRows) {
    const status = entry.descriptionStatus ?? "unassigned";
    progress[status] = (progress[status] ?? 0) + 1;
  }

  return {
    volume,
    entries: entryRows as DescriptionEntryRow[],
    cataloguers,
    reviewers,
    openFlags,
    progress,
    projectId: params.id,
  };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { requireProjectRole, requireEntryAccess } = await import(
    "../lib/permissions.server"
  );
  const {
    assignDescriber,
    assignDescriptionReviewer,
  } = await import("../lib/description.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  // Each handler checks the work system itself: the layout's loader
  // runs neither for a POST nor for this route asked for alone.
  requireWorkSystem(tenant);
  const db = drizzle(context.cloudflare.env.DB);

  await requireProjectRole(db, tenant.id, user.id, params.id, ["lead"], user.isAdmin);

  /**
   * Resolve a submitted entry id back to its own volume and refuse
   * anything that does not sit in the volume AND project this request
   * was authorised against. requireEntryAccess does the tenant assert
   * and the membership read; the two comparisons below close the
   * remaining gap, since an entry id in a form body is attacker-chosen
   * and the route params prove nothing about it.
   */
  async function assertEntryInScope(entryId: string) {
    const { volume } = await requireEntryAccess(
      db,
      tenant,
      entryId,
      user.id,
      user.isAdmin
    );
    // The project the guard found the role in may be another holder of
    // the volume: ask whether params.id holds it.
    const { holdingProjects } = await import("../lib/project-volumes.server");
    const holders = await holdingProjects(db, tenant.id, volume.id);
    if (volume.id !== params.volumeId || !holders.some((h) => h.projectId === params.id)) {
      throw new Response("Entry not found", { status: 404 });
    }
  }

  const formData = await request.formData();
  const actionType = formData.get("_action") as string;

  if (actionType === "assign-entry") {
    const entryId = formData.get("entryId") as string;
    const describerId = formData.get("describerId") as string | null;
    const reviewerId = formData.get("reviewerId") as string | null;

    if (!entryId) {
      return Response.json({ error: "entryId required" }, { status: 400 });
    }

    await assertEntryInScope(entryId);

    if (describerId) {
      await assignDescriber(db, entryId, describerId, params.id);
    }
    if (reviewerId) {
      await assignDescriptionReviewer(db, entryId, reviewerId);
    }

    return Response.json({ ok: true });
  }

  if (actionType === "bulk-assign-entries") {
    const entryIdsJson = formData.get("entryIds") as string;
    const describerId = formData.get("describerId") as string | null;
    const reviewerId = formData.get("reviewerId") as string | null;

    let entryIds: string[];
    try {
      entryIds = JSON.parse(entryIdsJson);
    } catch {
      return Response.json({ error: "Invalid entryIds" }, { status: 400 });
    }

    if (!Array.isArray(entryIds) || entryIds.length === 0) {
      return Response.json({ error: "No entries specified" }, { status: 400 });
    }

    for (const eid of entryIds) {
      await assertEntryInScope(eid);
      if (describerId) {
        await assignDescriber(db, eid, describerId, params.id);
      }
      if (reviewerId) {
        await assignDescriptionReviewer(db, eid, reviewerId);
      }
    }

    return Response.json({ ok: true });
  }

  return Response.json({ error: "Unknown action" }, { status: 400 });
}

export default function DescriptionVolumeAssignmentRoute({
  loaderData,
}: Route.ComponentProps) {
  const {
    volume,
    entries: entryRows,
    cataloguers,
    reviewers,
    openFlags,
    progress,
    projectId,
  } = loaderData;
  const { t } = useTranslation("description");

  const total = Object.values(progress).reduce(
    (sum: number, n: number) => sum + n,
    0
  );

  return (
    <div className="space-y-6">
      {/* Breadcrumb */}
      <nav className="text-sm text-stone-500">
        <Link to={`/projects/${projectId}`} className="hover:text-stone-700">
          Proyecto
        </Link>
        <span className="mx-2">/</span>
        <Link
          to={`/projects/${projectId}/assignments`}
          className="hover:text-stone-700"
        >
          Asignaciones
        </Link>
        <span className="mx-2">/</span>
        <span className="text-stone-700">{volume.name}</span>
      </nav>

      {/* Volume header */}
      <div>
        <h1 className="font-serif text-4xl font-semibold text-stone-700">
          {volume.name}
        </h1>
      </div>

      {/* Resegmentation warning */}
      {openFlags.length > 0 && (
        <div className="flex items-center gap-3 rounded-lg border border-saffron bg-saffron-tint p-4">
          <AlertTriangle className="h-5 w-5 shrink-0 text-saffron" />
          <p className="text-sm text-saffron-deep">
            {t("assignment.alerta_resegmentacion")}
          </p>
        </div>
      )}

      {/* Progress bar */}
      {total > 0 && (
        <div className="space-y-2">
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-stone-100">
            {DESC_STATUS_ORDER.map((status) => {
              const count = (progress as Record<string, number>)[status] ?? 0;
              if (count === 0) return null;
              const pct = (count / total) * 100;
              return (
                <div
                  key={status}
                  className={`${DESC_SEGMENT_COLORS[status] ?? "bg-stone-300"} transition-all`}
                  style={{ width: `${pct}%` }}
                  title={`${t(`status.${status}`)}: ${count}`}
                />
              );
            })}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-stone-600">
            {DESC_STATUS_ORDER.map((status) => {
              const count = (progress as Record<string, number>)[status] ?? 0;
              if (count === 0) return null;
              return (
                <span key={status} className="flex items-center gap-1">
                  <span
                    className={`inline-block h-2 w-2 rounded-full ${DESC_SEGMENT_COLORS[status] ?? "bg-stone-300"}`}
                  />
                  {t(`status.${status}`)} ({count})
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* Entry assignment table */}
      <DescriptionAssignmentTable
        entries={entryRows}
        cataloguers={cataloguers}
        reviewers={reviewers}
        projectId={projectId}
        volumeId={volume.id}
      />
    </div>
  );
}

// @version v0.10.0
