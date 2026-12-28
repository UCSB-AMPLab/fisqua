/**
 * Cataloguing Admin — Team
 *
 * This page is where the workspace's Cataloguing admin sees who works
 * in collaborative cataloguing and sets each person's standing:
 * Volunteer, Cataloguer or Reviewer, or no standing. It lists the
 * Cataloguing admins, super admins, everyone with a standing, everyone
 * in a project, and the people of other workspaces who reach this one
 * through a federation grant, each with their name and pronouns, their
 * standing as a table pill, the projects they are in (plain names: this
 * page is not project context, so no Lead pill), and their active
 * volumes and entries. A legend above the table explains each standing
 * and counts the people who hold it.
 *
 * Each row's Set standing popover posts the standing the page showed
 * and the one chosen (`applySetStanding`): the write lands with its
 * `set_standing` audit row only while the stored standing is still the
 * one shown, Volunteer is offered disabled, and refused, while the
 * workspace's volunteers switch is off, nobody sets their own, and
 * nobody sets one during an operator session. A grant-holder with no
 * row in this workspace shows Cataloguer marked "Default from the
 * federation" until a standing is saved for them.
 *
 * Adding a person to a project, as a member or with "Add as lead", and
 * removing them go through `setProjectMembership`, so each change
 * reaches the person's access history. Cataloguing admins, workspace
 * admins and super admins (`requireCollabAdmin`) reach the page.
 *
 * Tenant attribution comes from request context, populated by
 * `authMiddleware`. `project_members` carries no tenant column, so the
 * membership list and the remove action reach the tenant through the
 * owning `projects` row and ignore memberships in other tenants'
 * projects. The action checks the work-system capability itself: the
 * layout's check runs in its loader, which does not guard a POST.
 *
 * Every row form shares one page-level fetcher and one
 * `SaveFeedbackBanner`, so a result outlives the form that posted it.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useFetcher, type FetcherWithComponents } from "react-router";
import { useTranslation } from "react-i18next";
import { tenantContext, userContext } from "../context";
import { requireWorkSystem } from "../lib/tenant";
import { STANDINGS, type Standing } from "../lib/validation/enums";
import type { Pronouns, StandingSource } from "../lib/people";
import type { StandingShown } from "../lib/standings";
import { standingFormKey, useShownChoice } from "../lib/shown-value";
import { PeoplePill } from "~/components/people/people-pill";
import { PersonName } from "~/components/people/person-name";
import {
  SaveButton,
  SaveFeedbackBanner,
  isPendingSubmission,
} from "~/components/admin/save-feedback";
import type { Route } from "./+types/_auth.admin.cataloguing.team";
import { pageMeta, heading } from "../lib/page-title";

interface TeamMember {
  id: string;
  name: string | null;
  email: string;
  pronouns: Pronouns | null;
  /** The standing in effect here; null for none. */
  standing: Standing | null;
  standingSource: StandingSource;
  /** What the Set standing popover posts as the standing it showed. */
  standingShown: StandingShown;
  projects: { membershipId: string; projectId: string; projectName: string; role: string }[];
  activeVolumes: number;
  activeEntries: number;
  isIdle: boolean;
}

interface AvailableProject {
  id: string;
  name: string;
}

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("team:title"),
  );
}

