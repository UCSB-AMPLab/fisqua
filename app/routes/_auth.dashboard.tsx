/**
 * Role-Dependent Dashboard
 *
 * This route is the app's default landing surface: the apex redirect,
 * both post-login flows, and the top-bar brand link all point here. The
 * loader determines the caller's primary project role — lead taking
 * precedence over reviewer, reviewer over cataloguer — and renders the
 * appropriate dashboard view (`LeadDashboard`, `ReviewerDashboard`, or
 * `CataloguerDashboard`) with the role-specific payload the loader
 * assembled from volumes, entries, and assignments.
 *
 * Records and authorities admins additionally get a "Pending
 * decisions" card — open authority proposals (from
 * `pending-decisions.server.ts`) for those who pass the authorities
 * area, and open vocabulary proposals (the same federation-scoped
 * `proposed`/`mergedInto` predicate the vocabularies review queue
 * uses) for those who pass the records area; each person sees only the
 * counts of the areas they administer, so workspace and super admins
 * see both. Both are cheap COUNT queries, not row fetches, and they are
 * workspace administration, not crowdsourcing-module content, so they
 * don't wait on `caps.workSystem`. The card renders nothing at all
 * when both counts are zero, and links to the vocabulary tab when only
 * vocabulary proposals wait.
 *
 * The same people get the workspace search box, directly under the
 * heading row: a plain GET form posting to /search, mirroring that
 * page's own box. It holds no state and shows no results — it is a
 * door, and the search page behind it gates its tabs by area.
 *
 * Stewards of a federation with the preservation capability get a card
 * counting the copies that need a fixity check (failing, overdue, never
 * checked, out of date), failing shown apart in the madder tint, linking
 * to the federation's preservation page filtered to those copies. It is
 * one GROUP BY over the federation's copies and renders nothing at
 * zero.
 *
 * The empty state on a tenant without the work system links to
 * Descriptions for the records area and to Imports for the imports
 * area. The area rule (`canWorkInArea`, `user-access.server.ts`)
 * is restated in the component as local booleans read from `user`,
 * since this module also renders in the browser. New project and the
 * project-lead view stay with the workspace admin (`isAdmin`).
 *
 * The Admin button in the heading row and the empty state's manage
 * users link both go to /admin/users and show under that page's gate,
 * `canManageTenantUsers` (super admin, user manager or tenant admin).
 * The loader computes it as `canManageUsers`, since the rule lives in
 * server code. The Admin button does not depend on the work system; New
 * project does.
 *
 * @version v0.11.0
 */

import { useState } from "react";
import { Form, Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Archive,
  ChevronRight,
  ClipboardList,
  TriangleAlert,
  Search as SearchIcon,
} from "lucide-react";
import { tenantContext, userContext, type Tenant } from "../context";
import {
  CataloguerDashboard,
  type CataloguerGroups,
} from "../components/dashboard/cataloguer-dashboard";
import {
  ReviewerDashboard,
  type ReviewerGroups,
} from "../components/dashboard/reviewer-dashboard";
import {
  LeadDashboard,
  type ProjectOverview,
  type AttentionItem,
  type TeamMember,
} from "../components/dashboard/lead-dashboard";
import {
  CataloguerDescriptionTab,
  type DescriptionEntryCardData,
} from "../components/dashboard/cataloguer-description-tab";
import {
  ReviewerDescriptionTab,
  type ReviewerDescriptionData,
} from "../components/dashboard/reviewer-description-tab";
import type { VolumeCardData } from "../components/dashboard/volume-status-card";
import type { Route } from "./+types/_auth.dashboard";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql, inArray, isNull, and, desc } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  volumes,
  projectMembers,
  users,
  projects,
  entries,
  comments,
  resegmentationFlags,
  vocabularyTerms,
} from "../db/schema";
import { highestProjectRole } from "../lib/workflow";
import { getLocale } from "../middleware/i18next";
import { heading, pageMeta, titleLang } from "../lib/page-title";
import type { PendingDecisionCounts } from "../lib/pending-decisions.server";
import type { NeedingCheck } from "../lib/preservation/pages";

export function meta(args: Route.MetaArgs) {
  const lang = titleLang(args);
  return [
    ...pageMeta(args, heading("sidebar:home")),
    {
      name: "description",
      content:
        lang === "es" ? "Tu trabajo de un vistazo" : "Your work at a glance",
    },
  ];
}

type DashboardRole = "lead" | "reviewer" | "cataloguer" | "none";

/**
 * Determine user's primary role across all projects.
 * Precedence comes from the shared helper; "none" is dashboard-local
 * (it selects the empty-state view rather than a permission level).
 */
export function determinePrimaryRole(
  memberships: { role: string }[]
): DashboardRole {
  return highestProjectRole(memberships) ?? "none";
}

