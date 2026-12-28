/**
 * English translations — decisions namespace
 *
 * This module deals with the English strings for the Duplicates and
 * Proposed terms pages of the Authorities section, for the page of a possible
 * duplicate's task (`pairTask` and the comparison's rows), for the merge
 * and confirmation windows they share, and for the comments on tasks and
 * records.
 *
 * Duplicates takes the chips, the count line and the empty state of its
 * list from the `authorities` namespace.
 *
 * @version v0.12.0
 */
export default {
  // The two pages of the Authorities section
  duplicatesIntro: "Pairs of records that may be of the same person, family, corporate body, or place. Each pair is answered in a task.",
  duplicatesTasksOff: "Tasks are turned off in this workspace, so nobody can answer these pairs for now.",
  vocabularyIntro: "These terms were proposed for the vocabulary and await review. You can approve each one, reject it, or merge it into a term that is already approved.",

  // Duplicates: the filter, and the pairs answered in a closed task
  filterOpen: "Unanswered",
  filterRuled: "Answered",
  countAnswered_one: "{{count}} answered pair on this page",
  countAnswered_other: "{{count}} answered pairs on this page",
  emptyRuledHeading: "No answered pairs yet",
  ruledOn: "Answered on {{date}}",

  // Record types
  typePerson: "Person",
  typeFamily: "Family",
  typeCorporate: "Corporate body",
  typePlace: "Place",

  // The ask panel and the comment thread of a card
  suggestedActionEyebrow: "Suggested action",
  commentsHeading: "Comments",

  // The page of a heading's task
  evidenceSeeAll: "See all in search",
  externalHeading: "External matches",

  // Comment attribution pills: the System pill marks the platform's
  // own comments; humans get their snapshotted role.
  pillSystem: "System",
  quoteSource: "Quoted from this workspace's own catalog",

  // Windows
  cancel: "Cancel",

  errorGeneric: "The ruling did not save.",

  addComment: "Add a comment",

  // Comment affordances: edit is author-only, delete is author-or-admin,
  // and the delete button arms into a second-click confirm instead of
  // opening a dialog — deleting one comment is not a ruling.
  commentEdit: "Edit",
  commentDelete: "Delete",
  commentDeleteArmed: "Delete?",
  commentEdited: "Edited",
  commentSave: "Save",
  commentError: "The comment could not be saved.",
  commentDeleteError: "The comment could not be deleted.",

  rejectReasonLabel: "Reason (optional)",

  // Duplicates
  dupTypeEntities: "Entities",
  dupTypePlaces: "Places",
  dupDismissedNote:
    "Pairs answered as separate records do not return to this list.",

  // Duplicate pair card. The scan asks — it never recommends on
  // identity — so the ask slot uses the judgement eyebrow, not
  // "Suggested action". The load line separates evidence (provenance
  // prose) from consequence (how many descriptions ride on the form).
  askQuestionEyebrow: "The question",
  pairLoad_one: "{{formattedCount}} description names this form",
  pairLoad_other: "{{formattedCount}} descriptions name this form",
  pairLoadNone: "No descriptions attached yet",

  // Vocabulary term card: two panes so the two forms can be read side
  // by side; the load slot carries entity usage, the consequence of a
  // term merge.
  vocabIncomingLabel: "Awaiting review",
  vocabExistingLabel: "Already in the vocabulary",
  vocabLoad_one: "{{formattedCount}} entity uses this form",
  vocabLoad_other: "{{formattedCount}} entities use this form",
  vocabLoadNone: "No entities use this form yet",
  keepOwnTerm: "Keep as its own term",
  mergeIntoExisting: "Merge into existing",

  // Pair collation page
  collationFieldLabel: "Field",

  // Merge confirmation: the direction is chosen HERE, and the fate
  // labels flip with the selection so the outcome for both records is
  // legible before committing. The body never implies undo.
  mergeDirectionLabel: "Which record survives",
  mergeSurvives: "Survives",
  mergeRetired: "Retired",
  mergeModalBody:
    "One record survives and keeps its code. The other is retired — its name form is kept as a variant on the survivor, and every description pointing at it is repointed. This cannot be undone.",
  mergeConfirm: "Merge records",

  // Pair card context and questions. The question names what the two
  // records would have to be for a merge to be right; when the two
  // sides disagree on type, the generic form asks about the record.
  pairContext: "Two records answer to this name",
  pairQuestion_person: "Are these the same person?",
  pairQuestion_family: "Are these the same family?",
  pairQuestion_corporate: "Are these the same corporate body?",
  pairQuestion_place: "Are these the same place?",
  pairQuestion_generic: "Are these the same record?",

  // Direction lines: a statement of mechanical consequence in the
  // card's quietest tone, never a recommendation. The uneven form
  // carries the survivor's code in mono via a <0> span.
  dirEven:
    "Neither record carries descriptions — you choose which code survives.",
  dirUneven_one:
    "Merging would keep <0>{{code}}</0>: {{formattedCount}} description points at it.",
  dirUneven_other:
    "Merging would keep <0>{{code}}</0>: {{formattedCount}} descriptions point at it.",

  // Merge — dialog title and reason placeholders per record type.
  mergeModalTitle: "Merge the two records for {{name}}?",

  // Ruled pair rows
  ruledPairMerged: "Merged — {{code}} survived",
  ruledPairKeptBoth: "Kept both",

  // Pane provenance fallback and pair feedback
  pairProvNone: "No provenance recorded.",

  // The pair task's context rows: the descriptions naming each record, who
  // and what else they name, and where the record came from. Dates
  // arrive formatted; the origin lines state only what is recorded.
  pairRowNamedIn: "Named in",
  pairRowEntities: "Entities in the same descriptions",
  pairRowPlaces: "Places in the same descriptions",
  pairRowOrigin: "Origin",
  pairAsRecorded: "Recorded as “{{name}}”",
  pairMoreDescriptions_one: "and {{formattedCount}} more",
  pairMoreDescriptions_other: "and {{formattedCount}} more",
  pairOriginImport: "Imported by {{user}} on {{date}}, in the run “{{message}}”",
  pairOriginImportOther: "Imported on {{date}}, in a run of another workspace",
  pairOriginFile: "File: {{filename}}",
  pairOriginCreatedBy: "Created by {{user}} on {{date}}",
  pairOriginPipeline: "Created by the automatic entity identification process on {{date}}",
  pairOriginPipelineDecision: "Criterion: {{decision}}",
  pairOriginPipelineMentions_one: "{{formattedCount}} mention in the pipeline’s sources",
  pairOriginPipelineMentions_other: "{{formattedCount}} mentions in the pipeline’s sources",
  pairOriginSplitFrom: "Split from {{name}} by {{user}} on {{date}}",
  pairOriginAbsorbed_one: "{{formattedCount}} record merged into this one",
  pairOriginAbsorbed_other: "{{formattedCount}} records merged into this one",
  pairOriginLegacy: "Earlier identifiers",
  pairOriginRowCreated: "Record created on {{date}}",
  pairOriginNone: "Fisqua has no record of how this record was created.",

  // Vocabulary near-match cards. Provenance is deliberately spare:
  // status is the fact that matters, and the counts carry the load.
  vocabContext: "Subject term awaiting review",
  vocabIncomingProv: "Proposed for the vocabulary; not yet approved.",
  vocabExistingProv: "Approved as a subject term.",
  vocabSuggestedMerge: 'Merge into “{{term}}”',
  vocabDirection: "Merging keeps {{term}} — the approved form.",
  vocabKeepModalTitle: 'Keep “{{term}}” as its own term?',
  vocabKeepModalBody:
    "The term is approved and enters the vocabulary as its own subject form, alongside the existing one.",
  whyOwnTerm: "Why this is its own subject",
  vocabMergeModalTitle: "Merge the two forms of this subject?",
  vocabMergeModalBody:
    "One form survives as the subject term. The other is retired — every entity classified with it is reclassified under the survivor. This cannot be undone.",
  whySameSubject: "Why these are the same subject",

  // Possible duplicates as tasks: the list's selection and task line,
  // and the pair task's page (`pairTask`).
  selectedPairs_one: "{{count}} pair selected",
  selectedPairs_other: "{{count}} pairs selected",
  clearSelection: "Clear selection",
  makeTasks_one: "Make {{count}} task",
  makeTasks_other: "Make {{count}} tasks",
  makeATask: "Make a task",
  openTask: "Open the task",
  pairTask: {
    goneMergedInto: "{{code}} was merged into {{survivor}}.",
    goneMerged: "{{code}} was merged into another record.",
    goneDeleted: "{{code}} was deleted.",
    sourcesWithheld: "The sources are not shown because they may name a record you can't open.",
    madeBy: "Made a task by",
    sectFacts: "Facts that support this pair",
    sectRecords: "The two records",
    sectAnswer: "Your answer",
    outMerge_person: "The same person: merge",
    outMerge_place: "The same place: merge",
    outMerge_generic: "The same record: merge",
    outMergeHelp: "Fisqua keeps one record and moves the other's descriptions to it. For each side, you give a fact and cite a description.",
    outMergeHelpPlace: "Fisqua keeps one record and moves the other's descriptions to it.",
    outApart_person: "Different people: keep both",
    outApart_place: "Different places: keep both",
    outApart_generic: "Different records: keep both",
    outApartHelp: "Fisqua leaves both records as they are and takes the pair off the list.",
    outUnsure: "Can't tell yet",
    outUnsureHelp: "Fisqua keeps the pair on the list. In your note, say what would settle it.",
    survivor: "The record that survives",
    evidence: "Evidence",
    noteLabel: "Note for the reviewer",
    reviewFirst: "Fisqua changes the records only when a steward approves your answer.",
    reviewFirstWorkspace: "Fisqua changes the records only when your answer is approved.",
    proposed: "Proposed answer",
    submittedBy: "Submitted by",
    approveLine: "When you approve, Fisqua merges the two records. You confirm in the merge dialog first.",
    makeSplitTask: "Make a task: split",
    refused_already_merged: "One of the records has been merged since. Send the task back or withdraw it.",
    refused_already_ruled: "Since this task was made, someone answered keep both for this pair in another task. Send the task back or withdraw it.",
    notFound: "pair not found",
    refused_evidence_refused: "The evidence no longer holds: a cited description is no longer linked to its record.",
    refused_link_collision: "The merge would give one description two links to the same person in one role.",
    refused_record_changed: "The records have changed since the answer was given. Send the task back so it can be answered again.",
    refused_not_allowed: "Only an authorities admin, a workspace admin or, for shared records, a steward can approve a merge or a split.",
  },
} as const;

/* @version v0.12.0 */
