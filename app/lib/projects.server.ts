/**
 * Project CRUD Helpers
 *
 * This module deals with the server-side primitives the project
 * surfaces consume: minting short URL-friendly project ids,
 * validating the create/edit form payload, and the membership-aware
 * reads that back the dashboard and the per-project workspace. The
 * 8-character `generateProjectId` replaces the legacy UUID scheme so
 * project URLs stay short — the 62-character alphabet gives ~2.2e14
 * possibilities, well above the platform's collision horizon.
 *
 * `validateProjectForm` is the single gate at the create boundary; it
 * runs trimmed-length checks against the human-facing fields before
 * the route hands the payload to the Drizzle insert, so a malformed
 * submission surfaces as an inline form error rather than a database
 * CHECK failure.
 *
 * The downstream membership-aware helpers join `projects` against
 * `projectMembers` so a caller never sees a project they do not have
 * a role on, regardless of how the loader assembles the request.
 *
 * `activeProjectMemberships` is the one read through which a project
 * membership grants access or status outside the project screens: the
 * signed-in layout's sidebar and the member-access rule. Memberships
 * belong to the work system, so it reads none when the workspace has
 * the work system off, and only the workspace's own projects otherwise.
 *
 * `ensureStandingProject` returns the workspace's standing project for
 * authority work, "Authorities: <workspace>" (or «Autoridades:
 * <workspace>», in the workspace's default language), making it the first time
 * with the creator given as its creator and Lead. The creator may be the
 * program's own user (`PROGRAM_USER_ID`), when the program files the
 * first task there on behalf of someone of another workspace (a
 * member's record proposal): the project then has no Lead, so no person
 * leads a project in a workspace they do not belong to. A caller may
 * name the mark (`authorities` by default; `capture` for the standing
 * project of capture QC tasks, "Capture: <workspace>" or «Captura:
 * <workspace>»; `headings` for the headings of a subject index, "Subject
 * index headings" or «Encabezados del índice de materias»). The project is marked in its settings
 * (`{"standing": "<mark>"}`, `standingMarkOf`, `isStandingProject`), and
 * a unique index on the workspace and the mark (migration 0158; 0170
 * for `headings`) keeps one of each mark per workspace: the insert
 * is a no-op when there is one, so two callers at once end with one
 * project, and the Lead row is written only with the caller's project.
 * The project settings page refuses to rename, archive, restore or
 * delete a standing project (`standingProjectRefusal`).
 *
 * @version v0.12.0
 */

// --- EXTENSION POINT --- add your domain-specific project logic here

import { eq, and, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  projects,
  projectMembers,
} from "../db/schema";
import { PROGRAM_USER_ID } from "./program-user";

/**
 * The person's memberships on projects of this workspace, at most
 * `limit` of them; none when the workspace has the work system off.
 */
export async function activeProjectMemberships(
  db: DrizzleD1Database<any>,
  tenant: { id: string; workSystemEnabled: boolean },
  userId: string,
  limit?: number,
): Promise<{ id: string; projectId: string; role: string }[]> {
  if (!tenant.workSystemEnabled) return [];
  const query = db
    .select({ id: projectMembers.id, projectId: projectMembers.projectId, role: projectMembers.role })
    .from(projectMembers)
    .innerJoin(projects, eq(projectMembers.projectId, projects.id))
    .where(and(eq(projectMembers.userId, userId), eq(projects.tenantId, tenant.id)));
  return limit === undefined ? query.all() : query.limit(limit).all();
}

// 8-char alphanumeric project IDs (URL-friendly; replaces the legacy UUID format).
// Alphabet: 62 chars → 62^8 ≈ 2.2e14 possibilities, ample for the archive's scale.
const PROJECT_ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function generateProjectId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += PROJECT_ID_ALPHABET[bytes[i] % PROJECT_ID_ALPHABET.length];
  }
  return out;
}

/**
 * Schema for project creation form validation.
 */
export function validateProjectForm(data: {
  name: string;
  description: string;
}): { success: true; data: typeof data } | { success: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};

  if (!data.name || data.name.trim().length === 0) {
    errors.name = "Project name is required";
  } else if (data.name.trim().length > 200) {
    errors.name = "Project name must be 200 characters or less";
  }

  if (Object.keys(errors).length > 0) {
    return { success: false, errors };
  }

  return {
    success: true,
    data: {
      name: data.name.trim(),
      description: data.description?.trim() || "",
    },
  };
}