export async function loader({ context }: Route.LoaderArgs) {
  const { loadPendingDecisionCounts } = await import(
    "../lib/pending-decisions.server"
  );
  const { canManageTenantUsers } = await import("../lib/permissions.server");
  const { canWorkInArea } = await import("../lib/user-access.server");
  const user = context.get(userContext);
  // The Admin button and the empty state's manage-users link both lead
  // to /admin/users, so they show under that page's own gate. Computed
  // here because the rule lives in server code.
  const canManageUsers = canManageTenantUsers(user);
  const tenant = context.get(tenantContext);
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // Locale channel for `meta()`: `getLocale` throws if the i18next
  // middleware did not run on this request (direct loader invocation
  // from tests) — fall back to "en".
  let lang: "en" | "es" = "en";
  try {
    lang = getLocale(context) === "es" ? "es" : "en";
  } catch {
    lang = "en";
  }

  // Pending-decision counts (authority + vocabulary proposals) are
  // workspace administration, not crowdsourcing-module content — they
  // are computed on every tenant, the work system on or off, for those
  // who pass the authorities or records area, and each count only for
  // its own area. The count helpers live in the server lib: this file
  // also exports components, so a module-scope value import of server
  // code would leak into the client bundle. Each count needs its area
  // and the capability its tab sits behind: authority proposals the
  // authorities capability, vocabulary proposals the vocabulary hub.
  const authorityCounts =
    canWorkInArea(user, "authorities") && tenant.authoritiesEnabled;
  const vocabularyCounts =
    canWorkInArea(user, "records") && tenant.vocabularyHubEnabled;
  const pendingDecisions =
    authorityCounts || vocabularyCounts
      ? await loadPendingDecisionCounts(db, tenant).then((counts) => ({
          authorityProposals: authorityCounts ? counts.authorityProposals : 0,
          vocabularyProposals: vocabularyCounts ? counts.vocabularyProposals : 0,
        }))
      : null;

  // Copies that need a fixity check, for the stewards of a federation
  // with the preservation capability: failing, overdue, never checked
  // and out of date, one GROUP BY over the federation's copies. Like
  // the pending decisions, this is not crowdsourcing-module content.
  const { canOpenPreservation } = await import("../lib/preservation/access.server");
  const preservationFederation = await canOpenPreservation(db, user, tenant);
  let preservationChecks: NeedingCheck | null = null;
  if (preservationFederation?.policy) {
    const { copiesNeedingCheckOf, readCopyCounts } = await import("../lib/preservation/registry-read.server");
    preservationChecks = copiesNeedingCheckOf(
      await readCopyCounts(db, preservationFederation.id, preservationFederation.policy, Date.now()),
    );
  }

  // The dashboard's project/volume/queue content is crowdsourcing-module
  // data. On a tenant with the work system off there is nothing of it to show —
  // and, critically, none of it may leak in from the user's OTHER
  // tenants (a grant-holding steward's user row carries home-tenant
  // memberships; the first grant session, 2026-08-11, rendered the
  // home tenant's projects on a member-tenant host). Capability gate
  // first, tenant-scoped queries after.
  const caps = {
    workSystem: tenant.workSystemEnabled,
    imports: tenant.importsEnabled,
  };

  if (!tenant.workSystemEnabled) {
    return { user, caps, primaryRole: "none" as const, data: null, pendingDecisions, preservationChecks, canManageUsers, lang };
  }

  // Memberships for role determination — scoped to THIS tenant's
  // projects. A lead at home is not a lead here.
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
        eq(projects.tenantId, tenant.id),
      ),
    )
    .all();

  const primaryRole = user.isAdmin ? "lead" : determinePrimaryRole(memberships);

  if (primaryRole === "none") {
    return { user, caps, primaryRole, data: null, pendingDecisions, preservationChecks, canManageUsers, lang };
  }

  if (primaryRole === "cataloguer") {
    const [segData, descData] = await Promise.all([
      loadCataloguerData(db, user.id),
      loadCataloguerDescriptionData(db, user.id),
    ]);
    return {
      user,
      caps,
      primaryRole,
      data: { ...segData, descriptionEntries: descData },
      pendingDecisions,
      preservationChecks,
      canManageUsers,
      lang,
    };
  }

  if (primaryRole === "reviewer") {
    const [segData, descData] = await Promise.all([
      loadReviewerData(db, user.id),
      loadReviewerDescriptionData(db, user.id),
    ]);
    return {
      user,
      caps,
      primaryRole,
      data: { ...segData, descriptionData: descData },
      pendingDecisions,
      preservationChecks,
      canManageUsers,
      lang,
    };
  }

  // lead or admin
  return {
    user,
    caps,
    primaryRole,
    data: await loadLeadData(db, user.id, user.isAdmin, tenant.id),
    pendingDecisions,
    preservationChecks,
    canManageUsers,
    lang,
  };
}

/**
 * Load cataloguer dashboard data: all assigned volumes grouped by urgency.
 */
export async function loadCataloguerData(
  db: DrizzleD1Database<any>,
  userId: string
): Promise<{ groups: CataloguerGroups }> {
  // All volumes assigned to this cataloguer with entry counts
  const assignedVolumes = await db
    .select({
      id: volumes.id,
      name: volumes.name,
      pageCount: volumes.pageCount,
      status: volumes.status,
      projectId: volumes.projectId,
      updatedAt: volumes.updatedAt,
      reviewComment: volumes.reviewComment,
    })
    .from(volumes)
    .where(eq(volumes.assignedTo, userId))
    .all();

  if (assignedVolumes.length === 0) {
    return {
      groups: {
        needsAttention: [],
        inProgress: [],
        readyToStart: [],
        completed: [],
      },
    };
  }

  // Get entry counts for these volumes in a single query
  const volumeIds = assignedVolumes.map((v: any) => v.id);
  const entryCounts = await db
    .select({
      volumeId: entries.volumeId,
      count: sql<number>`count(*)`.as("count"),
    })
    .from(entries)
    .where(inArray(entries.volumeId, volumeIds))
    .groupBy(entries.volumeId)
    .all();

  const entryCountMap = new Map<string, number>(
    entryCounts.map((e: any) => [e.volumeId, e.count])
  );

  // Get project names
  const projectIds = [...new Set(assignedVolumes.map((v: any) => v.projectId))];
  const projectRows = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(inArray(projects.id, projectIds))
    .all();

  const projectNameMap = new Map<string, string>(projectRows.map((p: any) => [p.id, p.name]));

  // Build card data and group
  const groups: CataloguerGroups = {
    needsAttention: [],
    inProgress: [],
    readyToStart: [],
    completed: [],
  };

  for (const vol of assignedVolumes) {
    const card: VolumeCardData = {
      id: vol.id,
      name: vol.name,
      pageCount: vol.pageCount,
      entryCount: entryCountMap.get(vol.id) ?? 0,
      status: vol.status,
      projectId: vol.projectId,
      projectName: projectNameMap.get(vol.projectId) ?? "",
      updatedAt: vol.updatedAt,
      reviewComment: vol.reviewComment,
    };

    switch (vol.status) {
      case "sent_back":
        groups.needsAttention.push(card);
        break;
      case "in_progress":
        groups.inProgress.push(card);
        break;
      case "unstarted":
        groups.readyToStart.push(card);
        break;
      default:
        groups.completed.push(card);
        break;
    }
  }

  // Sort each group by most recent activity (updatedAt desc)
  const sortByRecent = (a: VolumeCardData, b: VolumeCardData) =>
    b.updatedAt - a.updatedAt;

  groups.needsAttention.sort(sortByRecent);
  groups.inProgress.sort(sortByRecent);
  groups.readyToStart.sort(sortByRecent);
  groups.completed.sort(sortByRecent);

  return { groups };
}

