/**
 * Entry editor access — who may open an entry in the project description editor
 *
 * This module holds the one rule for opening an entry at
 * `/projects/:projectId/describe/:entryId`. The editor's loader applies
 * it, and so does the notification sweep before it links a person to an
 * entry, so a digest never names a page its reader cannot open.
 *
 * The rule, in order:
 *
 *   - the workspace has the work system on;
 *   - the person is a member of the project in the address, or an admin
 *     (`requireProjectRole`);
 *   - a volunteer opens only an entry one of their tasks covers
 *     (`requireVolunteerTaskAccess`), unless they proposed a record from
 *     it (below);
 *   - the project holds the entry's volume, and the person holds a role
 *     in a project that holds it (`requireVolumeRole`);
 *   - then the entry's open description task decides: an admin or a
 *     lead edits, the doer edits while they hold it, and whoever may
 *     review it reviews; with no open task, the doer and the reviewer
 *     of the entry's latest done task read it; and the proposer of an
 *     open or sent-back record proposal citing the entry reads it while
 *     the workspace has authorities on (`canSeeOwnProposalOnEntry`).
 *
 * `editorOpens` and `didDescription` are the last step as pure tests, so
 * a list of tasks can tell which entries open (`tasks/open.server.ts`).
 *
 * Anyone else gets the `Response` the failing check throws (403 or 404).
 * The caller passes a context with the acting person (`userContext`),
 * the workspace (`tenantContext`) and the grant (`grantContext`), as the
 * auth middleware sets them.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { TaskRow } from "../db/schema";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "./tenant";
import { PROJECT_ROLES } from "./validation/enums";
import { heldWorkflowRoles } from "./people";
import { highestProjectRole, requireProjectRole } from "./permissions.server";
import { loadDescriptionEntry } from "./description.server";

/** Whether a person did or reviewed the entry's latest done description task, which they may still read with none open. */
export const didDescription = (done: Pick<TaskRow, "assigneeId" | "reviewerId"> | undefined, userId: string) =>
  done !== undefined && (done.assigneeId === userId || done.reviewerId === userId);

/** Whether the entry's description task, open or done, lets the person open it, whatever proposals they have on it. */
export const editorOpens = (f: { isAdmin: boolean; isLead: boolean; isDoer: boolean; didIt: boolean; accessLevel: "edit" | "review" | "readonly" }) =>
  f.isAdmin || f.isLead || f.isDoer || f.didIt || f.accessLevel !== "readonly";

/** Opens the entry for the context's person, or throws the refusing `Response` (module header). */
export async function requireEntryEditorAccess(
  db: DrizzleD1Database<any>,
  context: { get: (key: any) => any },
  params: { projectId: string; entryId: string },
) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "work_system");

  // Verify project membership
  const memberships = await requireProjectRole(
    db,
    tenant.id,
    user.id,
    params.projectId,
    [...PROJECT_ROLES],
    user.isAdmin
  );

  // The proposer of an open or sent-back proposal citing the entry opens
  // it read-only, to follow, correct and resend the proposal, while they
  // keep a standing and a membership of a project holding the volume
  // (`canSeeOwnProposalOnEntry`, the rule the resend applies).
  let proposerAccess: boolean | null = null;
  const proposerMay = async () => {
    if (proposerAccess === null) {
      const { canSeeOwnProposalOnEntry } = await import("./tasks/member-proposal.server");
      proposerAccess = tenant.authoritiesEnabled ? await canSeeOwnProposalOnEntry(db, tenant, user, params.entryId) : false;
    }
    return proposerAccess;
  };

  // A volunteer opens only an entry one of their tasks covers, checked
  // before the entry, its volume or its pages are read.
  const { requireVolunteerTaskAccess } = await import("./volunteer.server");
  try {
    await requireVolunteerTaskAccess(db, context, [{ type: "entry", id: params.entryId, needed: "read" }]);
  } catch (e) {
    if (!(e instanceof Response) || !(await proposerMay())) throw e;
  }

  // Load entry data
  const { entry, volume, pages, lastPage } = await loadDescriptionEntry(
    db,
    params.entryId
  );

  // Verify the entry's volume is held by this project (a volume can be
  // in several projects).
  const { holdingProjects, requireVolumeRole } = await import("./project-volumes.server");
  const holders = await holdingProjects(db, tenant.id, volume.id);
  if (!holders.some((h) => h.projectId === params.projectId)) {
    throw new Response("Entry does not belong to this project", {
      status: 404,
    });
  }

  // Check description access with the strongest role the user holds in
  // any project that holds the volume. Admins can arrive
  // with no membership rows (requireProjectRole bypass); the view they
  // get is the cataloguer's.
  const { memberships: volumeMemberships } = await requireVolumeRole(
    db,
    tenant,
    user.id,
    volume.id,
    [...PROJECT_ROLES],
    user.isAdmin
  );
  // The workflow roles held: a lead row, and the standing for any
  // membership. A member who holds none reads only, even when assigned,
  // as `api.description.save` refuses their writes; an admin edits.
  const heldRoles = heldWorkflowRoles(volumeMemberships, user.standing);
  const userRole = highestProjectRole(heldRoles) ?? "cataloguer";
  const isLead = heldRoles.includes("lead");

  // Access follows the entry's open description task: an admin or a
  // lead edits, the doer edits while they hold it, and whoever may
  // review it reviews. Anyone else may not open the entry; the doer
  // still reads it while it is in review, and the doer and reviewer of
  // its done task read it once it is approved.
  const { loadSubjectAccess } = await import("./permissions.server");
  const { DESCRIPTION_KIND } = await import("./tasks/kinds/description.server");
  const { accessLevel, actor, task } = await loadSubjectAccess(
    db, tenant, user, DESCRIPTION_KIND, { type: "entry", id: entry.id }, isLead,
  );
  const isDoer = task !== null && task.assigneeId === user.id;
  // With no open task, the doer and the reviewer of the entry's latest
  // done task may still read it (their finished work stays on Home).
  let didIt = false;
  if (!task) {
    const { currentTasksFor } = await import("./tasks/subject-task.server");
    const done = (await currentTasksFor(db, tenant.id, DESCRIPTION_KIND, "entry", [entry.id])).get(entry.id);
    didIt = didDescription(done, user.id);
  }
  if (!editorOpens({ isAdmin: user.isAdmin, isLead, isDoer, didIt, accessLevel }) && !(await proposerMay())) {
    throw new Response("Forbidden", { status: 403 });
  }

  return { entry, volume, pages, lastPage, memberships, volumeMemberships, heldRoles, userRole, isLead, accessLevel, actor, task, isDoer, didIt };
}

// @version v0.12.0
