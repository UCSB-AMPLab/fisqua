/**
 * Project Members Page
 *
 * This page is the lead-only project membership editor. A project gives
 * one role, Lead; everyone else in it is a member, whose work comes from
 * the standing the workspace's Cataloguing admin set for them. Each
 * member shows with their name and pronouns, their standing as a
 * read-only table pill, and the Lead pill when they lead (this page is
 * project context). A lead makes a member lead, or removes them as
 * lead (`setLead`), and removes a member from the project; a note under
 * the table says where standings are set.
 *
 * The add form lists only people of this workspace who hold a standing
 * and are not members yet, each as `Name (pronouns)`, with one line
 * that explains why and links to the Team page, and an "Add as lead"
 * checkbox. The action refuses a person without a standing, whatever
 * the form says, with 400.
 *
 * Every membership change goes through `setProjectMembership`, so it
 * lands with its `set_project_membership` audit row and reaches the
 * person's access history; `setLead` posts the role the page showed
 * (`shown_role`) and lands only while the membership still holds it.
 * Leads (or admins) reach the page (`requireProjectRole`); the audit
 * rows name the acting user (`actorFromContext`).
 *
 * @version v0.12.0
 */

import { Link, useActionData, useFetcher } from "react-router";
import { Trans, useTranslation } from "react-i18next";
import { requireWorkSystem } from "../lib/tenant";
import { userContext, tenantContext } from "../context";
import type { ProjectRole, Standing } from "../lib/validation/enums";
import { pronounContext, type Pronouns } from "../lib/people";
import { PeoplePill } from "~/components/people/people-pill";
import { PersonName, personLabel } from "~/components/people/person-name";
import type { Route } from "./+types/_auth.projects.$id.members";
import { pageMeta, heading, projectName } from "../lib/page-title";

type MemberRow = {
  membershipId: string;
  userId: string;
  email: string;
  name: string | null;
  pronouns: Pronouns | null;
  role: ProjectRole;
  standing: Standing | null;
};

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("project:tab.users"),
    projectName(args),
  );
}