/**
 * Load reviewer dashboard data: all volumes assigned for review grouped by status.
 */
export async function loadReviewerData(
  db: DrizzleD1Database<any>,
  userId: string
): Promise<{ groups: ReviewerGroups }> {
  const reviewVolumes = await db
    .select({
      id: volumes.id,
      name: volumes.name,
      pageCount: volumes.pageCount,
      status: volumes.status,
      projectId: volumes.projectId,
      updatedAt: volumes.updatedAt,
      assignedTo: volumes.assignedTo,
    })
    .from(volumes)
    .where(eq(volumes.assignedReviewer, userId))
    .all();

  if (reviewVolumes.length === 0) {
    return {
      groups: { awaitingReview: [], reviewed: [], approved: [] },
    };
  }

  // Get entry counts
  const volumeIds = reviewVolumes.map((v: any) => v.id);
  const entryCounts = await db
    .select({
      volumeId: entries.volumeId,
      count: sql<number>`count(*)`.as("count"),
    })
    .from(entries)
    .where(inArray(entries.volumeId, volumeIds))
    .groupBy(entries.volumeId)
    .all();

  const entryCountMap = new Map<string, number>(
    entryCounts.map((e: any) => [e.volumeId, e.count])
  );

  // Get cataloguer names
  const cataloguerIds = [
    ...new Set(reviewVolumes.map((v: any) => v.assignedTo).filter(Boolean)),
  ] as string[];

  let cataloguerNameMap = new Map<string, string>();
  if (cataloguerIds.length > 0) {
    const cataloguers = await db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, cataloguerIds))
      .all();
    cataloguerNameMap = new Map(
      cataloguers.map((u: any) => [u.id, u.name ?? "Unnamed"])
    );
  }

  // Get project names
  const projectIds = [...new Set(reviewVolumes.map((v: any) => v.projectId))];
  const projectRows = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(inArray(projects.id, projectIds))
    .all();

  const projectNameMap = new Map<string, string>(projectRows.map((p: any) => [p.id, p.name]));

  const groups: ReviewerGroups = {
    awaitingReview: [],
    reviewed: [],
    approved: [],
  };

  for (const vol of reviewVolumes) {
    const card: VolumeCardData = {
      id: vol.id,
      name: vol.name,
      pageCount: vol.pageCount,
      entryCount: entryCountMap.get(vol.id) ?? 0,
      status: vol.status,
      projectId: vol.projectId,
      projectName: projectNameMap.get(vol.projectId) ?? "",
      updatedAt: vol.updatedAt,
      cataloguerName: vol.assignedTo
        ? cataloguerNameMap.get(vol.assignedTo) ?? null
        : null,
    };

    switch (vol.status) {
      case "segmented":
        groups.awaitingReview.push(card);
        break;
      case "reviewed":
        groups.reviewed.push(card);
        break;
      case "approved":
        groups.approved.push(card);
        break;
      // Other statuses (in_progress, unstarted, sent_back) not shown for reviewers
    }
  }

  const sortByRecent = (a: VolumeCardData, b: VolumeCardData) =>
    b.updatedAt - a.updatedAt;

  groups.awaitingReview.sort(sortByRecent);
  groups.reviewed.sort(sortByRecent);
  groups.approved.sort(sortByRecent);

  return { groups };
}

/**
 * Load lead dashboard data: cross-project overview with attention items.
 */
