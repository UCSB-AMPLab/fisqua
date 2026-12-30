/**
 * User Admin — Detail Page
 *
 * This page is the administrative surface for one person of the
 * request tenant. A header names them, with their email, when they
 * were last active and when they joined; the Profile section edits
 * name and email and shows the person's pronouns read-only (only the
 * person sets them, in their settings, and an `updateProfile` post that
 * names them is refused with 400); then one section per area of the
 * workspace —
 * Platform, Federation, Records management, Authorities, Cataloguing,
 * Digitization, Imports and exports — lists that area's roles as
 * checkboxes with a description each; and an Access history section
 * lists what `audit_log` records about the person's access.
 *
 * Which sections a viewer sees is decided in `loadUserDetailAccess`
 * (`app/lib/users-area.server.ts`), which reads nothing for a section
 * the viewer may not see: Platform for super admins and user managers,
 * Federation for stewards of the tenant's federation and super admins,
 * the workspace areas for workspace admins and super admins, and
 * Cataloguing also for user managers, who assign people to projects
 * there. An area the workspace does not have (its capability off) has
 * no section. Cataloguing carries the Cataloguing admin checkbox, the
 * person's standing in the workspace (Volunteer, Cataloguer, Reviewer
 * or none), and the projects the person leads ("Lead on N projects",
 * with a link to each); project membership itself is managed on the
 * Team page and each project's members page. Digitization lists the
 * volumes they review with each one's state, and says that reviewers
 * are assigned on the Capture QC screen. Every role label names the
 * person in their form (i18next context from their pronouns).
 *
 * The standing is set with its own form (`setStanding`), by whoever
 * `requireCollabAdmin` admits, never on oneself and never during an
 * operator session: `applySetStanding` writes it with its `set_standing`
 * audit row only while the stored standing is still the one the page
 * showed (`error_standing_changed`), and refuses Volunteer while the
 * workspace's volunteers switch is off (`error_volunteers_off`). A
 * person of another workspace who reaches this one through a grant of
 * its federation has a narrow page here: read-only profile, the
 * standing (Cataloguer, marked "Default from the federation", until one
 * is saved for them) and the access history; the action accepts
 * `setStanding` alone for them and 404s every other intent.
 *
 * Every role checkbox belongs to one form, `user-roles`, through its
 * `form` attribute, wherever its section puts it; every section holding
 * one the viewer may change has its own Save roles button for that
 * form. Who may change which role is decided in `permissions.server.ts`
 * and read twice, by the loader for the page and by the action for the
 * write:
 *
 *   - the nine role flags through `assignableRoleFlags`: a workspace
 *     admin (a federation steward's effective flags included) or a
 *     super admin changes the seven workspace roles, and only a super
 *     admin changes super admin and user manager. A flag of an area the
 *     workspace does not have (`writableRoleFlags`) is neither offered
 *     nor written, so a flag left from before the capability was
 *     switched off stays as it is;
 *   - the federation role through `canGrantSteward` (a super admin at
 *     home on the federation's lead workspace) and `canGrantStaff` (a
 *     federation steward, or the same super admin). Turning a steward
 *     into staff is a steward revoke. The two checkboxes clear each
 *     other in the browser and post one `federationRole`, none, staff
 *     or steward, as `federation_memberships` holds one role per person
 *     and federation.
 *
 * A federation steward with no workspace flag reaches the page too
 * (`canReachUsersArea`), for the Federation section alone: the loader
 * shows them no profile form, and the action admits them to
 * `updateRoles` only, where they have no role flag to give, so the
 * profile and the workspace roles stay with those
 * `canManageTenantUsers` admits.
 *
 * A checkbox the viewer may not change is disabled, with a tooltip that
 * says who may. What a checkbox shows and the baseline the page posts
 * beside it come from the same render (`reconcileShown`): when the
 * loader revalidates with a role someone else changed, the viewer's
 * unsaved choice for that role is dropped with the old baseline.
 * Nobody changes their own roles, and nobody changes roles during an
 * operator's impersonation session.
 *
 * The page posts, beside each role it lets the viewer change, the value
 * it showed (`shown_<flag>`, `federationRoleShown`). The action writes
 * only what changed, through `applyRoleChanges`
 * (`app/lib/access-changes.server.ts`): one batch in which every change
 * lands with its `audit_log` row only if everything the page showed
 * still holds, and nothing lands otherwise (`error_roles_changed`).
 * Removing the last workspace admin of the workspace is refused the
 * same way (`error_last_workspace_admin`).
 *
 * The action treats the form body as hostile. It does not ask what the
 * form said about `isSuperAdmin`; it asks what the caller is allowed to
 * set, and refuses outright if the body carries a field outside that
 * set, or a federation change the caller may not make. A disabled
 * checkbox is not submitted by the browser, and the page posts no shown
 * value for it, so such a field never arrives from the rendered page —
 * its presence means the request was crafted.
 *
 * Tenant attribution comes from request context, populated by
 * `authMiddleware`. Every read/update/delete of the `users` table is
 * filtered by `tenant.id`, including the role-flag update and the
 * email-uniqueness check, so cross-tenant id-guessing 404s and
 * writes cannot reattribute users between tenants. The action resolves
 * the target inside the request tenant ONCE, before any intent runs,
 * and 404s if it is not there, so a cross-tenant id never gets so much
 * as a "you are not allowed" out of the surface.
 *
 * A platform admin (`users.is_platform_admin`) is not the workspace's
 * to manage, even when their row is stored in it: the loader and the
 * action resolve the target only among people without the flag, so
 * the page and every intent 404 on a platform admin, and they cannot
 * be edited, demoted or removed here. The list shows them apart, with
 * no link to this page.
 *
 * `applyUpdateRoles`, in `_auth.admin.users.$id.roles.server.ts`,
 * reads the role part of the form and hands the changes to
 * `applyRoleChanges`. It lives in a server module so the client bundle
 * never reaches the server code it imports, and so the tests can drive
 * the write on its own, without the surrounding request.
 *
 * Every form on the page — profile, role flags, standing — shares ONE
 * fetcher, so there is one
 * page-level `SaveFeedbackBanner` rather than one per form: a second
 * banner fed by the same fetcher would announce every result twice.
 * Each submit button keys its own pending state off the `_action` value
 * carried by the in-flight submission, so clicking "Save profile" does
 * not grey out "Save roles".
 *
 * @version v0.12.0
 */

