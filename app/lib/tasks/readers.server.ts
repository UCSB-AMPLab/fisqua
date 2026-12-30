/**
 * Who opens an authority task — for people who are not on the request
 *
 * This module deals with questions about someone else, or about another
 * workspace than the request's: whether a workspace's staff pages admit a
 * person, and whether the page of an authority task there opens for them.
 * A page asks them of the person on the request; a notice that names a
 * task to someone else asks them here, when it is written and again when
 * the digest is built.
 *
 * `loadTaskReader` reads the person as a request of theirs on the
 * workspace would carry them (`actingUserOn`). `staff` is the rule that
 * confines everyone else to the records pages (`memberAccess`): false
 * for someone with no standing, project or role left there. `opens` is
 * the page's own test on a task of the workspace
 * (`mayOpenAuthorityTask`): false for every task when `staff` is, when
 * the workspace has no work system or no authorities, and for a volunteer
 * where volunteers are switched off. A heading that opens to someone only
 * because they may take it is not counted in it, so they are told nothing
 * of it; `opensToTake` says so of one. What the two tests need is read
 * the first time either is asked.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { TaskRow } from "../../db/schema";
import { actingUserOn } from "../acting-user.server";
import { memberAccess } from "../reader.server";
import { hasCapability, withFederationCapabilities } from "../tenant";
import { classifyVolunteer } from "../volunteer.server";
import { loadTaskActor } from "./actor.server";
import { mayOpenAuthorityTask, opensToTake } from "./authority-task-page.server";
import { volunteerSwitchedOff } from "./policy";

export interface TaskReader {
  staff: boolean;
  opens(task: TaskRow): Promise<boolean>;
  opensToTake(task: TaskRow): Promise<boolean>;
}

const NOBODY: TaskReader = { staff: false, opens: async () => false, opensToTake: async () => false };

export async function loadTaskReader(db: DrizzleD1Database<any>, userId: string, tenantId: string): Promise<TaskReader> {
  const acting = await actingUserOn(db, userId, tenantId);
  if (!acting) return NOBODY;
  const { user, grant } = acting;
  if ((await memberAccess(db, acting.tenant, user, { hasGrant: grant !== null, isImpersonating: false })) !== "staff") return NOBODY;

  const read = async () => {
    const tenant = await withFederationCapabilities(db, acting.tenant);
    if (!hasCapability(tenant, "work_system") || !hasCapability(tenant, "authorities")) return null;
    const confined = await classifyVolunteer(db, tenant, user, { hasGrant: grant !== null });
    if (confined && volunteerSwitchedOff(tenant, { standing: "volunteer" })) return null;
    return { tenant, confined, actor: await loadTaskActor(db, tenant, user) };
  };
  let once: ReturnType<typeof read> | undefined;
  const ask = (test: (r: NonNullable<Awaited<ReturnType<typeof read>>>, task: TaskRow) => boolean) => async (task: TaskRow) => {
    const r = await (once ??= read());
    return r !== null && task.tenantId === tenantId && test(r, task);
  };
  return {
    staff: true,
    opens: ask((r, task) => mayOpenAuthorityTask(user, r.actor, r.confined, task)),
    opensToTake: ask((r, task) => opensToTake(r.tenant, r.actor, task)),
  };
}

// @version v0.12.0