export async function loadLeadData(
  db: DrizzleD1Database<any>,
  userId: string,
  isAdmin: boolean,
  tenantId: string
): Promise<{ projects: ProjectOverview[]; attentionItems: AttentionItem[] }> {
  // Get projects where user is lead (or all of THIS tenant's projects
  // if admin — never platform-wide; the tenant filter is what keeps a
  // grant-holder's dashboard honest on a member-tenant host).
  let leadProjectIds: string[];

  if (isAdmin) {
    const allProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(isNull(projects.archivedAt), eq(projects.tenantId, tenantId)))
      .all();
    leadProjectIds = allProjects.map((p: any) => p.id);
  } else {
    const allMemberships = await db
      .select({
        projectId: projectMembers.projectId,
        role: projectMembers.role,
      })
      .from(projectMembers)
      .where(eq(projectMembers.userId, userId))
      .all();
    leadProjectIds = allMemberships
      .filter((m: any) => m.role === "lead")
      .map((m: any) => m.projectId);
  }

  if (leadProjectIds.length === 0) {
    return { projects: [], attentionItems: [] };
  }

  // Fetch project details
  const projectRows = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(inArray(projects.id, leadProjectIds))
    .all();

  // Fetch all volumes for these projects
  const allVolumes = await db
    .select({
      id: volumes.id,
      projectId: volumes.projectId,
      name: volumes.name,
      referenceCode: volumes.referenceCode,
      status: volumes.status,
      assignedTo: volumes.assignedTo,
      assignedReviewer: volumes.assignedReviewer,
      updatedAt: volumes.updatedAt,
    })
    .from(volumes)
    .where(inArray(volumes.projectId, leadProjectIds))
    .all();

  // Fetch all entries for description status aggregation
  const allVolumeIds = allVolumes.map((v: any) => v.id);
  let entryDescStatusRows: { volumeId: string; descriptionStatus: string | null; count: number }[] = [];
  if (allVolumeIds.length > 0) {
    entryDescStatusRows = await db
      .select({
        volumeId: entries.volumeId,
        descriptionStatus: entries.descriptionStatus,
        count: sql<number>`count(*)`,
      })
      .from(entries)
      .where(inArray(entries.volumeId, allVolumeIds))
      .groupBy(entries.volumeId, entries.descriptionStatus)
      .all();
  }

  // Build per-volume description status map
  const volumeDescMap = new Map<string, Record<string, number>>();
  for (const row of entryDescStatusRows) {
    const vid = row.volumeId;
    if (!volumeDescMap.has(vid)) volumeDescMap.set(vid, {});
    const status = row.descriptionStatus ?? "unassigned";
    volumeDescMap.get(vid)![status] = row.count;
  }

  // Fetch open reseg flags for these volumes
  let openResegFlags: { id: string; volumeId: string }[] = [];
  if (allVolumeIds.length > 0) {
    openResegFlags = await db
      .select({
        id: resegmentationFlags.id,
        volumeId: resegmentationFlags.volumeId,
      })
      .from(resegmentationFlags)
      .where(
        and(
          inArray(resegmentationFlags.volumeId, allVolumeIds),
          eq(resegmentationFlags.status, "open")
        )
      )
      .all();
  }

  // Fetch entries waiting >3 days for description review
  let descReviewEntries: { id: string; title: string | null; volumeId: string; updatedAt: number }[] = [];
  if (allVolumeIds.length > 0) {
    descReviewEntries = await db
      .select({
        id: entries.id,
        title: entries.title,
        volumeId: entries.volumeId,
        updatedAt: entries.updatedAt,
      })
      .from(entries)
      .where(
        and(
          inArray(entries.volumeId, allVolumeIds),
          eq(entries.descriptionStatus, "described")
        )
      )
      .all();
  }

  // Fetch all members for these projects
  const allMembers = await db
    .select({
      projectId: projectMembers.projectId,
      userId: projectMembers.userId,
      role: projectMembers.role,
    })
    .from(projectMembers)
    .where(inArray(projectMembers.projectId, leadProjectIds))
    .all();

  // Fetch user details for members
  const memberUserIds = [...new Set(allMembers.map((m: any) => m.userId))];
  let userMap = new Map<string, { name: string | null; lastActiveAt: number | null }>();
  if (memberUserIds.length > 0) {
    const memberUsers = await db
      .select({
        id: users.id,
        name: users.name,
        lastActiveAt: users.lastActiveAt,
      })
      .from(users)
      .where(inArray(users.id, memberUserIds))
      .all();
    userMap = new Map(
      memberUsers.map((u: any) => [u.id, { name: u.name, lastActiveAt: u.lastActiveAt }])
    );
  }

  const now = Date.now();
  const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
  const attentionItems: AttentionItem[] = [];

  // Volume lookup for reseg/desc review attention items
  const volumeLookup = new Map<string, any>(allVolumes.map((v: any) => [v.id, v]));

  // Attention: open reseg flags
  for (const flag of openResegFlags) {
    const vol = volumeLookup.get(flag.volumeId);
    if (vol) {
      attentionItems.push({
        type: "resegmentation",
        volumeName: vol.name,
        link: `/projects/${vol.projectId}/volumes/${vol.id}`,
      });
    }
  }

  // Attention: entries waiting >3 days for description review
  for (const entry of descReviewEntries) {
    if (now - entry.updatedAt > THREE_DAYS) {
      const vol = volumeLookup.get(entry.volumeId);
      const days = Math.floor((now - entry.updatedAt) / (1000 * 60 * 60 * 24));
      attentionItems.push({
        type: "description-review",
        entryTitle: entry.title ?? undefined,
        volumeName: vol?.name,
        days,
        link: vol ? `/projects/${vol.projectId}/describe/${entry.id}` : "#",
      });
    }
  }

  // Build project overviews
  const projectOverviews: ProjectOverview[] = projectRows.map((project: any) => {
    const projectVolumes = allVolumes.filter(
      (v: any) => v.projectId === project.id
    );
    const projectMemberRows = allMembers.filter(
      (m: any) => m.projectId === project.id
    );

    // Status counts (segmentation)
    const statusCounts: Record<string, number> = {};
    for (const vol of projectVolumes) {
      statusCounts[vol.status] = (statusCounts[vol.status] ?? 0) + 1;
    }

    // Description status counts (aggregated across all entries in project volumes)
    const descriptionStatusCounts: Record<string, number> = {};
    for (const vol of projectVolumes) {
      const volDesc = volumeDescMap.get(vol.id);
      if (volDesc) {
        for (const [status, count] of Object.entries(volDesc)) {
          descriptionStatusCounts[status] = (descriptionStatusCounts[status] ?? 0) + count;
        }
      }
    }

    // Attention: volumes waiting >3 days for review
    for (const vol of projectVolumes) {
      if (vol.status === "segmented" && now - vol.updatedAt > THREE_DAYS) {
        const days = Math.floor((now - vol.updatedAt) / (1000 * 60 * 60 * 24));
        attentionItems.push({
          type: "waiting",
          volumeName: vol.name,
          days,
          link: `/projects/${project.id}/assignments`,
        });
      }
    }

    // Attention: unassigned volumes
    const unassigned = projectVolumes.filter((v: any) => !v.assignedTo);
    if (unassigned.length > 0) {
      attentionItems.push({
        type: "unassigned",
        count: unassigned.length,
        projectName: project.name,
        link: `/projects/${project.id}/assignments`,
      });
    }

    // Count volumes per member
    const memberVolumeCounts = new Map<string, number>();
    for (const vol of projectVolumes) {
      if (vol.assignedTo) {
        memberVolumeCounts.set(
          vol.assignedTo,
          (memberVolumeCounts.get(vol.assignedTo) ?? 0) + 1
        );
      }
      if (vol.assignedReviewer) {
        memberVolumeCounts.set(
          vol.assignedReviewer,
          (memberVolumeCounts.get(vol.assignedReviewer) ?? 0) + 1
        );
      }
    }

    // Total entries for project
    const totalEntries = Object.values(descriptionStatusCounts).reduce((sum, n) => sum + n, 0);

    // Build team member list
    const teamMembers: TeamMember[] = projectMemberRows.map((m: any) => {
      const userInfo = userMap.get(m.userId);

      // Attention: inactive members (>7 days)
      if (
        userInfo?.lastActiveAt &&
        now - userInfo.lastActiveAt > SEVEN_DAYS
      ) {
        attentionItems.push({
          type: "inactive",
          memberName: userInfo.name ?? null,
          days: Math.floor((now - userInfo.lastActiveAt) / (1000 * 60 * 60 * 24)),
          link: `/users/${m.userId}/activity`,
        });
      }

      return {
        id: m.userId,
        name: userInfo?.name ?? null,
        role: m.role,
        lastActiveAt: userInfo?.lastActiveAt ?? null,
        volumeCount: memberVolumeCounts.get(m.userId) ?? 0,
      };
    });

    return {
      id: project.id,
      name: project.name,
      statusCounts,
      descriptionStatusCounts,
      totalVolumes: projectVolumes.length,
      totalEntries,
      teamMembers,
    };
  });

  return {
    projects: projectOverviews,
    attentionItems,
  };
}

