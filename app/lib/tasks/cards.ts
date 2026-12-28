/**
 * Task envelope — what a task card carries
 *
 * This module deals with the shape of one task as the common home shows
 * it on a card or in a list row: the work board, a project's
 * Pendientes, To review and My work. The reads that fill it live in
 * `./board.server.ts`; the shape lives here, apart from them, so the
 * screens can import it without reaching a server module.
 *
 * A card carries the task's own fields the screens act on (its id,
 * state and write id, for a move), the workspace it belongs to, the i18n
 * key of its kind's name, the record's label (a volume's name; an
 * entry's title, else its type and first page), the name and code of
 * the volume it covers, its project, its doer and its reviewer (a person; `"pool"`
 * when the federation's stewards review it; null when no one is named),
 * the whole days it has spent in its current state, and the link to its
 * subject, on the task's own workspace. A capture QC review also carries
 * whether it is a first or a retake review with its openings decided
 * (`capture`), and whether the card shows the advice to keep the volume
 * at hand (`adviceLine`).
 *
 * `ReviewerChange` is what the control "Change reviewer" shows on a task
 * that waits for review (`./reviewer-change.server.ts`).
 *
 * `peopleFor` narrows the people a screen offers to those who can open
 * the kinds of task selected.
 *
 * `REQUEST_PART` is the most subjects or tasks a screen sends in one
 * request, and `inParts` splits a longer selection into such parts;
 * `freshAnswer` says when the answer to a part has come back.
 *
 * @version v0.12.0
 */

import type { TaskRow } from "../../db/schema";

export interface PersonRef {
  id: string;
  name: string | null;
  email: string;
  pronouns: "she" | "he" | "they" | null;
}

export interface TaskCardRow {
  task: Pick<
    TaskRow,
    "id" | "tenantId" | "projectId" | "kind" | "subjectType" | "subjectId" | "state" | "assigneeId" | "reviewerId" | "reviewerPool" | "writeId" | "closedAt"
  >;
  workspace: { id: string; slug: string; name: string };
  kindLabelKey: string;
  /** `hidden`: the reader cannot open the record, so the card says that in place of a name. */
  record: { label: string | null; type: string | null; page: number | null; hidden?: true };
  volumeCode: string | null;
  volumeName: string | null;
  volumeId: string | null;
  projectName: string | null;
  assignee: PersonRef | null;
  reviewer: PersonRef | "pool" | null;
  daysInState: number;
  href: string | null;
  /** A capture QC review: first or retake, and its openings decided of those it covers. */
  capture?: { pass: "first" | "retake"; decided: number; total: number } | null;
  /** The advice line under the title, for a first capture QC review whose set is not sent. */
  adviceLine?: boolean;
}

/** What "Change reviewer" shows on a task that waits for review. */
export interface ReviewerChange {
  taskId: string;
  kind: string;
  writeId: string;
  /** The person named to review it; null when anyone who can may. */
  name: string | null;
  /** The person named can no longer review it. */
  cannot: boolean;
}

/** The most subjects or tasks a screen sends in one request; the server takes no more. */
export const REQUEST_PART = 50;

/** `ids` in parts of at most `size`, in order. */
export function inParts<T>(ids: readonly T[], size: number = REQUEST_PART): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/**
 * The answer to a part a screen sent through a fetcher, once it is back
 * and not yet `taken`; null while the part is out ("submitting", when
 * the fetcher still holds the previous answer) or before any answer.
 * The answer is taken while React Router reads the page's data again
 * ("loading"), so a screen goes on without waiting for that read.
 */
export function freshAnswer<T>(state: "idle" | "submitting" | "loading", data: T | undefined, taken: T | undefined): T | null {
  if (state === "submitting" || data === undefined || data === taken) return null;
  return data;
}

/**
 * Those of `people` who can be given, or can review, tasks of all the
 * `kinds` selected. `openTo` lists, by kind, the ids of those who can;
 * a kind without a list is open to all.
 */
export function peopleFor<P extends { id: string }>(people: readonly P[], kinds: Iterable<string>, openTo: Readonly<Record<string, readonly string[]>>): P[] {
  const lists = [...new Set(kinds)].flatMap((k) => (openTo[k] ? [openTo[k]] : []));
  return people.filter((p) => lists.every((ids) => ids.includes(p.id)));
}

/** The name a screen shows for a person: their name, else their email. */
export function personName(p: Pick<PersonRef, "name" | "email">): string {
  return p.name?.trim() || p.email;
}

// @version v0.12.0