export async function loader({ context }: Route.LoaderArgs) {
  // Its own work-system gate: no gate rests on the layout above.
  requireWorkSystem(context.get(tenantContext));
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and, inArray, isNull, ne, sql } = await import("drizzle-orm");
  const { requireCollabAdmin } = await import("../lib/permissions.server");
  const { users, projectMembers, projects, volumes, entries, federationMemberships } = await import(
    "../db/schema"
  );

  const user = context.get(userContext);
  requireCollabAdmin(user);
  const tenant = context.get(tenantContext);

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // 1. The people of this workspace who work in cataloguing: Cataloguing
  // admins, super admins, anyone with a standing, anyone in a project.
  const allUsersRaw = await db
    .select()
    .from(users)
    .where(and(eq(users.tenantId, tenant.id), eq(users.isPlatformAdmin, false)))
    .all();

  const memberUserIds = await db
    .selectDistinct({ userId: projectMembers.userId })
    .from(projectMembers)
    .innerJoin(projects, eq(projectMembers.projectId, projects.id))
    .where(eq(projects.tenantId, tenant.id))
    .all();
  const memberIdSet = new Set(memberUserIds.map((m) => m.userId));

  // People of other workspaces who reach this one through a federation
  // grant. With no row here they are Cataloguers by the federation's
  // default.
  const grantRows = await db
    .select({ id: users.id, name: users.name, email: users.email, pronouns: users.pronouns })
    .from(federationMemberships)
    .innerJoin(users, eq(users.id, federationMemberships.userId))
    .where(
      and(
        eq(federationMemberships.federationId, tenant.federationId),
        ne(users.tenantId, tenant.id),
        eq(users.isPlatformAdmin, false),
      ),
    )
    .all();

  const { loadStandings, effectiveStanding } = await import("../lib/standings.server");
  const { actorFromContext } = await import("../lib/access-changes.server");
  const standings = await loadStandings(db, tenant.id, [
    ...allUsersRaw.map((u) => u.id),
    ...grantRows.map((u) => u.id),
  ]);
  const shownOf = (id: string, viaGrant: boolean): StandingShown => {
    if (!standings.has(id)) return viaGrant ? "federation_default" : "unset";
    return standings.get(id) ?? "none";
  };

  const people = [
    ...allUsersRaw
      .filter(
        (u) =>
          u.isCollabAdmin ||
          u.isSuperAdmin ||
          (standings.get(u.id) ?? null) !== null ||
          memberIdSet.has(u.id),
      )
      .map((u) => ({ id: u.id, name: u.name, email: u.email, pronouns: u.pronouns ?? null, viaGrant: false })),
    ...grantRows.map((u) => ({ ...u, pronouns: u.pronouns ?? null, viaGrant: true })),
  ];

  // 2. Query the project memberships in the request tenant's projects.
  // A steward's row can carry memberships in their home tenant's
  // projects; those are not this tenant's to show or remove.
  const allMemberships = await db
    .select({
      id: projectMembers.id,
      userId: projectMembers.userId,
      projectId: projectMembers.projectId,
      role: projectMembers.role,
      projectName: projects.name,
    })
    .from(projectMembers)
    .innerJoin(projects, eq(projectMembers.projectId, projects.id))
    .where(eq(projects.tenantId, tenant.id))
    .all();

  // 3–4. Workload per person (tenant-scoped): the segmentation tasks
  // they have started or that were sent back to them, and the
  // description tasks they hold.
  const { tasks } = await import("../db/schema");
  const { DESCRIPTION_KIND, SEGMENTATION_KIND, HELD_TASK_STATES } = await import("../lib/tasks/types");
  const workload = async (kind: string, states: readonly string[]) =>
    new Map(
      (
        await db
          .select({ assigneeId: tasks.assigneeId, count: sql<number>`COUNT(*)` })
          .from(tasks)
          .where(and(eq(tasks.tenantId, tenant.id), eq(tasks.kind, kind), inArray(tasks.state, [...states] as any)))
          .groupBy(tasks.assigneeId)
          .all()
      )
        .filter((r) => r.assigneeId !== null)
        .map((r) => [r.assigneeId!, r.count] as const),
    );
  const volumeCountMap = await workload(SEGMENTATION_KIND, ["in_progress", "sent_back"]);
  const entryCountMap = await workload(DESCRIPTION_KIND, HELD_TASK_STATES);

  // 5. Get all non-archived projects for the assign dropdown (tenant-scoped)
  const availableProjects = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.tenantId, tenant.id), isNull(projects.archivedAt)))
    .all();

  // 6. Merge into team list
  const membershipsByUser = new Map<
    string,
    { membershipId: string; projectId: string; projectName: string; role: string }[]
  >();
  for (const m of allMemberships) {
    const list = membershipsByUser.get(m.userId) || [];
    list.push({
      membershipId: m.id,
      projectId: m.projectId,
      projectName: m.projectName,
      role: m.role,
    });
    membershipsByUser.set(m.userId, list);
  }

  const teamList: TeamMember[] = people.map((u) => {
    const userProjects = membershipsByUser.get(u.id) || [];
    const activeVolumes = volumeCountMap.get(u.id) || 0;
    const activeEntries = entryCountMap.get(u.id) || 0;
    const shown = shownOf(u.id, u.viaGrant);
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      pronouns: u.pronouns,
      ...(() => {
        const { standing, source } = effectiveStanding(standings.get(u.id), u.viaGrant);
        return { standing, standingSource: source };
      })(),
      standingShown: shown,
      projects: userProjects,
      activeVolumes,
      activeEntries,
      isIdle: userProjects.length === 0 && activeVolumes === 0 && activeEntries === 0,
    };
  });

  // 7. Sort: idle users last, then by name
  teamList.sort((a, b) => {
    if (a.isIdle !== b.isIdle) return a.isIdle ? 1 : -1;
    const nameA = (a.name || a.email).toLowerCase();
    const nameB = (b.name || b.email).toLowerCase();
    return nameA.localeCompare(nameB);
  });

  return {
    team: teamList,
    availableProjects,
    volunteersOn: tenant.volunteersEnabled && tenant.workSystemEnabled,
    currentUserId: user.id,
    operatorSession: actorFromContext(context, user).impersonationSessionId !== null,
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and } = await import("drizzle-orm");
  const { requireCollabAdmin } = await import("../lib/permissions.server");
  const { getInstance } = await import("~/middleware/i18next");
  const { users, projectMembers, projects, federationMemberships } = await import("../db/schema");
  const { setProjectMembership } = await import("../lib/access-changes.server");
  const { applySetStanding } = await import("../lib/standings.server");

  const user = context.get(userContext);
  requireCollabAdmin(user);
  const tenant = context.get(tenantContext);
  // Each handler checks the work system itself: the layout's loader
  // runs neither for a POST nor for this route asked for alone.
  requireWorkSystem(tenant);

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const i18n = getInstance(context);
  const { actorFromContext } = await import("../lib/access-changes.server");
  const actor = actorFromContext(context, user);
  const impersonation = actor.impersonationSessionId;
  const newId = () => crypto.randomUUID();

  const formData = await request.formData();
  const intent = formData.get("_action") as string;

  if (intent === "setStanding") {
    const userId = formData.get("userId") as string;
    const standingRaw = formData.get("standing") as string;
    const shownRaw = formData.get("standingShown") as string;
    const to = standingRaw === "none" ? null : (STANDINGS as readonly string[]).includes(standingRaw) ? (standingRaw as Standing) : undefined;
    const shownOk =
      ["none", "unset", "federation_default"].includes(shownRaw) || (STANDINGS as readonly string[]).includes(shownRaw);
    if (to === undefined || !shownOk || !userId) return { ok: false };
    if (impersonation) return { ok: false, error: i18n.t("user_admin:error_operator_no_grants") };
    if (userId === user.id) return { ok: false, error: i18n.t("user_admin:error_own_standing") };

    // The person is of this workspace, or reaches it through a grant of
    // its federation.
    const [home] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.tenantId, tenant.id)))
      .limit(1)
      .all();
    const [viaGrant] = home
      ? [undefined]
      : await db
          .select({ id: federationMemberships.userId })
          .from(federationMemberships)
          .where(and(eq(federationMemberships.userId, userId), eq(federationMemberships.federationId, tenant.federationId)))
          .limit(1)
          .all();
    if (!home && !viaGrant) return { ok: false, error: i18n.t("team:error_user_not_found") };

    const result = await applySetStanding({
      d1: env.DB,
      tenant,
      targetUserId: userId,
      shown: shownRaw as StandingShown,
      to,
      actor,
      now: Date.now(),
      newId,
    });
    if (!result.ok) {
      if (result.error === "work_system_off") throw new Response("Not Found", { status: 404 });
      return { ok: false, error: i18n.t(`user_admin:error_${result.error}`) };
    }
    return { ok: true, message: i18n.t("team:success_standing_saved") };
  }

  if (intent === "assignToProject") {
    const userId = formData.get("userId") as string;
    const projectId = formData.get("projectId") as string;
    const role = formData.get("asLead") === "1" ? "lead" : "member";

    // Verify userId exists in the calling tenant
    const [targetUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.tenantId, tenant.id), eq(users.id, userId)))
      .limit(1)
      .all();
    if (!targetUser) {
      return { ok: false, error: i18n.t("team:error_user_not_found") };
    }

    // Verify projectId exists in the calling tenant
    const [targetProject] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.tenantId, tenant.id), eq(projects.id, projectId)))
      .limit(1)
      .all();
    if (!targetProject) {
      return { ok: false, error: i18n.t("team:error_project_not_found") };
    }

    const added = await setProjectMembership({
      d1: env.DB,
      tenantId: tenant.id,
      targetUserId: userId,
      change: { step: "added", projectId, role },
      actor,
      now: Date.now(),
      newId,
    });
    if (!added) {
      return { ok: false, error: i18n.t("team:error_already_member") };
    }

    return { ok: true, message: i18n.t("team:success_assigned") };
  }

  if (intent === "removeFromProject") {
    const membershipId = formData.get("membershipId") as string;

    // The membership must belong to one of the request tenant's
    // projects. `project_members` has no tenant column, so the scope
    // comes through `projects`; an id from another tenant reads as
    // not found.
    const [membership] = await db
      .select({ id: projectMembers.id, projectId: projectMembers.projectId, userId: projectMembers.userId, role: projectMembers.role })
      .from(projectMembers)
      .innerJoin(projects, eq(projectMembers.projectId, projects.id))
      .where(
        and(
          eq(projectMembers.id, membershipId),
          eq(projects.tenantId, tenant.id),
        ),
      )
      .limit(1)
      .all();
    if (!membership) {
      return { ok: false, error: i18n.t("team:error_membership_not_found") };
    }

    const removed = await setProjectMembership({
      d1: env.DB,
      tenantId: tenant.id,
      targetUserId: membership.userId,
      change: { step: "removed", membershipId: membership.id, projectId: membership.projectId, role: membership.role },
      actor,
      now: Date.now(),
      newId,
    });
    if (!removed) {
      return { ok: false, error: i18n.t("team:error_membership_not_found") };
    }

    return { ok: true, message: i18n.t("team:success_removed") };
  }

  return { ok: false };
}