/**
 * Load description entries assigned to this cataloguer for the description tab.
 */
export async function loadCataloguerDescriptionData(
  db: DrizzleD1Database<any>,
  userId: string
): Promise<DescriptionEntryCardData[]> {
  const assignedEntries = await db
    .select({
      id: entries.id,
      title: entries.title,
      translatedTitle: entries.translatedTitle,
      startPage: entries.startPage,
      endPage: entries.endPage,
      descriptionStatus: entries.descriptionStatus,
      volumeId: entries.volumeId,
      resourceType: entries.resourceType,
      dateExpression: entries.dateExpression,
      extent: entries.extent,
      scopeContent: entries.scopeContent,
      language: entries.language,
      descriptionNotes: entries.descriptionNotes,
    })
    .from(entries)
    .where(eq(entries.assignedDescriber, userId))
    .all();

  if (assignedEntries.length === 0) return [];

  // Get volume info
  const volumeIds = [...new Set(assignedEntries.map((e: any) => e.volumeId))];
  const volumeRows = await db
    .select({
      id: volumes.id,
      name: volumes.name,
      referenceCode: volumes.referenceCode,
      projectId: volumes.projectId,
    })
    .from(volumes)
    .where(inArray(volumes.id, volumeIds))
    .all();

  const volumeMap = new Map<string, any>(volumeRows.map((v: any) => [v.id, v]));

  // Get latest reviewer comment for sent_back entries
  const sentBackIds = assignedEntries
    .filter((e: any) => e.descriptionStatus === "sent_back")
    .map((e: any) => e.id);

  let feedbackMap = new Map<string, string>();
  if (sentBackIds.length > 0) {
    // Get the most recent comment per entry
    const latestComments = await db
      .select({
        entryId: comments.entryId,
        text: comments.text,
        createdAt: comments.createdAt,
      })
      .from(comments)
      .where(
        and(
          inArray(comments.entryId, sentBackIds),
          isNull(comments.deletedAt)
        )
      )
      .orderBy(desc(comments.createdAt))
      .all();

    // Keep only the latest per entry. entryId is non-null at runtime
    // (the query filters by inArray on it) but nullable in the schema.
    for (const c of latestComments) {
      if (c.entryId != null && !feedbackMap.has(c.entryId)) {
        feedbackMap.set(c.entryId, c.text);
      }
    }
  }

  return assignedEntries.map((e: any) => {
    const vol = volumeMap.get(e.volumeId);
    return {
      id: e.id,
      title: e.title,
      translatedTitle: e.translatedTitle,
      referenceCode: vol?.referenceCode ?? "",
      volumeTitle: vol?.name ?? "",
      volumeId: e.volumeId,
      projectId: vol?.projectId ?? "",
      startPage: e.startPage,
      endPage: e.endPage,
      descriptionStatus: e.descriptionStatus ?? "unassigned",
      reviewerFeedback: feedbackMap.get(e.id) ?? null,
      hasIdentificacion: !!(e.title || e.translatedTitle) && !!e.resourceType && !!e.dateExpression,
      hasFisica: !!e.extent,
      hasContenido: !!e.scopeContent && !!e.language,
      hasNotas: !!e.descriptionNotes,
    };
  });
}

/**
 * Load description data for reviewer's description tab:
 * reseg flags and entries assigned for description review.
 */