import { Link, useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import {
  grantContext,
  impersonationContext,
  tenantContext,
  userContext,
  type Tenant,
  type User,
} from "../context";
import { useFormatters } from "../lib/use-formatters";
import {
  SaveButton,
  SaveFeedbackBanner,
  isPendingSubmission,
} from "~/components/admin/save-feedback";
import type { Route } from "./+types/_auth.admin.users.$id";
import { STANDINGS, type Standing } from "../lib/validation/enums";
import { pronounContext, type Pronouns, type StandingSource } from "../lib/people";
import { standingFormKey, useShownChoice, useShownValue } from "../lib/shown-value";
import type { StandingShown } from "../lib/standings";
import { PeoplePill } from "~/components/people/people-pill";
// Type-only: erased at build time, so the server module is not pulled
// into the client bundle.
import type { RoleFlag } from "../lib/permissions.server";
import type {
  AccessHistoryEntry,
  RoleView,
  UsersArea,
} from "../lib/users-area.server";
import type {
  AccessActor,
  FederationRoleChoice,
} from "../lib/access-changes.server";
import { pageMeta, heading } from "../lib/page-title";

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data?.targetUser?.name ?? data?.targetUser?.email,
    heading("sidebar:users"),
  );
}

export async function loader({ params, context }: Route.LoaderArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq, isNull } = await import("drizzle-orm");
  const { users, projectMembers, projects, federationMemberships } = await import("../db/schema");
  const {
    assignableRoleFlags,
    canGrantStaff,
    canGrantSteward,
    canManageTenantUsers,
    canReachUsersArea,
  } = await import("../lib/permissions.server");
  const { loadUserDetailAccess, loadAccessHistory, visibleDetailSections, detailSections } = await import(
    "../lib/users-area.server"
  );
  const { loadStandings, effectiveStanding } = await import("../lib/standings.server");
  const { writableRoleFlags } = await import("./_auth.admin.users.$id.roles.server");

  const currentUser = context.get(userContext);
  const tenant = context.get(tenantContext);
  const operatorSession = context.get(impersonationContext) !== null;

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);

  // A federation steward with no workspace flag reaches the page for
  // its Federation section only (`canReachUsersArea`), and a Cataloguing
  // admin with no other admin flag for its Cataloguing section only.
  if (!currentUser.isCollabAdmin && !(await canReachUsersArea(db, currentUser, tenant))) {
    throw new Response("Forbidden", { status: 403 });
  }
  const manager = canManageTenantUsers(currentUser);

  const [homeTarget] = await db
    .select()
    .from(users)
    .where(and(eq(users.tenantId, tenant.id), eq(users.id, params.id), eq(users.isPlatformAdmin, false)))
    .limit(1)
    .all();

  // A person of another workspace who reaches this one through a grant
  // of its federation gets a narrow page: read-only profile, their
  // standing here, and their access history here.
  let grantTarget: typeof homeTarget | undefined;
  if (!homeTarget) {
    [grantTarget] = await db
      .select({ user: users })
      .from(federationMemberships)
      .innerJoin(users, eq(users.id, federationMemberships.userId))
      .where(
        and(
          eq(federationMemberships.userId, params.id),
          eq(federationMemberships.federationId, tenant.federationId),
          eq(users.isPlatformAdmin, false),
        ),
      )
      .limit(1)
      .all()
      .then((rows) => rows.map((r) => r.user));
  }
  const targetUser = homeTarget ?? grantTarget;
  if (!targetUser) {
    throw new Response("User not found", { status: 404 });
  }
  const grantHolder = !homeTarget;
  const isSelf = currentUser.id === params.id;

  const access = grantHolder
    ? await (async () => {
        // The viewer sees of a grant-holder what they would see of a
        // person of the workspace, within the Cataloguing section: the
        // rest of the person belongs to their own workspace.
        const sections = detailSections(await visibleDetailSections(db, currentUser, tenant), tenant).filter(
          (area): area is UsersArea => area === "cataloguing",
        );
        return {
          sections,
          roles: {} as Partial<Record<UsersArea, RoleView[]>>,
          federation: null,
          reviewedVolumes: null,
          history: await loadAccessHistory(db, tenant.id, targetUser, sections),
        };
      })()
    : await loadUserDetailAccess(db, tenant, currentUser, targetUser, Date.now());

  // The standing, and the projects the person leads, read only when the
  // Cataloguing section is shown. `project_members` has no tenant
  // column, so the scope comes through `projects`.
  let standing: {
    value: Standing | null;
    source: StandingSource;
    shown: StandingShown;
    canSet: boolean;
    volunteersOn: boolean;
  } | null = null;
  let ledProjects: Array<{ id: string; name: string }> = [];
  if (access.sections.includes("cataloguing")) {
    const stored = await loadStandings(db, tenant.id, [targetUser.id]);
    const shown: StandingShown = stored.has(targetUser.id)
      ? stored.get(targetUser.id) ?? "none"
      : grantHolder
        ? "federation_default"
        : "unset";
    const effective = effectiveStanding(stored.get(targetUser.id), grantHolder);
    standing = {
      value: effective.standing,
      source: effective.source,
      shown,
      // Whoever `requireCollabAdmin` admits sets a standing, never their
      // own and never during an operator session.
      canSet:
        (currentUser.isCollabAdmin || currentUser.isAdmin || currentUser.isSuperAdmin) && !isSelf && !operatorSession,
      volunteersOn: tenant.volunteersEnabled && tenant.workSystemEnabled,
    };
    ledProjects = await db
      .select({ id: projects.id, name: projects.name })
      .from(projectMembers)
      .innerJoin(projects, eq(projectMembers.projectId, projects.id))
      .where(
        and(
          eq(projectMembers.userId, targetUser.id),
          eq(projectMembers.role, "lead"),
          eq(projects.tenantId, tenant.id),
          isNull(projects.archivedAt),
        ),
      )
      .orderBy(projects.name)
      .all();
  }

  // The exact set of role flags this caller may hand out in this
  // workspace. The JSX enables precisely these checkboxes and disables
  // the rest, so the form can never offer what the action would refuse.
  const editableRoles = grantHolder ? [] : writableRoleFlags(assignableRoleFlags(currentUser), tenant);

  // The federation roles this caller may change, read only when the
  // Federation section is shown.
  const federationEditable = access.sections.includes("federation")
    ? {
        steward: await canGrantSteward(db, currentUser, tenant),
        staff: await canGrantStaff(db, currentUser, tenant),
      }
    : { steward: false, staff: false };

  return {
    // Profile fields only: each section's flags travel in `roles`, and
    // only for the sections this viewer sees.
    targetUser: {
      id: targetUser.id,
      name: targetUser.name,
      email: targetUser.email,
      pronouns: targetUser.pronouns ?? null,
      lastActiveAt: targetUser.lastActiveAt,
      createdAt: targetUser.createdAt,
    },
    ...access,
    standing,
    ledProjects,
    grantHolder,
    isSelf,
    operatorSession,
    // The profile form, and the notice about who changes roles, belong
    // to those who manage the workspace's users; a grant-holder's
    // profile belongs to their own workspace.
    canManageUser: manager && !grantHolder,
    editableRoles,
    federationEditable,
    canEditRoles: editableRoles.length > 0,
    // True only for a caller who may set every flag the form can show.
    // Drives the "some roles are not yours to give" notice rather than
    // the blanket "roles are read-only" one.
    canEditAllRoles: currentUser.isSuperAdmin,
  };
}

