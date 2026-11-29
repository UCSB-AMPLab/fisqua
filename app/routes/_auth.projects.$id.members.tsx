/**
 * Project Members Page
 *
 * This page is the lead-only project membership editor. It lists
 * every member with their role (lead, reviewer, cataloguer), exposes
 * the invite-by-email form
 * for adding new members, and lets leads change roles or remove a
 * member. Cross-references the cataloguing admin team page so the
 * project lead can work without an admin round-trip.
 *
 * @version v0.10.0
 */

import { Form, useActionData, useFetcher } from "react-router";
import { requireWorkSystem } from "../lib/tenant";
import { useTranslation } from "react-i18next";
import { userContext, tenantContext } from "../context";
import { PROJECT_ROLES, type ProjectRole } from "../lib/validation/enums";
import type { Route } from "./+types/_auth.projects.$id.members";
import { pageMeta, heading, projectName } from "../lib/page-title";

type MemberRow = {
  membershipId: string;
  userId: string;
  email: string;
  name: string | null;
  role: string;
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
  const { eq, and } = await import("drizzle-orm");
  const { requireProjectRole } = await import("../lib/permissions.server");
  const { getProject } = await import("../lib/projects.server");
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
    })
    .from(projectMembers)
    .innerJoin(users, eq(projectMembers.userId, users.id))
    .where(eq(projectMembers.projectId, params.id))
    .all();

  // Load this tenant's registered users (for the add-member picker).
  // Unscoped, this select hands every project lead on the platform the
  // name and email address of every account on it.
  const allUsers = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.tenantId, tenant.id))
    .all();

  return {
    project,
    members: memberRows as MemberRow[],
    allUsers,
    currentUserId: user.id,
  };
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and } = await import("drizzle-orm");
  const { requireProjectRole } = await import("../lib/permissions.server");
  const { getInstance } = await import("~/middleware/i18next");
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

  const formData = await request.formData();
  const intent = formData.get("_action") as string;

  if (intent === "addMember") {
    const userId = (formData.get("userId") as string)?.trim();
    const role = formData.get("role") as string;

    if (!userId) {
      return { ok: false, error: i18n.t("admin:error.user_not_found") };
    }

    const validRoles: readonly string[] = PROJECT_ROLES;
    if (!validRoles.includes(role)) {
      return { ok: false, error: i18n.t("project:error.role_required") };
    }

    // Verify the user exists WITHIN this tenant. A bare PK read lets a
    // lead bind a foreign-tenant account to their project, and that
    // membership then satisfies every project-role guard downstream —
    // a durable cross-tenant grant made outside the federation
    // mechanism, with no audit trail.
    const [targetUser] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.tenantId, tenant.id)))
      .limit(1)
      .all();
    if (!targetUser) {
      return { ok: false, error: i18n.t("admin:error.user_not_found") };
    }

    // Check for duplicate membership
    const existing = await db
      .select({ id: projectMembers.id })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.projectId, params.id),
          eq(projectMembers.userId, targetUser.id)
        )
      )
      .limit(1)
      .all();
    if (existing.length > 0) {
      return { ok: false, error: i18n.t("admin:error.duplicate_email") };
    }

    await db.insert(projectMembers).values({
      id: crypto.randomUUID(),
      projectId: params.id,
      userId: targetUser.id,
      role: role as ProjectRole,
      createdAt: (Date.now() / 1000) | 0,
    });

    return { ok: true, message: i18n.t("project:error.member_added", { email: targetUser.email }) };
  }

  if (intent === "changeMemberRole") {
    const membershipId = formData.get("membershipId") as string;
    const role = formData.get("role") as string;

    if (!membershipId) {
      return { ok: false, error: "Missing membership ID" };
    }

    const validRoles: readonly string[] = PROJECT_ROLES;
    if (!validRoles.includes(role)) {
      return { ok: false, error: i18n.t("project:error.role_required") };
    }

    // Compound predicate: a membership id alone is not scoped to
    // anything. Keyed on the id only, a lead who learns a membership
    // UUID from another project (or another tenant) can promote its
    // holder. The projectId term ties the write to the project this
    // request was authorised against.
    await db
      .update(projectMembers)
      .set({ role: role as ProjectRole })
      .where(
        and(
          eq(projectMembers.id, membershipId),
          eq(projectMembers.projectId, params.id)
        )
      );

    return { ok: true };
  }

  if (intent === "removeMember") {
    const membershipId = formData.get("membershipId") as string;
    if (!membershipId) {
      return { ok: false, error: "Missing membership ID" };
    }

    // Same compound predicate as the role change, for the same reason.
    await db
      .delete(projectMembers)
      .where(
        and(
          eq(projectMembers.id, membershipId),
          eq(projectMembers.projectId, params.id)
        )
      );

    return { ok: true };
  }

  return { ok: false, error: i18n.t("project:error.unknown_action") };
}