/**
 * Creates a project and adds the creator as a "lead" member.
 *
 * A project is a ROOT of the crowdsourcing tenant tree, so `tenantId`
 * comes from the request-boundary session tenant
 * (`context.get(tenantContext).id`) -- the volume/entry/page writers
 * below inherit their tenant from the project, not the other way round.
 * It is a required parameter (no schema default) so TypeScript forces
 * every caller to supply it.
 */
export async function createProject(
  db: DrizzleD1Database<any>,
  tenantId: string,
  data: { name: string; description: string | null },
  creatorId: string
) {
  const now = Date.now();
  const projectId = generateProjectId();

  const project = {
    id: projectId,
    tenantId,
    name: data.name,
    description: data.description || null,
    createdBy: creatorId,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(projects).values(project);

  // Add creator as lead
  await db.insert(projectMembers).values({
    id: crypto.randomUUID(),
    projectId,
    userId: creatorId,
    role: "lead",
    createdAt: now,
  });

  return project;
}

/**
 * Fetches all projects for a user, with their roles.
 * Admins see all projects OF THE REQUEST TENANT — `tenantId` is
 * `context.get(tenantContext).id`, never `user.tenantId`, so an admin
 * flag earned through a federation grant cannot widen the result set
 * past the tenant currently being served.
 */
export async function getUserProjects(
  db: DrizzleD1Database<any>,
  tenantId: string,
  userId: string,
  isAdmin: boolean
) {
  if (isAdmin) {
    // Admin sees every project of this tenant
    const allProjects = await db
      .select({
        id: projects.id,
        name: projects.name,
        description: projects.description,
        updatedAt: projects.updatedAt,
      })
      .from(projects)
      .where(eq(projects.tenantId, tenantId))
      .all();

    // Get admin's memberships for role display
    const memberships = await db
      .select()
      .from(projectMembers)
      .where(eq(projectMembers.userId, userId))
      .all();

    const membershipMap = new Map<string, string[]>();
    for (const m of memberships) {
      const roles = membershipMap.get(m.projectId) || [];
      roles.push(m.role);
      membershipMap.set(m.projectId, roles);
    }

    return allProjects.map((p) => ({
      ...p,
      roles: membershipMap.get(p.id) || ["admin"],
    }));
  }

  // Regular user -- only projects with membership. A membership join
  // is not a tenant predicate (project_members has no tenant_id), so
  // the tenant filter lands on the projects fetch below.
  const userMemberships = await db
    .select({
      projectId: projectMembers.projectId,
      role: projectMembers.role,
    })
    .from(projectMembers)
    .where(eq(projectMembers.userId, userId))
    .all();

  if (userMemberships.length === 0) {
    return [];
  }

  // Group roles by project
  const roleMap = new Map<string, string[]>();
  for (const m of userMemberships) {
    const roles = roleMap.get(m.projectId) || [];
    roles.push(m.role);
    roleMap.set(m.projectId, roles);
  }

  const projectIds = Array.from(roleMap.keys());

  // Fetch project details
  const userProjects = [];
  for (const projectId of projectIds) {
    const rows = await db
      .select({
        id: projects.id,
        name: projects.name,
        description: projects.description,
        updatedAt: projects.updatedAt,
      })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.tenantId, tenantId)))
      .all();

    if (rows.length > 0) {
      userProjects.push({
        ...rows[0],
        roles: roleMap.get(projectId) || [],
      });
    }
  }

  return userProjects;
}

/**
 * Fetches a single project by ID, scoped to the request tenant.
 *
 * This is the read that decides whether a project "exists" for the
 * `/projects/*` layout and its children, so the tenant predicate has
 * to live here: without it a foreign project id resolves to a row and
 * the 404 that should protect it never fires. `tenantId` is
 * `context.get(tenantContext).id`, never `user.tenantId`.
 */
export async function getProject(
  db: DrizzleD1Database<any>,
  tenantId: string,
  projectId: string
) {
  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      description: projects.description,
      conventions: projects.conventions,
      settings: projects.settings,
      createdBy: projects.createdBy,
      createdAt: projects.createdAt,
      updatedAt: projects.updatedAt,
      archivedAt: projects.archivedAt,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.tenantId, tenantId)))
    .all();

  return rows[0] || null;
}

/** The settings mark of a workspace's standing project for authority work. */
export const STANDING_AUTHORITIES = "authorities";

/** The settings mark of a workspace's standing project for capture QC. */
export const STANDING_CAPTURE = "capture";

/** The mark of the workspace's project for the headings of a subject index. */
export const STANDING_HEADINGS = "headings";

