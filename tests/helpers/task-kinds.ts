/**
 * Test helper — fixture kinds of task
 *
 * This module deals with two kinds of task that exist only for the
 * envelope's tests. Neither is registered in `TASK_KINDS`; the tests
 * build their own registry from them.
 *
 *   - `fixtureKind` (`records.fixture-note`): a review-first kind on a
 *     description. Its result is `{ text }`; applying it writes the text
 *     to the description's `scope_content`, with a `changelog` `update`
 *     row spread from `journalFor(ctx.journal)`, so the row names the
 *     task, the doer and the approver. `readSubject` reads the
 *     description in the tenant, with scope `"workspace"` unless told
 *     otherwise, and covers the description with `work` access.
 *   - `fixtureAfterKind` (`records.fixture-check`): a review-after kind
 *     on a description whose `isDone` reads a flag the test sets with
 *     `setFixtureDone`.
 *
 * Both take overrides, so a test can change the scope, the hooks or the
 * flags of the contract. Both name `FIXTURE_LABEL_KEY` as their label
 * key, an existing key that reads in English and Spanish, so a test can
 * read the kind's name through the translator.
 *
 * @version v0.12.0
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { descriptions } from "../../app/db/schema";
import type { TaskKindContract, ReviewScope } from "../../app/lib/tasks/contract";
import { composeJournalEntry, journalFor } from "../../app/lib/stewardship.server";

type Note = { text: string };

export const FIXTURE_LABEL_KEY = "work:kind.cataloguing.segmentation";

export function fixtureKind(over: Partial<TaskKindContract<Note>> & { scope?: ReviewScope } = {}): TaskKindContract<Note> {
  const { scope = "workspace", ...rest } = over;
  return {
    kind: "records.fixture-note",
    labelKey: FIXTURE_LABEL_KEY,
    module: "records",
    requires: [],
    subjectTypes: ["description"],
    review: "first",
    oneOpenPerSubject: true,
    volunteers: true,
    result: z.object({ text: z.string().min(1) }),
    async readSubject(db, tenant, ref) {
      const row = await db
        .select({ id: descriptions.id, title: descriptions.title })
        .from(descriptions)
        .where(and(eq(descriptions.id, ref.id), eq(descriptions.tenantId, tenant.id)))
        .get();
      if (!row) return null;
      return { ref, scope, volumeDescriptionId: null, records: [{ type: "description", id: row.id, access: "work" }], label: row.title };
    },
    async onApply(db, ctx) {
      const before = await db.select({ scopeContent: descriptions.scopeContent }).from(descriptions).where(eq(descriptions.id, ctx.task.subjectId)).get();
      return [
        db.update(descriptions).set({ scopeContent: ctx.result!.text, updatedAt: ctx.now }).where(eq(descriptions.id, ctx.task.subjectId)),
        composeJournalEntry(db, {
          recordId: ctx.task.subjectId,
          recordType: "description",
          kind: "update",
          diff: { scopeContent: { old: before?.scopeContent ?? null, new: ctx.result!.text } },
          ...journalFor(ctx.journal),
        }),
      ];
    },
    card(facts) {
      return { titleKey: "tasks.fixture", params: { label: facts.label }, href: null };
    },
    ...rest,
  };
}

const done = new Set<string>();

/** Marks a subject of `fixtureAfterKind` done or not done. */
export function setFixtureDone(subjectId: string, value: boolean): void {
  if (value) done.add(subjectId);
  else done.delete(subjectId);
}

export function fixtureAfterKind(over: Partial<TaskKindContract<null>> & { scope?: ReviewScope } = {}): TaskKindContract<null> {
  const base = fixtureKind({ scope: over.scope });
  const { scope: _scope, ...rest } = over;
  return {
    kind: "records.fixture-check",
    labelKey: FIXTURE_LABEL_KEY,
    module: "records",
    requires: [],
    subjectTypes: ["description"],
    review: "after",
    oneOpenPerSubject: true,
    volunteers: true,
    result: null,
    readSubject: base.readSubject,
    async isDone(_db, _tenant, ref) {
      return done.has(ref.id);
    },
    async onApply() {
      return [];
    },
    card: base.card as TaskKindContract<null>["card"],
    ...rest,
  };
}

// @version v0.12.0
