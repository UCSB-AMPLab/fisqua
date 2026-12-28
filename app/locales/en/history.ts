/**
 * English translations — history namespace
 *
 * This locale namespace carries the English strings for the history
 * of a record: the page and its paging, what each entry says was done,
 * the people and the import or task behind it, and a field's old and
 * new value. The wording of merges, splits and separations is in the
 * authorities namespace.
 *
 * @version v0.12.0
 */
export default {
  title: "History",
  backToRecord: "Back to the record",
  backToLatest: "Back to the latest",
  showEarlier: "Show earlier",
  empty: "This record has nothing in its history yet.",
  noEarlier: "There is nothing earlier in this record's history.",
  create: "Record created",
  update: "Record edited",
  delete: "Record deleted",
  link: "Link added: {{name}}",
  unlink: "Link removed: {{name}}",
  role: "Role: {{role}}",
  task: "Task: {{kind}}",
  threadStart: "Comment thread started",
  threadResolve: "Comment thread resolved",
  filed: "Filed on",
  assignedTo: "Assigned to {{name}}",
  unassigned: "Not assigned",
  reviewer: "Reviewer: {{name}}",
  reviewedBy: "Reviewed by {{name}}",
  import: "Import: {{message}}",
  reversal: "Reversal of an import: {{message}}",
  byImport: "Changed by an import",
  byReversal: "Changed when an import was reverted",
  ruling: "Approved name form applied: {{message}}",
  rulingReversal: "Reversal of an applied name form: {{message}}",
  byRuling: "Changed when an approved name form was applied",
  byRulingReversal: "Changed when an applied name form was reverted",
  before: "Before",
  after: "After",
  removed: "Removed",
  added: "Added",
  emptyValue: "Empty",
  changedValue: "The value changed. It is not shown here.",
  showWhole: "Show the whole value",
  showLess: "Show less",
  unknownRecord: "a record you can't open",
} as const;

// @version v0.12.0
