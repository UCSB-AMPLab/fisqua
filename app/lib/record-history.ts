/**
 * Record History — what an entry of a record's history carries
 *
 * This module deals with the shape of the history of one record
 * (a description, a repository, an entity or a place) as its page shows
 * it. The read that fills it lives in `./record-history.server.ts`; the
 * shape lives here, apart from it, so the page can import it without
 * reaching a server module.
 *
 * An entry is one of five things: a change of the record's own fields
 * (or its creation or deletion), a link added or removed, an operation
 * of the authority ledger (a merge, a split, a separation, a deletion),
 * a task that covers the record, or a comment thread on it, when it was
 * started and when it was resolved. Every entry says when, who did it
 * and who reviewed it. A person with no name on file is null.
 *
 * A record another entry names (`NamedRecord`) has a name only when the
 * reader can open it from their workspace, and a link only when their
 * own areas let them open its page. The same holds for a run's message
 * and link, and for a task's name: a task the reader may not see is null
 * on the change or the operation it caused. A task they see has a link only when its page
 * opens for them, and the note of an entry it caused is null otherwise;
 * a note no task caused can be null too, on a record a federation shares.
 *
 * A field's value (`HistoryValue`) is empty, a yes or no, another record
 * the field points at, several such records, text, or text with records
 * named inside it (`parts`). A value whose content only the database
 * uses is `changed`: the page says that it changed and no more, and both
 * values of that change are `changed`. A change of a list names the items
 * removed and added (`items`), so that nobody has to compare the two
 * whole values, which it carries as well. `cutValue` gives the first part of a
 * long text, for a screen that shows the whole on request.
 *
 * @version v0.12.0
 */
import type { TaskState } from "./tasks/types";

export type HistoryRecordType = "description" | "repository" | "entity" | "place";

/** The part of a record's address that names its type, in the admin pages. */
export const RECORD_PATHS = { description: "descriptions", repository: "repositories", entity: "entities", place: "places" } as const satisfies Record<HistoryRecordType, string>;

export interface NamedRecord {
  name: string | null;
  code: string | null;
  href: string | null;
}

export type HistoryValue =
  | { is: "empty" }
  | { is: "flag"; value: boolean }
  | { is: "record"; record: NamedRecord }
  | { is: "records"; records: NamedRecord[] }
  | { is: "text"; text: string }
  | { is: "parts"; parts: (string | NamedRecord)[] }
  | { is: "changed" };

export interface FieldChange {
  /** The column's name in the code, which is also its key in the locale files. */
  field: string;
  before: HistoryValue;
  after: HistoryValue;
  /** For a field that holds a list and had items before and after: those only one of the two has. */
  items?: { removed: string[]; added: string[] };
}

export interface HistoryRun {
  kind: "import" | "revert" | "ruling" | "ruling-revert" | null;
  message: string | null;
  href: string | null;
}

export interface HistoryTask {
  kindLabelKey: string;
  href: string | null;
}

interface EntryBase {
  id: string;
  /** Unix ms. */
  at: number;
  /** Who did it; for a task, its doer. */
  person: string | null;
  reviewer: string | null;
}

export interface ChangeEntry extends EntryBase {
  type: "change";
  action: "create" | "update" | "delete";
  fields: FieldChange[];
  note: string | null;
  run: HistoryRun | null;
  task: HistoryTask | null;
}

export interface LinkEntry extends EntryBase {
  type: "link";
  action: "link" | "unlink";
  record: NamedRecord;
  /** The stored role, or null for a link between two descriptions. */
  role: string | null;
  note: string | null;
  run: HistoryRun | null;
  task: HistoryTask | null;
}

export interface OperationEntry extends EntryBase {
  type: "operation";
  operation: "merge" | "split" | "delete" | "resolve" | "separate";
  direction: "source" | "target";
  record: NamedRecord;
  reason: string | null;
  movedLinks: number | null;
  droppedLinks: number | null;
  leftBehind: number | null;
  task: HistoryTask | null;
}

export interface TaskEntry extends EntryBase {
  type: "task";
  task: HistoryTask;
  state: TaskState;
  /** The federation's stewards review it, and no one of them is named yet. */
  reviewedByStewards: boolean;
}

/** A comment thread started or resolved. Its text is on the record's Comments page only. */
export interface ThreadEntry extends EntryBase {
  type: "thread";
  action: "start" | "resolve";
  /** The thread, on the record's Comments page. */
  href: string;
}

export type HistoryEntry = ChangeEntry | LinkEntry | OperationEntry | TaskEntry | ThreadEntry;

export interface RecordHistoryPage {
  entries: HistoryEntry[];
  /** The cursor of the entries before these; null when there are none. */
  earlier: string | null;
  /** These are the record's latest entries. */
  latest: boolean;
}

/** The most characters of a value shown before the reader asks for the rest. */
export const VALUE_CUT = 240;

/** The first part of `text`, cut at a space where there is one near the end; null when it is short enough to show whole. */
export function cutValue(text: string): string | null {
  if (text.length <= VALUE_CUT) return null;
  const head = text.slice(0, VALUE_CUT);
  const space = head.lastIndexOf(" ");
  return (space > VALUE_CUT * 0.75 ? head.slice(0, space) : head).trimEnd();
}

// @version v0.12.0