/** The marks a standing project may carry. */
export const STANDING_MARKS = [STANDING_AUTHORITIES, STANDING_CAPTURE, STANDING_HEADINGS] as const;
export type StandingMark = (typeof STANDING_MARKS)[number];

/** The standing mark a project's settings carry, or null when they carry none (or are not JSON). */
export function standingMarkOf(settings: string | null | undefined): StandingMark | null {
  if (!settings) return null;
  try {
    const parsed = JSON.parse(settings);
    const mark = !!parsed && typeof parsed === "object" ? parsed.standing : null;
    return (STANDING_MARKS as readonly unknown[]).includes(mark) ? (mark as StandingMark) : null;
  } catch {
    return null;
  }
}

/** Whether a project's settings mark it as one of the workspace's standing projects. */
export function isStandingProject(settings: string | null | undefined): boolean {
  return standingMarkOf(settings) !== null;
}

/** The settings mark, as the unique indexes of migrations 0158 and 0170 read it. */
const standingMark = (mark: string = STANDING_AUTHORITIES) =>
  sql`CASE WHEN json_valid(${projects.settings}) THEN json_extract(${projects.settings}, '$.standing') END = ${mark}`;

/**
 * The standing project's name, set once when it is made, in the
 * workspace's default language: "Authorities: <workspace>" or "Capture:
 * <workspace>" for English, «Autoridades: <workspace>» or «Captura:
 * <workspace>» for Spanish and for a workspace with no default, whose
 * pages are in Spanish until someone chooses otherwise. The project for
 * headings is "Subject index headings", «Encabezados del índice de materias».
 */
export function standingProjectName(tenant: { name: string; defaultLocale?: string | null }, mark: string = STANDING_AUTHORITIES): string {
  const en = tenant.defaultLocale === "en";
  if (mark === STANDING_CAPTURE) return en ? `Capture: ${tenant.name}` : `Captura: ${tenant.name}`;
  if (mark === STANDING_HEADINGS) return en ? "Subject index headings" : "Encabezados del índice de materias";
  return en ? `Authorities: ${tenant.name}` : `Autoridades: ${tenant.name}`;
}

/** The workspace's standing project for authority work (or of `mark`), or null when none has been made. */
export async function standingProjectOf(db: DrizzleD1Database<any>, tenantId: string, mark: string = STANDING_AUTHORITIES) {
  return (await db.select().from(projects).where(and(eq(projects.tenantId, tenantId), standingMark(mark))).get()) ?? null;
}

/**
 * The workspace's standing project of `opts.mark` (authority work by default), made with
 * `creatorId` as its creator, and as its Lead unless the creator is the
 * program's own user, when the workspace has none (module header).
 */
export async function ensureStandingProject(
  db: DrizzleD1Database<any>,
  tenant: { id: string; name: string; defaultLocale?: string | null },
  creatorId: string,
  opts: { mark?: string } = {},
) {
  const mark = opts.mark ?? STANDING_AUTHORITIES;
  const userId = creatorId;
  const held = await standingProjectOf(db, tenant.id, mark);
  if (held) return held;
  const now = Date.now();
  const id = generateProjectId();
  await db.batch([
    // The unique index refuses a second; the insert is then a no-op.
    db
      .insert(projects)
      .values({
        id,
        tenantId: tenant.id,
        name: standingProjectName(tenant, mark),
        description: null,
        settings: JSON.stringify({ standing: mark }),
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing(),
    // The program's own user leads nothing.
    db.insert(projectMembers).select(
      sql`SELECT ${crypto.randomUUID()}, ${id}, ${userId}, 'lead', ${now} WHERE ${userId} <> ${PROGRAM_USER_ID} AND EXISTS (SELECT 1 FROM ${projects} WHERE ${projects.id} = ${id})`,
    ),
  ]);
  return (await standingProjectOf(db, tenant.id, mark))!;
}

/**
 * Why a change to a project is refused because it is the workspace's
 * standing project: a rename, an archive, a restore or a delete. Null
 * when the change is allowed.
 */
export function standingProjectRefusal(
  project: { name: string; settings: string | null },
  change: { intent: string; name?: string | null },
): "standing_project" | null {
  if (!isStandingProject(project.settings)) return null;
  if (change.intent === "archiveProject" || change.intent === "restoreProject" || change.intent === "deleteProject") return "standing_project";
  if (change.intent === "updateSettings" && change.name != null && change.name !== project.name) return "standing_project";
  return null;
}

// @version v0.12.0