export async function loadReviewerDescriptionData(
  db: DrizzleD1Database<any>,
  userId: string
): Promise<ReviewerDescriptionData> {
  // Entries assigned to this reviewer for description review
  const reviewEntries = await db
    .select({
      id: entries.id,
      title: entries.title,
      translatedTitle: entries.translatedTitle,
      startPage: entries.startPage,
      endPage: entries.endPage,
      descriptionStatus: entries.descriptionStatus,
      volumeId: entries.volumeId,
      updatedAt: entries.updatedAt,
    })
    .from(entries)
    .where(eq(entries.assignedDescriptionReviewer, userId))
    .all();

  // Get volume info
  const volumeIds = [...new Set(reviewEntries.map((e: any) => e.volumeId))];
  let volumeMap = new Map<string, { name: string; referenceCode: string; projectId: string }>();
  if (volumeIds.length > 0) {
    const volumeRows = await db
      .select({
        id: volumes.id,
        name: volumes.name,
        referenceCode: volumes.referenceCode,
        projectId: volumes.projectId,
      })
      .from(volumes)
      .where(inArray(volumes.id, volumeIds))
      .all();
    volumeMap = new Map(volumeRows.map((v: any) => [v.id, v]));
  }

  // Open resegmentation flags for volumes this reviewer handles
  const reviewerVolumes = await db
    .select({ id: volumes.id })
    .from(volumes)
    .where(eq(volumes.assignedReviewer, userId))
    .all();

  const reviewerVolumeIds = reviewerVolumes.map((v: any) => v.id);
  let resegFlags: ReviewerDescriptionData["resegFlags"] = [];
  if (reviewerVolumeIds.length > 0) {
    const flags = await db
      .select({
        id: resegmentationFlags.id,
        volumeId: resegmentationFlags.volumeId,
        problemType: resegmentationFlags.problemType,
        description: resegmentationFlags.description,
        createdAt: resegmentationFlags.createdAt,
      })
      .from(resegmentationFlags)
      .where(
        and(
          inArray(resegmentationFlags.volumeId, reviewerVolumeIds),
          eq(resegmentationFlags.status, "open")
        )
      )
      .all();

    // Get volume info for flags
    let flagVolumeMap = volumeMap;
    const missingVolumeIds = flags
      .map((f: any) => f.volumeId)
      .filter((vid: string) => !flagVolumeMap.has(vid));

    if (missingVolumeIds.length > 0) {
      const extraVolumes = await db
        .select({
          id: volumes.id,
          name: volumes.name,
          referenceCode: volumes.referenceCode,
          projectId: volumes.projectId,
        })
        .from(volumes)
        .where(inArray(volumes.id, missingVolumeIds))
        .all();
      for (const v of extraVolumes) {
        flagVolumeMap.set(v.id, v);
      }
    }

    resegFlags = flags.map((f: any) => {
      const vol = flagVolumeMap.get(f.volumeId);
      return {
        id: f.id,
        volumeId: f.volumeId,
        volumeTitle: vol?.name ?? "",
        referenceCode: vol?.referenceCode ?? "",
        projectId: vol?.projectId ?? "",
        problemType: f.problemType,
        description: f.description,
      };
    });
  }

  const entryCards = reviewEntries.map((e: any) => {
    const vol = volumeMap.get(e.volumeId);
    return {
      id: e.id,
      title: e.title,
      translatedTitle: e.translatedTitle,
      referenceCode: vol?.referenceCode ?? "",
      volumeTitle: vol?.name ?? "",
      volumeId: e.volumeId,
      projectId: vol?.projectId ?? "",
      startPage: e.startPage,
      endPage: e.endPage,
      descriptionStatus: e.descriptionStatus ?? "unassigned",
      updatedAt: e.updatedAt,
    };
  });

  return {
    resegFlags,
    awaitingReview: entryCards.filter((e: any) => e.descriptionStatus === "described"),
    reviewed: entryCards.filter((e: any) => e.descriptionStatus === "reviewed"),
    approved: entryCards.filter((e: any) => e.descriptionStatus === "approved"),
  };
}

/** Underline tabs for cataloguer dashboard */
function CataloguerTabs({
  activeTab,
  onTabChange,
  segCount,
  descCount,
}: {
  activeTab: "segmentation" | "description";
  onTabChange: (tab: "segmentation" | "description") => void;
  segCount: number;
  descCount: number;
}) {
  const { t } = useTranslation(["description", "dashboard"]);

  return (
    <div className="flex gap-6 border-b border-stone-200">
      <button
        onClick={() => onTabChange("segmentation")}
        className={`relative pb-3 text-sm font-medium transition-colors ${
          activeTab === "segmentation"
            ? "text-indigo"
            : "text-stone-500 hover:text-stone-700"
        }`}
      >
        {t("description:tabs.segmentacion")}
        {segCount > 0 && (
          <span className={`ml-1.5 inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
            activeTab === "segmentation"
              ? "bg-indigo-tint text-indigo"
              : "bg-stone-100 text-stone-500"
          }`}>
            {segCount}
          </span>
        )}
        {activeTab === "segmentation" && (
          <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-indigo" />
        )}
      </button>
      <button
        onClick={() => onTabChange("description")}
        className={`relative pb-3 text-sm font-medium transition-colors ${
          activeTab === "description"
            ? "text-indigo"
            : "text-stone-500 hover:text-stone-700"
        }`}
      >
        {t("description:tabs.descripcion")}
        {descCount > 0 && (
          <span className={`ml-1.5 inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
            activeTab === "description"
              ? "bg-indigo-tint text-indigo"
              : "bg-stone-100 text-stone-500"
          }`}>
            {descCount}
          </span>
        )}
        {activeTab === "description" && (
          <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-indigo" />
        )}
      </button>
    </div>
  );
}

/** Pill tabs for reviewer dashboard */
function ReviewerTabs({
  activeTab,
  onTabChange,
  segCount,
  descCount,
}: {
  activeTab: "segmentation" | "description";
  onTabChange: (tab: "segmentation" | "description") => void;
  segCount: number;
  descCount: number;
}) {
  const { t } = useTranslation("description");

  return (
    <div className="flex gap-2">
      <button
        onClick={() => onTabChange("segmentation")}
        className={`rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${
          activeTab === "segmentation"
            ? "bg-indigo-tint text-indigo"
            : "bg-stone-100 text-stone-500 hover:bg-stone-200"
        }`}
      >
        {t("tabs.segmentacion")}
        {segCount > 0 && (
          <span className="ml-1.5 text-xs">({segCount})</span>
        )}
      </button>
      <button
        onClick={() => onTabChange("description")}
        className={`rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${
          activeTab === "description"
            ? "bg-indigo-tint text-indigo"
            : "bg-stone-100 text-stone-500 hover:bg-stone-200"
        }`}
      >
        {t("tabs.descripcion")}
        {descCount > 0 && (
          <span className="ml-1.5 text-xs">({descCount})</span>
        )}
      </button>
    </div>
  );
}

