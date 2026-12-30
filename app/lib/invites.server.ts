/**
 * Project Invite Helpers
 *
 * This module deals with the server-side helpers that resolve a
 * project-level invite request: if the email already maps to a
 * registered user, add them as a project member directly; otherwise
 * create a `projectInvites` row and dispatch the appropriate
 * transactional email.
 *
 * Multi-tenancy: `users.tenant_id` is NOT NULL, so newly-created users
 * from the new-invite path must carry an explicit tenant id at INSERT
 * time. Callers pass the request-boundary tenant via the `tenantId`
 * argument from `context.get(tenantContext).id`, and newly-invited
 * users inherit the tenant of the inviting workspace.
 *
 * Both emails are written in the recipient's saved `users.locale` when
 * they already have an account and have chosen one, else in the
 * inviting workspace's default language, else in the language of the
 * inviter's request (`requestLocale`), else in Spanish
 * (`chooseEmailLocale`). A newly created account has no saved
 * language, so its invitation goes straight to the workspace default.
 *
 * `acceptInvite` refuses an invitation to a project of a workspace
 * whose work system is off, as it refuses a used one.
 *
 * @version v0.12.0
 */

import { eq, and, isNull } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  users,
  projects,
  projectMembers,
  projectInvites,
  tenants,
  DEFAULT_DIGEST_FREQUENCY,
} from "../db/schema";
import {
  sendNewUserInviteEmail,
  sendExistingUserInviteEmail,
} from "./email.server";
import { getAppConfig } from "./config.server";
import {
  chooseEmailLocale,
  workspaceDefaultLocale,
} from "./email-locale.server";
import type { ProjectRole } from "./validation/enums";

type InviterUser = {
  id: string;
  email: string;
  name: string | null;
};

type InviteResult = {
  status: "added" | "invited" | "error";
  error?: string;
};

/**
 * Invites a user to a project by email.
 *
 * - If the email belongs to an existing user who is already a member,
 *   only adds any new roles they don't already have.
 * - If the email belongs to an existing user who is NOT a member,
 *   adds them immediately and sends a notification email.
 * - If the email is unregistered, auto-creates the user account,
 *   creates an invite token, and sends a combined invite+login email.
 */
export async function createInvite(
  db: DrizzleD1Database<any>,
  tenantId: string,
  projectId: string,
  email: string,
  roles: string[],
  invitedByUser: InviterUser,
  origin: string,
  resendApiKey: string,
  env: { APP_NAME?: string; SENDER_EMAIL?: string } = {},
  requestLocale?: string | null
): Promise<InviteResult> {
  const normalizedEmail = email.toLowerCase().trim();

  // Look up the project for its name (used in emails), scoped to the
  // calling tenant so a projectId from another tenant cannot resolve.
  const project = await db
    .select({ name: projects.name })
    .from(projects)
    .where(and(eq(projects.tenantId, tenantId), eq(projects.id, projectId)))
    .get();

  if (!project) {
    return { status: "error", error: "Project not found" };
  }

  // Check if user exists
  let existingUser = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .get();

  const appConfig = getAppConfig(env);
  const inviterName = invitedByUser.name || invitedByUser.email;
  const workspaceLocale = await workspaceDefaultLocale(db, tenantId);

  if (existingUser) {
    // User exists -- check current memberships
    const currentMemberships = await db
      .select()
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.userId, existingUser.id)
        )
      )
      .all();

    await writeInvitedMembership(db, projectId, existingUser.id, roles, Date.now());

    // Send notification email if they weren't already a member
    if (currentMemberships.length === 0) {
      try {
        const projectUrl = `${origin}/projects/${projectId}`;
        await sendExistingUserInviteEmail(
          resendApiKey,
          normalizedEmail,
          inviterName,
          project.name,
          projectUrl,
          appConfig,
          chooseEmailLocale({
            userLocale: existingUser.locale,
            workspaceLocale,
            requestLocale,
          })
        );
      } catch {
        // Email failure is non-blocking
      }
    }

    return { status: "added" };
  }

  // User does not exist -- auto-create account
  const now = Date.now();
  const newUserId = crypto.randomUUID();

  await db.insert(users).values({
    tenantId,
    id: newUserId,
    email: normalizedEmail,
    isAdmin: false,
    digestFrequency: DEFAULT_DIGEST_FREQUENCY,
    createdAt: now,
    updatedAt: now,
  });

  // Create invite token
  const token = crypto.randomUUID();
  const sevenDays = 7 * 24 * 60 * 60 * 1000;

  await db.insert(projectInvites).values({
    id: crypto.randomUUID(),
    projectId,
    email: normalizedEmail,
    roles: JSON.stringify(roles),
    invitedBy: invitedByUser.id,
    token,
    expiresAt: now + sevenDays,
    createdAt: now,
  });

  // Send combined invite + login email
  try {
    const acceptUrl = `${origin}/invite/accept?token=${token}`;
    await sendNewUserInviteEmail(
      resendApiKey,
      normalizedEmail,
      inviterName,
      project.name,
      acceptUrl,
      appConfig,
      chooseEmailLocale({ workspaceLocale, requestLocale })
    );
  } catch {
    // Email failure is non-blocking
  }

  return { status: "invited" };
}