function AssignForm({
  userId,
  availableProjects,
  onClose,
  fetcher,
}: {
  userId: string;
  availableProjects: AvailableProject[];
  onClose: () => void;
  /** The page-level fetcher, so the result outlives this form's unmount. */
  fetcher: FetcherWithComponents<unknown>;
}) {
  const { t } = useTranslation("team");
  const assigning = isPendingSubmission(
    fetcher.state,
    fetcher.formData ?? undefined,
    "assignToProject",
  );

  return (
    <fetcher.Form
      method="post"
      className="mt-2 flex items-end gap-2"
      onSubmit={() => {
        setTimeout(onClose, 100);
      }}
    >
      <input type="hidden" name="_action" value="assignToProject" />
      <input type="hidden" name="userId" value={userId} />

      <select
        name="projectId"
        required
        className="rounded-lg border border-stone-200 px-2 py-1.5 font-sans text-sm focus:border-indigo focus:ring-1 focus:ring-indigo focus:outline-none"
      >
        <option value="">{t("select_project")}</option>
        {availableProjects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>

      <label className="flex items-center gap-1.5 font-sans text-sm text-stone-600">
        <input type="checkbox" name="asLead" value="1" className="h-4 w-4 rounded border-stone-200 text-indigo" />
        {t("project:members.add_as_lead")}
      </label>

      <SaveButton
        pending={assigning}
        label={t("assign")}
        pendingLabel={t("common:save.saving")}
        className="px-3 py-1.5"
      />
      <button
        type="button"
        onClick={onClose}
        className="rounded-lg border border-stone-200 px-3 py-1.5 font-sans text-sm text-stone-500 hover:bg-stone-50"
      >
        {t("cancel")}
      </button>
    </fetcher.Form>
  );
}

function RemoveButton({
  membershipId,
  userName,
  projectName,
  fetcher,
}: {
  membershipId: string;
  userName: string;
  projectName: string;
  /** The page-level fetcher — see the AssignForm note. */
  fetcher: FetcherWithComponents<unknown>;
}) {
  const { t } = useTranslation("team");

  return (
    <fetcher.Form method="post" className="inline">
      <input type="hidden" name="_action" value="removeFromProject" />
      <input type="hidden" name="membershipId" value={membershipId} />
      <button
        type="submit"
        className="ml-1 text-stone-400 hover:text-indigo"
        title={t("remove_from_project")}
        onClick={(e) => {
          if (
            !confirm(
              t("confirm_remove", { name: userName, project: projectName })
            )
          ) {
            e.preventDefault();
          }
        }}
      >
        &times;
      </button>
    </fetcher.Form>
  );
}

/** The four choices of the Set standing popover, in the ruled order. */
const STANDING_CHOICES = [...STANDINGS, "none"] as const;

function StandingPopover({
  member,
  volunteersOn,
  locked,
  fetcher,
}: {
  member: TeamMember;
  volunteersOn: boolean;
  /** Why the person's standing cannot be set here, or null. */
  locked: string | null;
  fetcher: FetcherWithComponents<unknown>;
}) {
  const { t } = useTranslation(["team", "people"]);
  // The choice and the baseline it posts come from the same loader value
  // (`useShownChoice`), reconciled on the person and the baseline
  // together: a new baseline, or another person, drops an unsaved choice.
  const [choice, , setChoice] = useShownChoice<string, Standing | "none">(
    standingFormKey(member.id, member.standingShown),
    member.standing ?? "none",
  );
  if (locked) {
    return (
      <span className="font-sans text-xs text-stone-400" title={locked}>
        {t("set_standing")}
      </span>
    );
  }
  return (
    <details className="relative inline-block text-left">
      <summary className="cursor-pointer list-none font-sans text-xs text-stone-500 hover:text-stone-700">
        {t("set_standing")}
      </summary>
      <fetcher.Form
        method="post"
        className="absolute right-0 z-10 mt-1 w-72 space-y-2 rounded-lg border border-stone-200 bg-white p-3 text-left shadow-sm"
      >
        <input type="hidden" name="_action" value="setStanding" />
        <input type="hidden" name="userId" value={member.id} />
        <input type="hidden" name="standingShown" value={member.standingShown} />
        <p className="font-sans text-sm font-semibold text-indigo">
          {t("set_standing_title", { name: member.name || member.email })}
        </p>
        {STANDING_CHOICES.map((option) => {
          const off = option === "volunteer" && !volunteersOn;
          return (
            <label key={option} className={`flex items-start gap-2 font-sans text-sm ${off ? "opacity-60" : ""}`}>
              <input
                type="radio"
                name="standing"
                value={option}
                checked={choice === option}
                onChange={() => setChoice(option)}
                disabled={off}
                className="mt-0.5 h-4 w-4 border-stone-200 text-indigo"
              />
              <span className="flex flex-col">
                <span>{t(`people:standing.${option}`, { context: member.pronouns ?? undefined })}</span>
                {off && <span className="text-xs text-stone-500">{t("people:volunteer_off")}</span>}
              </span>
            </label>
          );
        })}
        <p className="font-sans text-xs text-stone-500">{t("standing_audited")}</p>
        <SaveButton
          pending={isPendingSubmission(fetcher.state, fetcher.formData ?? undefined, "setStanding")}
          label={t("save_standing")}
          pendingLabel={t("common:save.saving")}
          className="px-3 py-1.5"
        />
      </fetcher.Form>
    </details>
  );
}

/** The standings legend: each standing, what it means, and how many hold it. */
function StandingsLegend({ team }: { team: TeamMember[] }) {
  const { t } = useTranslation(["team", "people"]);
  return (
    <section className="space-y-2 rounded-lg border border-stone-200 p-4">
      <h2 className="font-sans text-xs font-semibold uppercase tracking-wider text-stone-500">{t("people:standings_legend")}</h2>
      <ul className="space-y-1.5">
        {STANDINGS.map((standing) => {
          const count = team.filter((m) => m.standing === standing).length;
          return (
            <li key={standing} className="flex flex-wrap items-center gap-2 font-sans text-xs text-stone-600">
              <PeoplePill kind={standing} pronouns={null} size="table" />
              <span>{t(`people:standing.${standing}_description`)}</span>
              <span className="text-stone-400">
                {count === 0 && standing !== "cataloguer" ? t(`empty_${standing}`) : t("standing_count", { count })}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default function AdminCataloguingTeam({
  loaderData,
}: Route.ComponentProps) {
  const { team, availableProjects, volunteersOn, currentUserId, operatorSession } = loaderData;
  const { t } = useTranslation(["team", "people", "user_admin"]);
  const [assigningUserId, setAssigningUserId] = useState<string | null>(null);
  // One fetcher for every row form on the page — see the module header.
  const fetcher = useFetcher();

  return (
    <div className="space-y-6">
      <h1 className="font-display text-4xl font-semibold text-stone-700">
        {t("title")}
      </h1>

      {/* Save feedback — transient on success, persistent on failure. */}
      <SaveFeedbackBanner
        source={fetcher.data}
        pending={fetcher.state !== "idle"}
        labels={{
          success: t("common:save.saved"),
          error: t("common:save.failed"),
        }}
      />

      <StandingsLegend team={team} />

      {team.length === 0 ? (
        <p className="font-sans text-sm text-stone-400">
          {t("idle")}
        </p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-stone-200">
          <table className="min-w-full divide-y divide-stone-200">
            <thead className="bg-stone-50">
              <tr>
                <th className="px-4 py-2.5 text-left font-sans text-xs font-medium uppercase text-stone-500">
                  {t("name")}
                </th>
                <th className="px-4 py-2.5 text-left font-sans text-xs font-medium uppercase text-stone-500">
                  {t("people:standing.label")}
                </th>
                <th className="px-4 py-2.5 text-left font-sans text-xs font-medium uppercase text-stone-500">
                  {t("projects")}
                </th>
                <th className="px-4 py-2.5 text-right font-sans text-xs font-medium uppercase text-stone-500">
                  {t("active_volumes")}
                </th>
                <th className="px-4 py-2.5 text-right font-sans text-xs font-medium uppercase text-stone-500">
                  {t("active_entries")}
                </th>
                <th className="px-4 py-2.5 text-right font-sans text-xs font-medium uppercase text-stone-500">
                  {/* Actions column */}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {team.map((member) => (
                <tr key={member.id}>
                  <td className="px-4 py-3 font-sans text-sm font-semibold text-stone-700">
                    <PersonName name={member.name} email={member.email} pronouns={member.pronouns} />
                    {member.name && (
                      <span className="block font-normal text-xs text-stone-500">{member.email}</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <PeoplePill kind={member.standing ?? "none"} pronouns={member.pronouns} size="table" />
                    {member.standingSource === "federation_default" && (
                      <span className="mt-0.5 block font-sans text-xs text-stone-500">{t("people:federation_default")}</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {member.projects.length > 0 ? (
                      <div className="flex flex-wrap gap-x-2 gap-y-1">
                        {member.projects.map((p) => (
                          <span
                            key={p.membershipId}
                            className="inline-flex items-center gap-0.5 font-sans text-sm text-stone-700"
                          >
                            {p.projectName}
                            <RemoveButton
                              membershipId={p.membershipId}
                              userName={member.name || member.email}
                              projectName={p.projectName}
                              fetcher={fetcher}
                            />
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="font-sans text-xs text-stone-400">
                        {t("idle")}
                      </span>
                    )}
                    {assigningUserId === member.id && (
                      <AssignForm
                        userId={member.id}
                        availableProjects={availableProjects}
                        onClose={() => setAssigningUserId(null)}
                        fetcher={fetcher}
                      />
                    )}
                  </td>
                  <td className="px-4 py-3 text-right font-sans text-sm text-stone-700">
                    {member.activeVolumes}
                  </td>
                  <td className="px-4 py-3 text-right font-sans text-sm text-stone-700">
                    {member.activeEntries}
                  </td>
                  <td className="space-x-3 whitespace-nowrap px-4 py-3 text-right">
                    <StandingPopover
                      key={standingFormKey(member.id, member.standingShown)}
                      member={member}
                      volunteersOn={volunteersOn}
                      locked={
                        member.id === currentUserId
                          ? t("user_admin:error_own_standing")
                          : operatorSession
                            ? t("user_admin:error_operator_no_grants")
                            : null
                      }
                      fetcher={fetcher}
                    />
                    {assigningUserId !== member.id && (
                      <button
                        type="button"
                        onClick={() => setAssigningUserId(member.id)}
                        className="font-sans text-xs text-stone-500 hover:text-stone-700"
                      >
                        {t("assign_to_project")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// @version v0.12.0