const ROLE_BADGE_COLORS: Record<string, string> = {
  lead: "bg-verdigris-tint text-verdigris",
  cataloguer: "bg-indigo-tint text-indigo",
  reviewer: "bg-verdigris-tint text-verdigris",
};

export default function ProjectMembers({ loaderData }: Route.ComponentProps) {
  const { members, allUsers, currentUserId } = loaderData;
  const actionData = useActionData<typeof action>();
  const { t } = useTranslation(["project", "workflow", "common", "admin", "team"]);

  const existingMemberIds = members.map((m) => m.userId);
  const availableUsers = allUsers.filter((u) => !existingMemberIds.includes(u.id));

  return (
    <div className="space-y-8">
      {/* Feedback messages */}
      {actionData?.ok && actionData?.message && (
        <div className="rounded-md border border-verdigris bg-verdigris-tint px-4 py-3 text-sm text-stone-700">
          {actionData.message}
        </div>
      )}
      {actionData && !actionData.ok && actionData?.error && (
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
                    {t("admin:table.email")}
                  </th>
                  <th className="px-4 py-2.5 text-left font-sans text-xs font-medium uppercase text-stone-500">
                    {t("admin:table.role")}
                  </th>
                  <th className="px-4 py-2.5 text-right font-sans text-xs font-medium uppercase text-stone-500">
                    {t("admin:table.actions")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {members.map((member) => (
                  <MemberRow
                    key={member.membershipId}
                    member={member}
                    isSelf={member.userId === currentUserId}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Add member form — always visible, disabled when no users available */}
        <AddMemberForm availableUsers={availableUsers} />
      </section>
    </div>
  );
}

function MemberRow({
  member,
  isSelf,
}: {
  member: MemberRow;
  isSelf: boolean;
}) {
  const { t } = useTranslation(["workflow", "team"]);
  const fetcher = useFetcher();

  return (
    <tr>
      <td className="px-4 py-3 font-sans text-sm text-stone-700">
        {member.name || "\u2014"}
      </td>
      <td className="px-4 py-3 font-sans text-sm text-stone-500">
        {member.email}
      </td>
      <td className="px-4 py-3">
        <fetcher.Form method="post" className="inline">
          <input type="hidden" name="_action" value="changeMemberRole" />
          <input type="hidden" name="membershipId" value={member.membershipId} />
          <select
            name="role"
            defaultValue={member.role}
            onChange={(e) => {
              const form = e.target.closest("form");
              if (form) fetcher.submit(form);
            }}
            className="rounded border border-stone-200 px-1.5 py-0.5 font-sans text-xs focus:border-indigo focus:ring-1 focus:ring-indigo focus:outline-none"
          >
            <option value="lead">{t("workflow:role.lead")}</option>
            <option value="cataloguer">{t("workflow:role.cataloguer")}</option>
            <option value="reviewer">{t("workflow:role.reviewer")}</option>
          </select>
        </fetcher.Form>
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
  availableUsers: Array<{ id: string; name: string | null; email: string }>;
}) {
  const { t } = useTranslation(["admin", "common", "team", "workflow"]);
  const fetcher = useFetcher();
  const noUsers = availableUsers.length === 0;

  return (
    <fetcher.Form method="post" className="mt-4 flex items-end gap-3">
      <input type="hidden" name="_action" value="addMember" />
      <div>
        <label className="block font-sans text-xs font-medium text-indigo">
          {t("admin:table.user")}
        </label>
        <select
          name="userId"
          required
          disabled={noUsers}
          className="mt-0.5 block w-56 rounded-lg border border-stone-200 px-2 py-1.5 font-sans text-sm focus:border-indigo focus:ring-1 focus:ring-indigo focus:outline-none disabled:bg-stone-50 disabled:text-stone-400"
        >
          <option value="">
            {noUsers
              ? t("admin:placeholder.no_users_available")
              : t("admin:placeholder.select_user")}
          </option>
          {availableUsers.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name ? `${u.name} (${u.email})` : u.email}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="block font-sans text-xs font-medium text-indigo">
          {t("admin:table.role")}
        </label>
        <select
          name="role"
          required
          disabled={noUsers}
          className="mt-0.5 rounded-lg border border-stone-200 px-2 py-1.5 font-sans text-sm focus:border-indigo focus:ring-1 focus:ring-indigo focus:outline-none disabled:bg-stone-50 disabled:text-stone-400"
        >
          <option value="cataloguer">{t("workflow:role.cataloguer")}</option>
          <option value="reviewer">{t("workflow:role.reviewer")}</option>
          <option value="lead">{t("workflow:role.lead")}</option>
        </select>
      </div>
      <button
        type="submit"
        disabled={noUsers}
        className="rounded-md bg-indigo px-3 py-1.5 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
      >
        {t("admin:action.add_user")}
      </button>
    </fetcher.Form>
  );
}

// @version v0.10.0
