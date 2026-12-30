/**
 * Task kinds — following up a comment thread on a record
 *
 * This module deals with the two kinds of task made from a comment thread
 * (`../../record-threads.server.ts`): `records.follow-up`, on a
 * description or a repository, and `authorities.follow-up`, on an entity
 * or a place. The work is whatever the thread asks for, so the result is
 * a text: what was done.
 *
 *   - A task is filed only from a thread. Its payload is the thread's id,
 *     which is also its origin (`thread`). The thread is open, of the
 *     workspace the task is filed in, on the task's record, and has no
 *     open task already (`startableSql`); the envelope asks again in the
 *     filing's batch.
 *   - An admin of the area files it, with a standing or without, and it
 *     goes to someone who can open the record's page, as does its named
 *     reviewer (`mayDo`): whoever works in the area, never a volunteer.
 *     `followUpPeople` lists them for the Comments page.
 *   - Review follows the envelope's rule. Work on a shared entity or
 *     place goes to the federation's stewards.
 *   - Finishing the task resolves its thread, in the same batch, by the
 *     person who closed it. A withdrawal does nothing to the thread.
 *
 * While the task is open its thread stays open: nobody resolves it by
 * hand or deletes its first comment. A record with an open thread is not
 * deleted, so an open task always has its record.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tenant } from "../../../context";
import { comments, federationMemberships, repositories, users, workspaceStandings } from "../../../db/schema";
import type { HistoryRecordType } from "../../record-history";
import { platformAdminsAtHome } from "../../platform-admin.server";
import { loadRecordReaders } from "../../record-readers.server";
import { COMMENT_MAX } from "../../record-threads";
import { openFollowUpSql, readRecord, TARGET } from "../../record-threads.server";
import { loadEffectiveStandings } from "../../standings";
import { ofTenant } from "../by-id";
import type { TaskKindContract } from "../contract";
import type { Standing } from "../types";
import { labelRecords, volumeOf } from "./query.server";

export type FollowUpArea = "records" | "authorities";

const resultSchema = z.object({ text: z.string().trim().min(1).max(COMMENT_MAX) });
export type FollowUpResult = z.infer<typeof resultSchema>;

export const followUpKindName = (area: FollowUpArea) => `${area}.follow-up`;
export const FOLLOW_UP_KINDS = [followUpKindName("records"), followUpKindName("authorities")] as const;
export const isFollowUpKind = (kind: string): boolean => (FOLLOW_UP_KINDS as readonly string[]).includes(kind);

/** Those of `userIds` who open the area's records in the workspace. */
async function mayOpen(db: DrizzleD1Database<any>, tenant: Pick<Tenant, "id">, area: FollowUpArea, userIds: readonly string[]): Promise<Set<string>> {
  const opens = await loadRecordReaders(db, userIds, [tenant.id]);
  return new Set(userIds.filter((id) => opens(id, tenant.id, area)));
}

/** The people a follow-up can be given to, by name. */
export async function followUpPeople(db: DrizzleD1Database<any>, tenant: Tenant, area: FollowUpArea) {
  // Whoever has a standing: by a row of the workspace's own, from another workspace by a grant, or as a platform admin at home here.
  const candidates = await db
    .select({ id: workspaceStandings.userId })
    .from(workspaceStandings)
    .where(eq(workspaceStandings.tenantId, tenant.id))
    .union(db.select({ id: federationMemberships.userId }).from(federationMemberships).where(eq(federationMemberships.federationId, tenant.federationId)))
    .all();
  const able = [...(await mayOpen(db, tenant, area, [...new Set([...candidates.map((c) => c.id), ...(await platformAdminsAtHome(db, tenant.id))])]))];
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, pronouns: users.pronouns })
    .from(users)
    .where(sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify(able)}))`)
    .orderBy(asc(users.name), asc(users.email))
    .all();
  const standings = await loadEffectiveStandings(db, tenant, able);
  return rows.flatMap((r) => {
    const standing: Standing | null = standings.get(r.id) ?? null;
    return standing === null || standing === "volunteer" ? [] : [{ ...r, standing, lead: false }];
  });
}

function followUpKind(area: FollowUpArea): TaskKindContract<FollowUpResult> {
  const kind = followUpKindName(area);
  const labelKey = `work:kind.${kind}`;
  return {
    kind,
    labelKey,
    module: area,
    requires: area === "authorities" ? ["authorities"] : [],
    subjectTypes: area === "authorities" ? ["entity", "place"] : ["description", "repository"],
    review: "first",
    oneOpenPerSubject: false,
    volunteers: false,
    releaseNote: "required",
    result: resultSchema,

    // Filing administers the area and is no work of the task's, so it asks for no standing.
    mayFile: (actor) => actor.isWorkspaceAdmin || actor.areaAdmin.has(area),

    worksIn: area,
    mayDo: (db, tenant, userIds) => mayOpen(db, tenant, area, userIds),

    async readSubject(db, tenant, ref, context) {
      const type = ref.type as HistoryRecordType;
      const record = await readRecord(db, tenant, type, ref.id);
      if (!record) return null;
      return {
        ref,
        scope: record.tenantId === null ? "federation" : "workspace",
        // Only a filing keeps it.
        volumeDescriptionId: type === "description" && context?.payload !== undefined ? await volumeOf(db, tenant.id, record.id) : null,
        records: [{ type, id: record.id, access: "work" }],
        label: record.code ? `${record.code} · ${record.name}` : record.name,
      };
    },

    startableSql(tenantId, ref, context) {
      const { threadId } = (context?.payload ?? {}) as { threadId?: string };
      const type = ref.type as HistoryRecordType;
      return sql`EXISTS (SELECT 1 FROM ${comments} WHERE ${and(
        eq(comments.id, threadId ?? ""),
        ofTenant(comments.tenantId, tenantId),
        ofTenant(comments[TARGET[type]], ref.id),
        isNull(comments.parentId),
        isNull(comments.resolvedAt),
        isNull(comments.deletedAt),
      )}) AND NOT ${openFollowUpSql(ref.type, ref.id, threadId ?? "")}`;
    },

    async onApply(db, ctx) {
      return [
        db
          .update(comments)
          .set({ resolvedAt: ctx.now, resolvedBy: ctx.actor.userId })
          .where(and(eq(comments.id, ctx.task.originRef ?? ""), isNull(comments.resolvedAt), isNull(comments.deletedAt))),
      ];
    },

    async labelSubjects(db, tenantId, ids) {
      const out = await labelRecords(db, tenantId, ids);
      const rest = ids.filter((id) => !out.has(id));
      if (rest.length === 0) return out;
      const rows = await db
        .select({ id: repositories.id, code: repositories.code, name: repositories.name })
        .from(repositories)
        .where(and(ofTenant(repositories.tenantId, tenantId), sql`${repositories.id} IN (SELECT value FROM json_each(${JSON.stringify(rest)}))`))
        .all();
      for (const r of rows) out.set(r.id, { label: r.code ? `${r.code} · ${r.name}` : r.name });
      return out;
    },

    card: (facts, task) => ({ titleKey: labelKey, params: { label: facts.label }, href: `/tareas/${task.id}` }),
  };
}

export const recordsFollowUpKind = followUpKind("records");
export const authoritiesFollowUpKind = followUpKind("authorities");

// @version v0.12.0