// ---------------------------------------------------------------------------
// Action
// ---------------------------------------------------------------------------

export async function action({ request, params, context }: Route.ActionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and } = await import("drizzle-orm");
  const { users, federationMemberships } = await import("../db/schema");

  const { getInstance } = await import("~/middleware/i18next");
  const {
    assignableRoleFlags,
    canManageTenantUsers,
    canReachUsersArea,
    unassignableSubmittedRoleFlags,
  } = await import("../lib/permissions.server");
  const { applyUpdateRoles } = await import("./_auth.admin.users.$id.roles.server");
  const currentUser = context.get(userContext);
  const i18n = getInstance(context);
  const tenant = context.get(tenantContext);
  const impersonation = context.get(impersonationContext);
  const grant = context.get(grantContext);
  const actor: AccessActor = {
    user: currentUser,
    homeTenantId: grant?.homeTenantId ?? currentUser.tenantId,
    impersonationSessionId: impersonation?.sessionId ?? null,
  };
  const newId = () => crypto.randomUUID();

  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const formData = await request.formData();
  const intent = formData.get("_action") as string;

  // Whoever manages the workspace's users reaches every intent. A
  // federation steward with no workspace flag reaches `updateRoles`
  // alone, where `assignableRoleFlags` gives them no flag, so all they
  // can change is the federation role. `setStanding` is the Cataloguing
  // admin's: whoever `requireCollabAdmin` admits, on this page.
  const setsStanding = intent === "setStanding";
  const collabAdmin = currentUser.isCollabAdmin || currentUser.isAdmin || currentUser.isSuperAdmin;
  if (setsStanding) {
    if (!collabAdmin) {
      throw new Response(i18n.t("user_admin:error_forbidden"), { status: 403 });
    }
  } else if (
    !canManageTenantUsers(currentUser) &&
    !(intent === "updateRoles" && (await canReachUsersArea(db, currentUser, tenant)))
  ) {
    throw new Response(i18n.t("user_admin:error_forbidden"), { status: 403 });
  }

  // Target scoping, once, for every intent on this page: they all act
  // on the user named in the URL. The request tenant comes from
  // `tenantContext`, never from the acting user's row — under a
  // federation grant a steward's home tenant is not the tenant being
  // served. A target outside the request tenant 404s with the same
  // shape a missing id gets, so probing cannot distinguish "belongs to
  // someone else" from "does not exist". A platform admin is never a
  // target here, so every intent 404s on one.
  const [targetUser] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.tenantId, tenant.id), eq(users.id, params.id), eq(users.isPlatformAdmin, false)))
    .limit(1)
    .all();
  // A grant-holder's page accepts `setStanding` alone: their standing in
  // this workspace is this workspace's to set; everything else about
  // them belongs to their own workspace.
  let grantHolder = false;
  if (!targetUser && setsStanding) {
    const [membership] = await db
      .select({ userId: federationMemberships.userId })
      .from(federationMemberships)
      .innerJoin(users, eq(users.id, federationMemberships.userId))
      .where(
        and(
          eq(federationMemberships.userId, params.id),
          eq(federationMemberships.federationId, tenant.federationId),
          eq(users.isPlatformAdmin, false),
        ),
      )
      .limit(1)
      .all();
    grantHolder = !!membership;
  }
  if (!targetUser && !grantHolder) {
    throw new Response("User not found", { status: 404 });
  }

  if (setsStanding) {
    const { requireWorkSystem } = await import("../lib/tenant");
    requireWorkSystem(tenant);
    // Operators in an impersonation session set nothing, and nobody
    // sets their own standing.
    if (impersonation) {
      return { ok: false, error: i18n.t("user_admin:error_operator_no_grants") };
    }
    if (currentUser.id === params.id) {
      return { ok: false, error: i18n.t("user_admin:error_own_standing") };
    }
    const standingRaw = formData.get("standing") as string;
    const shownRaw = formData.get("standingShown") as string;
    const to =
      standingRaw === "none"
        ? null
        : (STANDINGS as readonly string[]).includes(standingRaw)
          ? (standingRaw as Standing)
          : undefined;
    const shownOk =
      ["none", "unset", "federation_default"].includes(shownRaw) || (STANDINGS as readonly string[]).includes(shownRaw);
    if (to === undefined || !shownOk) {
      return { ok: false, error: i18n.t("user_admin:error_invalid_request") };
    }
    const { applySetStanding } = await import("../lib/standings.server");
    const result = await applySetStanding({
      d1: env.DB,
      tenant,
      targetUserId: params.id,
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
    return { ok: true, message: i18n.t("user_admin:success_roles_updated") };
  }

  if (intent === "updateProfile") {
    // Pronouns are the person's own to set, in their settings; a post
    // that names them here is refused whole.
    if (formData.has("pronouns")) {
      return Response.json({ ok: false, error: i18n.t("user_admin:error_invalid_request") }, { status: 400 });
    }
    const name = (formData.get("name") as string)?.trim() || null;
    const email = (formData.get("email") as string)?.trim();

    if (!email) {
      return { ok: false, error: i18n.t("user_admin:error_email_required") };
    }

    // Check for duplicate email (excluding this user). Email is globally
    // unique on `users` (schema-level), so the duplicate check is across
    // tenants; the UPDATE is scoped to the calling tenant so a cross-tenant
    // id-guess cannot rename another tenant's user.
    const { ne } = await import("drizzle-orm");
    const [duplicate] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, email), ne(users.id, params.id)))
      .limit(1)
      .all();
    if (duplicate) {
      return { ok: false, error: i18n.t("user_admin:error_email_duplicate") };
    }

    await db
      .update(users)
      .set({ name, email })
      .where(and(eq(users.tenantId, tenant.id), eq(users.id, params.id), eq(users.isPlatformAdmin, false)));

    return { ok: true, message: i18n.t("user_admin:success_profile_updated") };
  }

  if (intent === "updateRoles") {
    // Operators in an impersonation session grant and revoke nothing.
    if (impersonation) {
      return { ok: false, error: i18n.t("user_admin:error_operator_no_grants") };
    }
    // Nobody edits their own roles, however many they can hand out.
    if (currentUser.id === params.id) {
      return { ok: false, error: i18n.t("user_admin:error_cannot_change_own_roles") };
    }
    const assignableFlags = assignableRoleFlags(currentUser);
    if (assignableFlags.length === 0 && !formData.has("federationRole")) {
      return { ok: false, error: i18n.t("user_admin:non_superadmin_notice") };
    }

    // The form is hostile until proven otherwise. A checkbox the page
    // rendered disabled is not submitted at all, so a super-admin-only
    // field in the body of a workspace admin's post is a crafted
    // request, not a stray unchecked box — refuse the whole submission.
    const refused = unassignableSubmittedRoleFlags(currentUser, formData);
    if (refused.length > 0) {
      return { ok: false, error: i18n.t("user_admin:error_role_not_assignable") };
    }

    const result = await applyUpdateRoles({
      db,
      d1: env.DB,
      tenant,
      targetUserId: params.id,
      formData,
      assignableFlags,
      currentUser,
      actor,
      now: Date.now(),
      newId,
    });
    if (!result.ok) {
      return { ok: false, error: i18n.t(`user_admin:error_${result.error}`) };
    }
    return { ok: true, message: i18n.t("user_admin:success_roles_updated") };
  }

  return { ok: false, error: i18n.t("user_admin:error_invalid_request") };
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

