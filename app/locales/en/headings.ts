/**
 * English translations — headings namespace
 *
 * This locale namespace carries the English strings for the page of a
 * heading from a subject index: what the index says of it, the
 * manuscript it cites, the four answers with their fields, the answer
 * given, and why a move is refused.
 *
 * @version v0.12.0
 */
export default {
  proposed: "Type suggested by the index: {{type}}",
  type: {
    topic: "Topic",
    corporate: "Corporate body",
    person: "Person",
    family: "Family",
    place: "Place",
  },
  uncertain: "The suggestion is uncertain",
  filedBy: "From {{name}}",
  filingName: "Filed in the index as:",
  indexSays: "What the index says",
  manuscript: "Manuscript cited",
  noManuscript: "The index cites no manuscript for this heading.",
  manuscriptUnknown: "The index cites {{code}}, but no description in this workspace has that reference code.",
  similar: "Similar records",
  noSimilar: "No record in this workspace has a similar name.",
  mentions: "Descriptions that mention this heading",
  mentionsRelated: "Descriptions that mention related terms",
  noMentions: "No description mentions this heading.",
  answerTitle: "What is this heading?",
  answerGiven: "Answer",
  option: {
    create: "Create a record",
    link: "It already has a record",
    topic: "Keep as a topic",
    not_needed: "Not needed",
  },
  optionHint: {
    create: "A person, family, corporate body or place that has no record yet.",
    link: "Choose the record of that person, family, corporate body or place. The cited manuscript is linked to it.",
    topic: "A subject, not a person, body or place. The form of the name is kept, and no record is created.",
    not_needed: "Nothing should be done with this heading.",
  },
  outside: "Check the outside matches to save with the record",
  confirmNew: "This is a different person, body or place: create a new record anyway",
  chooseRecord: "Record",
  searchEntity: "Search people, families and corporate bodies",
  searchPlace: "Search places",
  chosen: "Chosen: {{name}}",
  citedOptional: "Leave this empty if you do not know which manuscript the index means. No link is made then.",
  citedMissing: "The description of the manuscript cited in this answer no longer exists.",
  citedReplace: "Write the reference code of another description.",
  citedReplaceOrRemove: "Write the reference code of another description, or remove the manuscript.",
  citedRemove: "Remove the manuscript",
  reviewerWhileEditing: "To change the reviewer, cancel your edits to the answer first.",
  topicName: "Form of the name",
  reason: "Why it is not needed",
  required: "Required",
  submit: "Finish the task",
  finishHint: "Your answer is applied when you finish the task.",
  reviewHint: "Someone who administers authorities reviews your answer before it is applied.",
  stewardsHint: "The federation shares its records, so its stewards review each new one before it is created.",
  cancel: "Cancel",
  approveHint: "The answer is applied when you approve it.",
  approveNotYours: "You can send this answer back. Only someone who administers authorities can approve it.",
  editNote: "Why you changed the answer",
  recordMade: "Record created",
  recordLinked: "Record that already exists",
  link: {
    made: "The manuscript was linked to the record.",
    present: "The manuscript was already linked to the record.",
    none: "No manuscript was linked.",
  },
  role: "Role in the manuscript",
  refused: {
    generic: "That could not be done. Reload the page and try again.",
    changed: "Someone else changed this task. Reload the page.",
    not_allowed: "You cannot do this on this task.",
    steward_required: "Only a steward of the federation can review this answer.",
    note_required: "Write a note first.",
    invalid_result: "The answer is incomplete. Check the fields.",
    record_exists: "A record of this type with this name exists already. If it is the same one, choose “It already has a record”.",
    no_code_prefix: "This workspace has no prefix for the codes of new records yet. A Fisqua operator can set it.",
    record_changed: "The record or its links changed after you opened the page. Nothing was saved. Reload the page and try again.",
    subject_not_found: "The manuscript cited cannot be found.",
    evidence_refused: "That role is not one of the approved roles.",
  },
} as const;

// @version v0.12.0