export async function loader({ params, context }: Route.LoaderArgs) {
  // Its own work-system gate: no gate rests on the layout above.
  requireWorkSystem(context.get(tenantContext));
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq } = await import("drizzle-orm");
  const { requireProjectRole } = await import("../lib/permissions.server");
  const { getProject } = await import("../lib/projects.server");
  const { loadEffectiveStandings } = await import("../lib/standings.server");
  const { users, projectMembers } = await import("../db/schema");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // Only leads (or admins) can access member management
  await requireProjectRole(db, tenant.id, user.id, params.id, ["lead"], user.isAdmin);

  const project = await getProject(db, tenant.id, params.id);
  if (!project) {
    throw new Response("Not Found", { status: 404 });
  }

  // Load project members
  const memberRows = await db
    .select({
      membershipId: projectMembers.id,
      userId: projectMembers.userId,
      role: projectMembers.role,
      email: users.email,
      name: users.name,
      pronouns: users.pronouns,
    })
    .from(projectMembers)
    .innerJoin(users, eq(projectMembers.userId, users.id))
    .where(eq(projectMembers.projectId, params.id))
    .all();

  // This tenant's people, for the add-member picker. Unscoped, this
  // select hands every project lead on the platform the name and email
  // address of every account on it.
  const allUsers = await db
    .select({ id: users.id, name: users.name, email: users.email, pronouns: users.pronouns })
    .from(users)
    .where(eq(users.tenantId, tenant.id))
    .all();

  const standings = await loadEffectiveStandings(db, tenant, [
    ...memberRows.map((m) => m.userId),
    ...allUsers.map((u) => u.id),
  ]);
  const memberIds = new Set(memberRows.map((m) => m.userId));

  return {
    project,
    members: memberRows.map((m) => ({
      ...m,
      pronouns: m.pronouns ?? null,
      standing: standings.get(m.userId) ?? null,
    })) as MemberRow[],
    // Only people with a standing can be added.
    availableUsers: allUsers
      .filter((u) => !memberIds.has(u.id) && (standings.get(u.id) ?? null) !== null)
      .map((u) => ({ id: u.id, name: u.name, email: u.email, pronouns: u.pronouns ?? null })),
    currentUserId: user.id,
  };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and } = await import("drizzle-orm");
  const { requireProjectRole } = await import("../lib/permissions.server");
  const { getInstance } = await import("~/middleware/i18next");
  const { setProjectMembership } = await import("../lib/access-changes.server");
  const { loadEffectiveStandings } = await import("../lib/standings.server");
  const { projectMembers, users } = await import("../db/schema");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  // Each handler checks the work system itself: the layout's loader
  // runs neither for a POST nor for this route asked for alone.
  requireWorkSystem(tenant);
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const i18n = getInstance(context);

  await requireProjectRole(db, tenant.id, user.id, params.id, ["lead"], user.isAdmin);

  const { actorFromContext } = await import("../lib/access-changes.server");
  const actor = actorFromContext(context, user);
  const newId = () => crypto.randomUUID();

  const formData = await request.formData();
  const intent = formData.get("_action") as string;

  /**
   * Resolve a membership id from the form to a row of THIS project: a
   * membership id alone is not scoped to anything.
   */
  async function membershipOfProject(membershipId: string) {
    const [row] = await db
      .select({ id: projectMembers.id, userId: projectMembers.userId, role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.id, membershipId), eq(projectMembers.projectId, params.id)))
      .limit(1)
      .all();
    return row;
  }

  if (intent === "addMember") {
    const userId = (formData.get("userId") as string)?.trim();
    if (!userId) {
      return { ok: false, error: i18n.t("admin:error.user_not_found") };
    }

    // Verify the user exists WITHIN this tenant. A bare PK read lets a
    // lead bind a foreign-tenant account to their project, and that
    // membership then satisfies every project-role guard downstream.
    const [targetUser] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.tenantId, tenant.id)))
      .limit(1)
      .all();
    if (!targetUser) {
      return { ok: false, error: i18n.t("admin:error.user_not_found") };
    }

    // Only a person with a standing in this workspace is added.
    const standing = (await loadEffectiveStandings(db, tenant, [targetUser.id])).get(targetUser.id) ?? null;
    if (standing === null) {
      throw new Response("Bad Request", { status: 400 });
    }

    const added = await setProjectMembership({
      d1: env.DB,
      tenantId: tenant.id,
      targetUserId: targetUser.id,
      change: { step: "added", projectId: params.id, role: formData.get("asLead") === "1" ? "lead" : "member" },
      actor,
      now: Date.now(),
      newId,
    });
    if (!added) {
      return { ok: false, error: i18n.t("admin:error.duplicate_email") };
    }

    return { ok: true, message: i18n.t("project:error.member_added", { email: targetUser.email }) };
  }

  if (intent === "setLead") {
    const membershipId = formData.get("membershipId") as string;
    const shown = formData.get("shown_role") as string;
    const to: ProjectRole = formData.get("lead") === "1" ? "lead" : "member";
    if (!membershipId || (shown !== "lead" && shown !== "member")) {
      return { ok: false, error: i18n.t("project:error.unknown_action") };
    }
    const membership = await membershipOfProject(membershipId);
    if (!membership) {
      return { ok: false, error: i18n.t("team:error_membership_not_found") };
    }
    if (shown === to) return { ok: false, error: i18n.t("user_admin:error_roles_changed") };
    const changed = await setProjectMembership({
      d1: env.DB,
      tenantId: tenant.id,
      targetUserId: membership.userId,
      change: { step: "changed", membershipId: membership.id, projectId: params.id, shown, role: to },
      actor,
      now: Date.now(),
      newId,
    });
    if (!changed) {
      return { ok: false, error: i18n.t("user_admin:error_roles_changed") };
    }
    return { ok: true };
  }

  if (intent === "removeMember") {
    const membershipId = formData.get("membershipId") as string;
    if (!membershipId) {
      return { ok: false, error: i18n.t("project:error.unknown_action") };
    }
    const membership = await membershipOfProject(membershipId);
    if (!membership) {
      return { ok: false, error: i18n.t("team:error_membership_not_found") };
    }
    const removed = await setProjectMembership({
      d1: env.DB,
      tenantId: tenant.id,
      targetUserId: membership.userId,
      change: { step: "removed", membershipId: membership.id, projectId: params.id, role: membership.role },
      actor,
      now: Date.now(),
      newId,
    });
    if (!removed) {
      return { ok: false, error: i18n.t("user_admin:error_roles_changed") };
    }
    return { ok: true };
  }

  return { ok: false, error: i18n.t("project:error.unknown_action") };
}