/**
 * Admin-only pending-decisions card. Renders nothing when both counts
 * are zero — the loader always computes the counts for an admin, but
 * an empty queue means the card itself doesn't exist, not an empty
 * state.
 */
function PendingDecisionsCard({ counts }: { counts: PendingDecisionCounts }) {
  const { t } = useTranslation("dashboard");

  const total = counts.authorityProposals + counts.vocabularyProposals;
  if (total === 0) {
    return null;
  }

  const parts = [
    counts.authorityProposals > 0
      ? t("pending_decisions.authority_proposals", {
          count: counts.authorityProposals,
        })
      : null,
    counts.vocabularyProposals > 0
      ? t("pending_decisions.vocabulary_proposals", {
          count: counts.vocabularyProposals,
        })
      : null,
  ].filter(Boolean);

  return (
    <Link
      to={
        counts.authorityProposals > 0
          ? "/admin/decisions"
          : "/admin/decisions/vocabulary"
      }
      className="group mt-6 flex items-center gap-4 rounded-lg border border-stone-200 bg-white p-4 transition-shadow hover:border-indigo hover:shadow-sm"
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-saffron-tint">
        <ClipboardList className="h-5 w-5 text-saffron-deep" strokeWidth={1.5} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-stone-900">
          {t("pending_decisions.waiting", { count: total })}
        </span>
        <span className="mt-0.5 block truncate text-sm text-stone-500">
          {parts.join(" · ")}
        </span>
      </span>
      <ChevronRight className="h-5 w-5 shrink-0 text-stone-400 transition-transform group-hover:translate-x-0.5 group-hover:text-indigo" />
    </Link>
  );
}

/**
 * The stewards' count of preservation copies that need a fixity check,
 * in the pending-decisions idiom. Renders nothing when the count is
 * zero, and each part only when its own count is above zero; the failing
 * part is shown apart, in the madder tint. The link opens the federation
 * page filtered to the copies that need a check.
 */
export function PreservationChecksCard({ counts }: { counts: NeedingCheck }) {
  const { t } = useTranslation("dashboard");
  if (counts.total === 0) return null;
  const rest = [
    counts.overdue > 0 ? t("preservation.part_overdue", { count: counts.overdue }) : null,
    counts.neverChecked > 0 ? t("preservation.part_never_checked", { count: counts.neverChecked }) : null,
    counts.stale > 0 ? t("preservation.part_stale", { count: counts.stale }) : null,
  ].filter(Boolean);
  return (
    <Link
      to="/admin/preservation?fixity=needs-check"
      className="group mt-6 flex items-center gap-4 rounded-lg border border-stone-200 bg-white p-4 transition-shadow hover:border-indigo hover:shadow-sm"
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-saffron-tint">
        <Archive className="h-5 w-5 text-saffron-deep" strokeWidth={1.5} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-stone-900">
          {t("preservation.need_check", { count: counts.total })}
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-stone-500">
          {counts.failing > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-madder-tint px-2 py-px text-13 font-semibold text-madder-deep">
              <TriangleAlert className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
              {t("preservation.part_failing", { count: counts.failing })}
            </span>
          )}
          {rest.length > 0 && <span>{rest.join(" · ")}</span>}
        </span>
      </span>
      <ChevronRight className="h-5 w-5 shrink-0 text-stone-400 transition-transform group-hover:translate-x-0.5 group-hover:text-indigo" />
    </Link>
  );
}