/** Whether the workspace that owns the project has the work system on. */
async function ownerHasWorkSystem(db: DrizzleD1Database<any>, projectId: string): Promise<boolean> {
  const owner = await db
    .select({ workSystemEnabled: tenants.workSystemEnabled })
    .from(projects)
    .innerJoin(tenants, eq(tenants.id, projects.tenantId))
    .where(eq(projects.id, projectId))
    .get();
  return owner?.workSystemEnabled === true;
}

type AcceptResult =
  | { success: true; userId: string; projectId: string }
  | { success: false; error: string };

/**
 * Accepts an invite by token.
 * Validates the token, marks it as accepted, and creates membership rows.
 */
export async function acceptInvite(
  db: DrizzleD1Database<any>,
  token: string
): Promise<AcceptResult> {
  const invite = await db
    .select()
    .from(projectInvites)
    .where(
      and(
        eq(projectInvites.token, token),
        isNull(projectInvites.acceptedAt)
      )
    )
    .get();

  if (!invite) {
    return { success: false, error: "Invalid or already-used invite link." };
  }

  // Check expiry
  if (invite.expiresAt < Date.now()) {
    return { success: false, error: "This invite link has expired." };
  }

  // Project memberships belong to the work system. An invitation issued
  // while it was on is not accepted once the workspace that owns the
  // project has turned it off: it stays unconsumed, and no membership
  // is written.
  if (!(await ownerHasWorkSystem(db, invite.projectId))) {
    return { success: false, error: "Invalid or already-used invite link." };
  }

  // Find the user by email
  const user = await db
    .select()
    .from(users)
    .where(eq(users.email, invite.email))
    .get();

  if (!user) {
    return { success: false, error: "User account not found." };
  }

  // Mark invite as accepted
  await db
    .update(projectInvites)
    .set({ acceptedAt: Date.now() })
    .where(eq(projectInvites.id, invite.id));

  // Parse roles and create membership rows
  const roles: string[] = JSON.parse(invite.roles);
  const now = Date.now();

  await writeInvitedMembership(db, invite.projectId, user.id, roles, now);

  return {
    success: true,
    userId: user.id,
    projectId: invite.projectId,
  };
}

/**
 * The one membership row an invitation gives: `lead` when its roles
 * list `lead`, `member` otherwise. Invitations written before standings
 * replaced project roles list `cataloguer` and `reviewer`; they give a
 * member row.
 */
export function membershipRoleFromInvite(roles: readonly string[]): ProjectRole {
  return roles.includes("lead") ? "lead" : "member";
}

/**
 * Writes the invited person's membership, keyed by project and person so
 * that two invitations accepted at the same time cannot collide on the
 * one-row-per-person index: the insert does nothing when a row exists,
 * and an invitation that names lead then raises that row to lead. A
 * lead is never lowered by an invitation.
 */
async function writeInvitedMembership(
  db: DrizzleD1Database<any>,
  projectId: string,
  userId: string,
  roles: readonly string[],
  now: number,
): Promise<void> {
  const role = membershipRoleFromInvite(roles);
  await db
    .insert(projectMembers)
    .values({ id: crypto.randomUUID(), projectId, userId, role, createdAt: now })
    .onConflictDoNothing({ target: [projectMembers.projectId, projectMembers.userId] });
  if (role === "lead") {
    await db
      .update(projectMembers)
      .set({ role: "lead" })
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)));
  }
}

// @version v0.12.0