/** The id of the one form every role checkbox belongs to. */
const ROLES_FORM_ID = "user-roles";

// The role controls and the standing choice reconcile their value with
// the loader's (`app/lib/shown-value.ts`); re-exported for the tests.
export { reconcileShown, type ShownState } from "../lib/shown-value";

/**
 * One role toggle. `disabled` carries a `tooltip` with it: a checkbox
 * a caller cannot use should say why, and a disabled input is not
 * submitted at all, which is also the property the action relies on
 * to read a super-admin-only field in the body as tampering.
 *
 * With a `name`, the checkbox joins the roles form and, when enabled,
 * posts beside itself the value the page showed (`shown_<name>`); what
 * it shows and that baseline come from `useShownValue`, so they move
 * together when the loader revalidates. With `onChange` the parent
 * holds its state, and it joins no form: the federation pair posts one
 * value of its own.
 */
function RoleCheckbox({
  label,
  description,
  name,
  checked,
  disabled,
  tooltip,
  onChange,
}: {
  label: string;
  description: string;
  name?: string;
  checked: boolean;
  disabled?: boolean;
  tooltip?: string;
  onChange?: (checked: boolean) => void;
}) {
  const [value, shown, setValue] = useShownValue(checked);
  return (
    <label
      title={disabled ? tooltip : undefined}
      className={`flex items-start gap-3 rounded-lg border border-stone-200 px-4 py-3 ${disabled ? "opacity-60" : "cursor-pointer hover:bg-stone-50"}`}
    >
      <input
        type="checkbox"
        name={name}
        form={name ? ROLES_FORM_ID : undefined}
        {...(onChange
          ? { checked, onChange: (e) => onChange(e.target.checked) }
          : { checked: value, onChange: (e) => setValue(e.target.checked) })}
        disabled={disabled}
        className="mt-0.5 h-4 w-4 rounded border-stone-200 text-indigo focus:ring-indigo"
      />
      {name && !disabled && (
        <input
          type="hidden"
          name={`shown_${name}`}
          form={ROLES_FORM_ID}
          value={shown ? "1" : "0"}
        />
      )}
      <span className="flex flex-col gap-0.5">
        <span className="font-sans text-sm font-semibold text-indigo">
          {label}
        </span>
        <span className="font-sans text-xs text-stone-500">{description}</span>
      </span>
      {disabled && tooltip && <span className="sr-only">{tooltip}</span>}
    </label>
  );
}