export default function Dashboard({ loaderData }: Route.ComponentProps) {
  const { user, caps, primaryRole, data, pendingDecisions, preservationChecks, canManageUsers } =
    loaderData;
  const { t } = useTranslation("dashboard");
  // Aliased: the search box borrows the search page's own strings so
  // the two surfaces cannot drift apart.
  const { t: tSearch } = useTranslation("search");
  const [activeTab, setActiveTab] = useState<"segmentation" | "description">("segmentation");
  // Who works in each area (see the file header).
  const anyArea = user.isAdmin || user.isSuperAdmin || !!user.worksInEveryArea;
  const recordsArea = anyArea || user.isRecordsAdmin;
  const authoritiesArea = anyArea || user.isAuthoritiesAdmin;
  const importsArea = anyArea || user.isImportsAdmin;

  // Compute tab counts for cataloguer
  const cataloguerData = primaryRole === "cataloguer" && data
    ? (data as { groups: CataloguerGroups; descriptionEntries: DescriptionEntryCardData[] })
    : null;

  const cataloguerSegCount = cataloguerData
    ? cataloguerData.groups.needsAttention.length +
      cataloguerData.groups.inProgress.length +
      cataloguerData.groups.readyToStart.length
    : 0;

  const cataloguerDescCount = cataloguerData
    ? cataloguerData.descriptionEntries.filter(
        (e) => e.descriptionStatus !== "described" &&
               e.descriptionStatus !== "reviewed" &&
               e.descriptionStatus !== "approved"
      ).length
    : 0;

  // Compute tab counts for reviewer
  const reviewerData = primaryRole === "reviewer" && data
    ? (data as { groups: ReviewerGroups; descriptionData: ReviewerDescriptionData })
    : null;

  const reviewerSegCount = reviewerData
    ? reviewerData.groups.awaitingReview.length +
      reviewerData.groups.reviewed.length
    : 0;

  const reviewerDescCount = reviewerData
    ? reviewerData.descriptionData.resegFlags.length +
      reviewerData.descriptionData.awaitingReview.length
    : 0;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8">
      <div className="flex items-center justify-between">
        <h1 className="font-display text-5xl font-semibold text-stone-900">
          {primaryRole === "cataloguer"
            ? t("heading.my_work")
            : primaryRole === "reviewer"
              ? t("heading.my_reviews")
              : t("heading.dashboard")}
        </h1>
        {(canManageUsers || (user.isAdmin && caps.workSystem)) && (
          <div className="flex items-center gap-3">
            {canManageUsers && (
              <Link
                to="/admin/users"
                className="rounded-md border border-stone-300 px-3 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
              >
                {t("nav.admin")}
              </Link>
            )}
            {user.isAdmin && caps.workSystem && (
              <Link
                to="/projects/new"
                className="rounded-md bg-indigo px-3 py-2 text-sm font-medium text-parchment hover:bg-indigo-deep"
              >
                {t("new_project")}
              </Link>
            )}
          </div>
        )}
      </div>

      {/* Workspace search: a door onto /search, nothing more — no
          state here, no results here. */}
      {(recordsArea || authoritiesArea) && (
        <Form method="get" action="/search" className="mt-6 flex gap-2">
          <div className="relative flex-1">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
            <input
              type="search"
              name="q"
              placeholder={tSearch("placeholder")}
              aria-label={tSearch("placeholder")}
              className="h-11 w-full rounded-lg border border-stone-300 bg-white pl-10 pr-3 font-sans text-15 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
          </div>
          <button
            type="submit"
            className="inline-flex h-11 items-center rounded-lg bg-indigo px-5 text-15 font-semibold text-parchment hover:bg-indigo-deep"
          >
            {tSearch("title")}
          </button>
        </Form>
      )}

      {pendingDecisions && (
        <PendingDecisionsCard counts={pendingDecisions} />
      )}

      {preservationChecks && <PreservationChecksCard counts={preservationChecks} />}

      <div className="mt-6">
        {primaryRole === "none" || !data ? (
          <div className="mt-12 flex justify-center">
            <div className="mx-auto max-w-md rounded-xl bg-white p-8 shadow-sm ring-1 ring-stone-100 text-center">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-indigo-tint">
                <svg className="h-7 w-7 text-indigo" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              {!caps.workSystem ? (
                <>
                  <h3 className="mt-4 font-serif text-lg font-semibold text-indigo">{t("empty.records_title")}</h3>
                  <p className="mt-2 font-serif text-15 text-stone-500 max-w-measure mx-auto">
                    {t("empty.records_body")}
                  </p>
                  {(recordsArea || (importsArea && caps.imports)) && (
                    <div className="mt-5 flex items-center justify-center gap-3">
                      {recordsArea && (
                        <Link
                          to="/admin/descriptions"
                          className="rounded-md bg-indigo px-3 py-2 text-sm font-medium text-parchment hover:bg-indigo-deep"
                        >
                          {t("empty.go_to_descriptions")}
                        </Link>
                      )}
                      {importsArea && caps.imports && (
                        <Link
                          to="/admin/imports"
                          className="rounded-md border border-stone-300 px-3 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
                        >
                          {t("empty.go_to_imports")}
                        </Link>
                      )}
                    </div>
                  )}
                </>
              ) : (
              <>
              <h3 className="mt-4 font-serif text-lg font-semibold text-indigo">{t("empty.no_projects_title")}</h3>
              {user.isAdmin ? (
                <>
                  <p className="mt-2 font-serif text-15 text-stone-500 max-w-measure mx-auto">
                    {t("empty.no_projects_admin_body")}
                  </p>
                  <div className="mt-5 flex items-center justify-center gap-3">
                    <Link
                      to="/projects/new"
                      className="rounded-md bg-indigo px-3 py-2 text-sm font-medium text-parchment hover:bg-indigo-deep"
                    >
                      {t("new_project")}
                    </Link>
                    {canManageUsers && (
                      <Link
                        to="/admin/users"
                        className="rounded-md border border-stone-300 px-3 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
                      >
                        {t("manage_users")}
                      </Link>
                    )}
                  </div>
                </>
              ) : (
                <p className="mt-2 font-serif text-15 text-stone-500 max-w-measure mx-auto">
                  {t("empty.no_projects_member_body")}
                </p>
              )}
              </>
              )}
            </div>
          </div>
        ) : primaryRole === "cataloguer" ? (
          <div className="space-y-6">
            <CataloguerTabs
              activeTab={activeTab}
              onTabChange={setActiveTab}
              segCount={cataloguerSegCount}
              descCount={cataloguerDescCount}
            />
            {activeTab === "segmentation" ? (
              <CataloguerDashboard groups={cataloguerData!.groups} />
            ) : (
              <CataloguerDescriptionTab entries={cataloguerData!.descriptionEntries} />
            )}
          </div>
        ) : primaryRole === "reviewer" ? (
          <div className="space-y-6">
            <ReviewerTabs
              activeTab={activeTab}
              onTabChange={setActiveTab}
              segCount={reviewerSegCount}
              descCount={reviewerDescCount}
            />
            {activeTab === "segmentation" ? (
              <ReviewerDashboard groups={reviewerData!.groups} />
            ) : (
              <ReviewerDescriptionTab data={reviewerData!.descriptionData} />
            )}
          </div>
        ) : (
          <LeadDashboard
            projects={
              (data as { projects: ProjectOverview[]; attentionItems: AttentionItem[] })
                .projects
            }
            attentionItems={
              (data as { projects: ProjectOverview[]; attentionItems: AttentionItem[] })
                .attentionItems
            }
          />
        )}
      </div>
    </div>
  );
}

// @version v0.11.0
