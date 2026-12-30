/**
 * Filing the headings of a subject index
 *
 * This module deals with how a load files a heading as a task
 * (`./kinds/heading.server.ts`). `fileHeadingTask` finds the description
 * of the workspace that has the code the index cites, makes the
 * workspace's project for headings the first time (`STANDING_HEADINGS`,
 * created by the program's own user, whom it gives no work), and files
 * the task in its backlog, with the load's name as its origin. The
 * heading's row and the index's quotations, as comments by the load, are
 * in the filing's batch.
 *
 * A caller that gives the task's `id` may repeat the call: a heading
 * already filed under it in the workspace is answered with `existing`,
 * and nothing is written, also when the two calls run at once. The date of the task is the context's `now`.
 *
 * @version v0.12.0
 */
import { and, eq } from "drizzle-orm";
import { comments, descriptions, headingTasks } from "../../db/schema";
import { evidenceReference } from "../evidence-reference";
import { ensureProgramUser } from "../program-user.server";
import { ensureStandingProject, STANDING_HEADINGS } from "../projects.server";
import { fileTask, type EnvelopeContext, type TaskOutcome } from "./envelope.server";
import { HEADING_KIND, HEADING_SUBJECT, headingKind, headingSchema, readHeadingRow, type HeadingInput } from "./kinds/heading.server";
import { kindAvailable } from "./registry.server";

/** What the index says of a heading, kept as a comment by the load. */
export interface HeadingQuotation {
  text: string;
  quote?: string | null;
  quoteRef?: string | null;
  note?: string | null;
}

export async function fileHeadingTask(
  c: Pick<EnvelopeContext, "db" | "tenant" | "now">,
  input: {
    heading: HeadingInput;
    /** The name of the load, shown as who filed the task and wrote its quotations. */
    load: string;
    id?: string;
    quotations?: readonly HeadingQuotation[];
  },
): Promise<TaskOutcome<{ taskId: string; existing?: true }>> {
  const { db, tenant, now } = c;
  // Asked before anything is written, so a refusal makes no project.
  if (!kindAvailable(tenant, headingKind)) return { ok: false, reason: "kind_unavailable" };
  const parsed = headingSchema.safeParse(input.heading);
  if (!parsed.success) return { ok: false, reason: "invalid_result", detail: parsed.error.issues.map((i) => i.path.join(".")).join(", ") };
  const heading = parsed.data;
  const id = input.id ?? crypto.randomUUID();
  if (input.id && (await readHeadingRow(db, tenant.id, id))) return { ok: true, taskId: id, existing: true };

  const citedRef = evidenceReference(heading.evidenceRef);
  const cited = citedRef
    ? await db.select({ id: descriptions.id }).from(descriptions).where(and(eq(descriptions.tenantId, tenant.id), eq(descriptions.referenceCode, citedRef))).get()
    : undefined;
  const row: typeof headingTasks.$inferInsert = {
    taskId: id,
    tenantId: tenant.id,
    heading: heading.heading,
    proposedType: heading.proposedType,
    proposedName: heading.proposedName ?? heading.heading,
    sortName: heading.sortName ?? null,
    proposedRole: heading.proposedRole ?? null,
    citedRef,
    citedDescriptionId: cited?.id ?? null,
    externalCandidates: JSON.stringify(heading.externalCandidates ?? []),
    uncertain: heading.uncertain ?? false,
    createdAt: now,
  };
  const project = await ensureStandingProject(db, tenant, await ensureProgramUser(db), { mark: STANDING_HEADINGS });
  const filing = fileTask({ db, tenant, now, actor: null }, {
    kind: HEADING_KIND,
    projectId: project.id,
    subject: { type: HEADING_SUBJECT, id },
    origin: { kind: "program", label: input.load },
    id,
    payload: row,
    also: [
      db.insert(headingTasks).values(row),
      ...(input.quotations ?? []).map((q) =>
        db.insert(comments).values({
          id: crypto.randomUUID(),
          tenantId: tenant.id,
          taskId: id,
          authorLabel: input.load,
          text: q.text,
          quote: q.quote ?? null,
          quoteRef: q.quoteRef ?? null,
          note: q.note ?? null,
          createdAt: now,
          updatedAt: now,
        }),
      ),
    ],
  });
  try {
    return await filing;
  } catch (err) {
    // The same heading filed at the same moment: the batch that lost the id wrote nothing.
    const lostId = [err, (err as { cause?: unknown })?.cause].some((e) => /UNIQUE constraint failed/.test(String(e)));
    if (lostId && input.id && (await readHeadingRow(db, tenant.id, id))) return { ok: true, taskId: id, existing: true };
    throw err;
  }
}

// @version v0.12.0