const TH = "px-4 py-2.5 text-left font-sans text-xs font-semibold text-stone-600";

/**
 * The person's standing in the workspace, with its own form. The choice
 * shown and the baseline posted (`standingShown`) come from the same
 * loader value (`useShownChoice`), reconciled on the person and the
 * baseline together (`standingFormKey`), and the form is keyed by both:
 * a revalidation that brings a new baseline, or a move to another
 * person, drops the viewer's unsaved choice, so a save never posts a
 * baseline beside a choice made against another.
 */
function StandingForm({
  personId,
  standing,
  pronouns,
  isSelf,
  operatorSession,
  fetcher,
  saving,
}: {
  personId: string;
  standing: {
    value: Standing | null;
    source: StandingSource;
    shown: StandingShown;
    canSet: boolean;
    volunteersOn: boolean;
  };
  pronouns: Pronouns | null;
  isSelf: boolean;
  operatorSession: boolean;
  fetcher: ReturnType<typeof useFetcher>;
  saving: boolean;
}) {
  const { t } = useTranslation(["user_admin", "people", "team"]);
  const context = pronounContext(pronouns);
  // Reconciled on the person and the baseline together.
  const [choice, , setChoice] = useShownChoice<string, Standing | "none">(
    standingFormKey(personId, standing.shown),
    standing.value ?? "none",
  );
  return (
    <fetcher.Form method="post" className="space-y-2">
      <input type="hidden" name="_action" value="setStanding" />
      <input type="hidden" name="standingShown" value={standing.shown} />
      <fieldset className="space-y-2">
        <legend className="font-sans text-sm font-semibold text-indigo">{t("standing_field")}</legend>
        <div className="flex flex-wrap gap-3">
          {[...STANDINGS, "none" as const].map((option) => {
            const off = option === "volunteer" && !standing.volunteersOn;
            const disabled = !standing.canSet || off;
            return (
              <label
                key={option}
                title={
                  !standing.canSet
                    ? isSelf
                      ? t("error_own_standing")
                      : operatorSession
                        ? t("error_operator_no_grants")
                        : t("standing_readonly_tooltip")
                    : off
                      ? t("people:volunteer_off")
                      : undefined
                }
                className={`flex items-center gap-1.5 font-sans text-sm text-stone-700 ${disabled ? "opacity-60" : ""}`}
              >
                <input
                  type="radio"
                  name="standing"
                  value={option}
                  checked={choice === option}
                  onChange={() => setChoice(option)}
                  disabled={disabled}
                  className="h-4 w-4 border-stone-200 text-indigo"
                />
                {t(`people:standing.${option}`, { context })}
              </label>
            );
          })}
        </div>
        {!standing.volunteersOn && <p className="font-sans text-xs text-stone-500">{t("people:volunteer_off")}</p>}
        {standing.source === "federation_default" && (
          <p className="font-sans text-xs text-stone-500">{t("people:federation_default")}</p>
        )}
        <p className="font-sans text-xs text-stone-500">{t("standing_hint")}</p>
      </fieldset>
      {standing.value && (
        <p className="font-sans text-xs text-stone-600">
          <PeoplePill kind={standing.value} pronouns={pronouns} size="table" />
        </p>
      )}
      {standing.canSet && (
        <SaveButton pending={saving} label={t("team:save_standing")} pendingLabel={t("common:save.saving")} />
      )}
    </fetcher.Form>
  );
}