export default function ProjectMembers({ loaderData }: Route.ComponentProps) {
  const { members, availableUsers, currentUserId } = loaderData;
  const actionData = useActionData<typeof action>();
  const { t } = useTranslation(["project", "common", "admin", "team", "people"]);

  return (
    <div className="space-y-8">
      {/* Feedback messages */}
      {actionData?.ok && "message" in actionData && actionData.message && (
        <div className="rounded-md border border-verdigris bg-verdigris-tint px-4 py-3 text-sm text-stone-700">
          {actionData.message}
        </div>
      )}
      {actionData && !actionData.ok && "error" in actionData && actionData.error && (
        <div className="rounded-md border border-indigo bg-indigo-tint px-4 py-3 text-sm text-stone-700">
          {actionData.error}
        </div>
      )}

      {/* Members table */}
      <section>
        <h2 className="font-sans text-2xl font-semibold text-stone-700">
          {t("project:heading.members")} ({members.length})
        </h2>

        {members.length > 0 && (
          <div className="mt-4 overflow-hidden rounded-lg border border-stone-200">
            <table className="min-w-full divide-y divide-stone-200">
              <thead className="bg-stone-50">
                <tr>
                  <th className="px-4 py-2.5 text-left font-sans text-xs font-medium uppercase text-stone-500">
                    {t("admin:table.name")}
                  </th>
                  <th className="px-4 py-2.5 text-left font-sans text-xs font-medium uppercase text-stone-500">
                    {t("people:standing.label")}
                  </th>
                  <th className="px-4 py-2.5 text-left font-sans text-xs font-medium uppercase text-stone-500">
                    {t("project:members.lead_col")}
                  </th>
                  <th className="px-4 py-2.5 text-right font-sans text-xs font-medium uppercase text-stone-500">
                    {t("admin:table.actions")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {members.map((member) => (
                  <MemberRowView
                    key={member.membershipId}
                    member={member}
                    isSelf={member.userId === currentUserId}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-2 font-sans text-xs text-stone-500">{t("project:members.standing_note")}</p>

        {/* Add member form — always visible, disabled when no users available */}
        <AddMemberForm availableUsers={availableUsers} />
      </section>
    </div>
  );
}

function MemberRowView({
  member,
  isSelf,
}: {
  member: MemberRow;
  isSelf: boolean;
}) {
  const { t } = useTranslation(["project", "team", "people"]);
  const fetcher = useFetcher();
  const context = pronounContext(member.pronouns);
  const isLead = member.role === "lead";

  return (
    <tr>
      <td className="px-4 py-3 font-sans text-sm text-stone-700">
        <PersonName name={member.name} email={member.email} pronouns={member.pronouns} />
        {member.name && <span className="block text-xs text-stone-500">{member.email}</span>}
      </td>
      <td className="px-4 py-3">
        <PeoplePill kind={member.standing ?? "none"} pronouns={member.pronouns} size="table" />
      </td>
      <td className="px-4 py-3">
        <div className="flex items-center gap-2">
          {isLead && <PeoplePill kind="lead" pronouns={member.pronouns} size="table" />}
          <fetcher.Form method="post" className="inline">
            <input type="hidden" name="_action" value="setLead" />
            <input type="hidden" name="membershipId" value={member.membershipId} />
            <input type="hidden" name="shown_role" value={member.role} />
            <input type="hidden" name="lead" value={isLead ? "0" : "1"} />
            <button type="submit" className="font-sans text-xs font-medium text-indigo hover:underline">
              {t(isLead ? "project:members.remove_lead" : "project:members.make_lead", { context })}
            </button>
          </fetcher.Form>
        </div>
      </td>
      <td className="px-4 py-3 text-right">
        {!isSelf && (
          <fetcher.Form method="post" className="inline">
            <input type="hidden" name="_action" value="removeMember" />
            <input type="hidden" name="membershipId" value={member.membershipId} />
            <button
              type="submit"
              className="font-sans text-xs font-medium text-indigo hover:underline"
              onClick={(e) => {
                if (
                  !confirm(
                    t("team:confirm_remove", {
                      name: member.name || member.email,
                    })
                  )
                ) {
                  e.preventDefault();
                }
              }}
            >
              {t("team:remove_from_project")}
            </button>
          </fetcher.Form>
        )}
      </td>
    </tr>
  );
}

function AddMemberForm({
  availableUsers,
}: {
  availableUsers: Array<{ id: string; name: string | null; email: string; pronouns: Pronouns | null }>;
}) {
  const { t } = useTranslation(["admin", "common", "project", "people"]);
  const fetcher = useFetcher();
  const noUsers = availableUsers.length === 0;

  return (
    <fetcher.Form method="post" className="mt-4 space-y-2">
      <input type="hidden" name="_action" value="addMember" />
      <div className="flex items-end gap-3">
        <div>
          <label className="block font-sans text-xs font-medium text-indigo">
            {t("admin:table.user")}
          </label>
          <select
            name="userId"
            required
            disabled={noUsers}
            className="mt-0.5 block w-64 rounded-lg border border-stone-200 px-2 py-1.5 font-sans text-sm focus:border-indigo focus:ring-1 focus:ring-indigo focus:outline-none disabled:bg-stone-50 disabled:text-stone-400"
          >
            <option value="">
              {noUsers
                ? t("admin:placeholder.no_users_available")
                : t("admin:placeholder.select_user")}
            </option>
            {availableUsers.map((u) => (
              <option key={u.id} value={u.id}>
                {personLabel(t, u)}
              </option>
            ))}
          </select>
        </div>
        <label className="flex items-center gap-1.5 pb-1.5 font-sans text-sm text-stone-600">
          <input type="checkbox" name="asLead" value="1" disabled={noUsers} className="h-4 w-4 rounded border-stone-200 text-indigo" />
          {t("project:members.add_as_lead")}
        </label>
        <button
          type="submit"
          disabled={noUsers}
          className="rounded-md bg-indigo px-3 py-1.5 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("admin:action.add_user")}
        </button>
      </div>
      <p className="font-sans text-xs text-stone-500">
        <Trans
          t={t}
          i18nKey="project:members.picker_note"
          components={{ 1: <Link to="/admin/cataloguing/team" className="text-indigo hover:underline" /> }}
        />
      </p>
    </fetcher.Form>
  );
}

// @version v0.12.0