/** The person's pronouns, read-only: only they set them, in their settings. */
function PronounsReadOnly({ pronouns }: { pronouns: Pronouns | null }) {
  const { t } = useTranslation(["user_admin", "people"]);
  return (
    <div className="flex flex-col gap-1">
      <span className="font-sans text-sm font-medium text-indigo">{t("pronouns_label")}</span>
      <span className="font-sans text-sm text-stone-700">
        {pronouns ? t(`people:pronouns.${pronouns}`) : t("people:pronouns.not_set")}
      </span>
      <span className="font-sans text-xs text-stone-500">{t("pronouns_readonly")}</span>
    </div>
  );
}

export default function UserDetailPage({
  loaderData,
}: Route.ComponentProps) {
  const {
    targetUser: u,
    sections,
    roles,
    federation,
    reviewedVolumes,
    history,
    standing,
    ledProjects,
    grantHolder,
    isSelf,
    operatorSession,
    canManageUser,
    editableRoles,
    federationEditable,
    canEditRoles,
    canEditAllRoles,
  } = loaderData;
  const { t } = useTranslation(["user_admin", "capture", "people"]);
  const { formatDate } = useFormatters();
  const fetcher = useFetcher();
  // Every label naming this person takes their form (i18next context).
  const context = pronounContext(u.pronouns);
  // The federation role the checkboxes show: one of none, staff and
  // steward, as `federation_memberships` holds one role per person.
  const [federationRole, shownFederationRole, setFederationRole] =
    useShownValue<FederationRoleChoice>(federation?.role ?? "none");

  const formData = fetcher.formData ?? undefined;
  const savingProfile = isPendingSubmission(
    fetcher.state,
    formData,
    "updateProfile",
  );
  const savingRoles = isPendingSubmission(fetcher.state, formData, "updateRoles");
  const savingStanding = isPendingSubmission(fetcher.state, formData, "setStanding");
  // Any in-flight submission clears the previous result, so a stale
  // error never sits under a retry that is already running.
  const submitting = fetcher.state !== "idle";

  // A role toggle is live only when the caller may assign that flag,
  // is not looking at their own account and is not in an operator
  // session. The tooltip explains which rule holds it shut.
  const lockedFor = (): string | null =>
    isSelf
      ? t("self_role_badge_tooltip")
      : operatorSession
        ? t("error_operator_no_grants")
        : null;
  const roleFieldState = (role: RoleView) => {
    const locked = lockedFor();
    if (locked) return { disabled: true, tooltip: locked };
    if (role.field === null || !editableRoles.includes(role.field)) {
      // Platform roles are a super admin's to grant; every other role,
      // a workspace admin's.
      const platform = role.field === "isSuperAdmin" || role.field === "isUserManager";
      return {
        disabled: true,
        tooltip: t(platform ? "platform_role_tooltip" : "workspace_role_tooltip"),
      };
    }
    return { disabled: false, tooltip: undefined };
  };
  // The federation pair. Steward needs `canGrantSteward`; staff needs
  // `canGrantStaff`, and, while the person is a steward, also
  // `canGrantSteward`, since checking staff then revokes the steward.
  const federationFieldState = (key: RoleView["key"]) => {
    const locked = lockedFor();
    if (locked) return { disabled: true, tooltip: locked };
    if (key === "steward" || federationRole === "steward") {
      if (!federationEditable.steward) {
        return { disabled: true, tooltip: t("steward_grant_tooltip") };
      }
    }
    if (key === "staff" && !federationEditable.staff) {
      return { disabled: true, tooltip: t("staff_grant_tooltip") };
    }
    return { disabled: false, tooltip: undefined };
  };
  const fieldState = (area: UsersArea, role: RoleView) =>
    area === "federation" ? federationFieldState(role.key) : roleFieldState(role);
  const sectionEditable = (area: UsersArea, list: RoleView[]) =>
    list.some((r) => !fieldState(area, r).disabled);
  const federationLive = sectionEditable("federation", roles.federation ?? []);

  const sectionScope = (area: UsersArea) =>
    area === "platform"
      ? t("scope_platform")
      : area === "federation"
        ? federation?.name ?? ""
        : t("scope_workspace");

  const name = u.name || u.email;

  // One access-history entry as a sentence, every role in this person's
  // form. A role flag has its label under `role_<key>`; a project role
  // and a standing under the `people` namespace.
  const roleLabel = (entry: AccessHistoryEntry): string | undefined => {
    if (!("role" in entry)) return undefined;
    if (entry.kind === "project_added" || entry.kind === "project_changed") {
      return entry.role === "lead"
        ? t("people:lead", { context })
        : entry.role === "member"
          ? t("people:standing.none")
          : t(`people:standing.${entry.role}`, { context });
    }
    return t(`role_${entry.role}`, { context });
  };
  const historyLine = (entry: AccessHistoryEntry) =>
    t(`history_${entry.kind}`, {
      role: roleLabel(entry),
      standing: "standing" in entry ? t(`people:standing.${entry.standing}`, { context }) : undefined,
      actor: "actor" in entry ? entry.actor : undefined,
      project: "project" in entry ? entry.project : undefined,
    });

  return (
    <div className="mx-auto max-w-4xl space-y-8 px-8 py-8">
      <div className="space-y-1.5">
        <Link
          to="/admin/users"
          className="font-sans text-sm text-stone-600 hover:underline"
        >
          {t("sidebar:users")}
        </Link>
        <h1 className="font-serif text-3xl font-medium text-indigo">{name}</h1>
        <p className="font-sans text-sm text-stone-600">
          {u.email}
          {" · "}
          {u.lastActiveAt
            ? t("last_active_on", { date: formatDate(u.lastActiveAt) })
            : t("never_active")}
          {" · "}
          {t("joined_on", { date: formatDate(u.createdAt) })}
        </p>
      </div>

      {/* Save feedback — transient on success, persistent on failure.
          One region for the whole page: every form shares one fetcher. */}
      <SaveFeedbackBanner
        source={fetcher.data}
        pending={submitting}
        labels={{
          success: t("common:save.saved"),
          error: t("common:save.failed"),
        }}
      />

      {/* Profile, for those who manage the workspace's users */}
      {canManageUser && (
        <section
          aria-labelledby="section-profile"
          className="space-y-4 rounded-lg border border-stone-200 p-6"
        >
          <h2
            id="section-profile"
            className="font-serif text-xl font-medium text-indigo"
          >
            {t("section_profile")}
          </h2>
          <fetcher.Form method="post" className="space-y-4">
            <input type="hidden" name="_action" value="updateProfile" />
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="user-name"
                  className="font-sans text-sm font-medium text-indigo"
                >
                  {t("name_label")}
                </label>
                <input
                  id="user-name"
                  type="text"
                  name="name"
                  defaultValue={u.name || ""}
                  className="rounded-md border border-stone-200 bg-white px-3 py-2 font-sans text-sm text-indigo focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="user-email"
                  className="font-sans text-sm font-medium text-indigo"
                >
                  {t("email_label")}
                </label>
                <input
                  id="user-email"
                  type="email"
                  name="email"
                  required
                  defaultValue={u.email}
                  className="rounded-md border border-stone-200 bg-white px-3 py-2 font-sans text-sm text-indigo focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                />
              </div>
            </div>
            <PronounsReadOnly pronouns={u.pronouns} />
            <SaveButton
              pending={savingProfile}
              label={t("save_profile")}
              pendingLabel={t("common:save.saving")}
            />
          </fetcher.Form>
        </section>
      )}
      {grantHolder && (
        <section
          aria-labelledby="section-profile"
          className="space-y-4 rounded-lg border border-stone-200 p-6"
        >
          <h2 id="section-profile" className="font-serif text-xl font-medium text-indigo">
            {t("section_profile")}
          </h2>
          <dl className="grid gap-4 font-sans text-sm sm:grid-cols-2">
            <div>
              <dt className="font-medium text-indigo">{t("name_label")}</dt>
              <dd className="mt-1 text-stone-700">{u.name || "\u2014"}</dd>
            </div>
            <div>
              <dt className="font-medium text-indigo">{t("email_label")}</dt>
              <dd className="mt-1 text-stone-700">{u.email}</dd>
            </div>
          </dl>
          <PronounsReadOnly pronouns={u.pronouns} />
        </section>
      )}

      {/* Role edit warnings */}
      {isSelf && (
        <div className="rounded-lg border border-saffron bg-saffron-tint px-4 py-3 font-sans text-sm text-stone-700">
          {t("self_warning")}
        </div>
      )}
      {operatorSession && !isSelf && (
        <div className="rounded-lg border border-stone-200 bg-stone-50 px-4 py-3 font-sans text-sm text-stone-600">
          {t("error_operator_no_grants")}
        </div>
      )}
      {!canEditRoles && canManageUser && !isSelf && !operatorSession && (
        <div className="rounded-lg border border-stone-200 bg-stone-50 px-4 py-3 font-sans text-sm text-stone-600">
          {t("non_superadmin_notice")}
        </div>
      )}
      {canEditRoles && !canEditAllRoles && !isSelf && !operatorSession && (
        <div className="rounded-lg border border-stone-200 bg-stone-50 px-4 py-3 font-sans text-sm text-stone-600">
          {t("tenant_admin_roles_notice")}
        </div>
      )}

      {/* The one form every role checkbox belongs to, wherever its
          section puts it. The federation pair posts one value here, with
          the value the page showed, when the caller may change it. */}
      <fetcher.Form method="post" id={ROLES_FORM_ID} className="hidden">
        <input type="hidden" name="_action" value="updateRoles" />
        {federationLive && (
          <>
            <input type="hidden" name="federationRole" value={federationRole} />
            <input
              type="hidden"
              name="federationRoleShown"
              value={shownFederationRole}
            />
          </>
        )}
      </fetcher.Form>

      {sections.map((area) => {
        const list = roles[area] ?? [];
        return (
          <section
            key={area}
            aria-labelledby={`section-${area}`}
            className="space-y-4 rounded-lg border border-stone-200 p-6"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2
                id={`section-${area}`}
                className="font-serif text-xl font-medium text-indigo"
              >
                {t(`area_${area}`)}
              </h2>
              <span className="font-sans text-xs text-stone-600">
                {sectionScope(area)}
              </span>
            </div>

            <div className="space-y-2">
              {list.map((role) =>
                area === "federation" ? (
                  <RoleCheckbox
                    key={role.key}
                    label={t(`role_${role.key}`, { context })}
                    description={t(`${role.key}_description`)}
                    checked={federationRole === role.key}
                    onChange={(on) =>
                      setFederationRole(
                        on ? (role.key as FederationRoleChoice) : "none",
                      )
                    }
                    {...federationFieldState(role.key)}
                  />
                ) : (
                  <RoleCheckbox
                    key={role.key}
                    label={t(`role_${role.key}`, { context })}
                    description={t(`${role.key}_description`)}
                    name={role.field ?? undefined}
                    checked={role.checked}
                    {...roleFieldState(role)}
                  />
                ),
              )}
            </div>

            {sectionEditable(area, list) && (
              <SaveButton
                form={ROLES_FORM_ID}
                pending={savingRoles}
                label={t("save_roles")}
                pendingLabel={t("common:save.saving")}
              />
            )}

            {area === "cataloguing" && standing && (
              <StandingForm
                key={standingFormKey(u.id, standing.shown)}
                personId={u.id}
                standing={standing}
                pronouns={u.pronouns}
                isSelf={isSelf}
                operatorSession={operatorSession}
                fetcher={fetcher}
                saving={savingStanding}
              />
            )}

            {area === "cataloguing" && !grantHolder && (
              <div className="space-y-2">
                <h3 className="font-sans text-sm font-semibold text-indigo">
                  {t("coordinates", { count: ledProjects.length })}
                </h3>
                {ledProjects.length > 0 && (
                  <div className="space-y-1">
                    <p className="font-sans text-xs text-stone-500">{t("lead_on")}</p>
                    <ul className="flex flex-wrap gap-x-3 gap-y-1">
                      {ledProjects.map((p) => (
                        <li key={p.id}>
                          <Link to={`/projects/${p.id}`} className="font-sans text-sm text-indigo hover:underline">
                            {p.name}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {area === "digitization" && reviewedVolumes && (
              <div className="space-y-3">
                {reviewedVolumes.length === 0 ? (
                  <p className="font-sans text-sm text-stone-500">
                    {t("no_reviewed_volumes")}
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-md border border-stone-200">
                    <table className="w-full min-w-[480px] border-collapse">
                      <thead className="bg-stone-50">
                        <tr className="border-b border-stone-200">
                          <th scope="col" className={TH}>
                            {t("col_volume_reviewed")}
                          </th>
                          <th scope="col" className={TH}>
                            {t("col_status")}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {reviewedVolumes.map((v) => (
                          <tr key={v.volumeId}>
                            <td className="px-4 py-2.5 font-mono text-[13px] text-indigo">
                              {v.referenceCode}
                            </td>
                            <td className="px-4 py-2.5 font-sans text-sm text-stone-600">
                              {v.state ? t(`capture:state.${v.state}`) : "\u2014"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <p className="font-sans text-sm text-stone-600">
                  {t("reviewers_assigned_note")}
                </p>
              </div>
            )}
          </section>
        );
      })}

      {/* Access history */}
      <section
        aria-labelledby="section-history"
        className="space-y-3 rounded-lg border border-stone-200 p-6"
      >
        <h2
          id="section-history"
          className="font-serif text-xl font-medium text-indigo"
        >
          {t("section_access_history")}
        </h2>
        {history.length === 0 ? (
          <p className="font-sans text-sm text-stone-500">{t("history_empty")}</p>
        ) : (
          <ul className="space-y-2">
            {history.map((entry, i) => (
              <li
                key={`${entry.kind}-${i}`}
                className="flex flex-wrap justify-between gap-2 font-sans text-sm text-stone-700"
              >
                <span>{historyLine(entry)}</span>
                <span className="text-stone-600">{formatDate(entry.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// @version v0.12.0
