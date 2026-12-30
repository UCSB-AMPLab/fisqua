/**
 * English translations — promote namespace
 *
 * This locale namespace carries the English strings for the Create
 * descriptions page (the code keeps the name "promote"): a description
 * creation task's bar, the approved-entries table and its
 * reference-code pattern, the reviewer's list of the descriptions to
 * create, the workspace's view of description creation, and the
 * manifests still to be written.
 *
 * @version v0.12.0
 */
export default {
  heading: {
    title: "Create descriptions",
  },
  approved_entries_one: "{{count}} approved entry",
  approved_entries_other: "{{count}} approved entries",
  volume: {
    empty: "No volume has approved entries waiting for their descriptions.",
  },
  table: {
    selectAll: "Select all",
    deselectAll: "Deselect all",
    col: {
      title: "Title",
      pages: "Pages",
      refCode: "Reference code",
      status: "Status",
    },
    children_one: "{{count}} sub-entry",
    children_other: "{{count}} sub-entries",
  },
  refCode: {
    patternLabel: "Reference code pattern",
    prefixPlaceholder: "Prefix (e.g. d)",
    applyPattern: "Apply pattern",
  },
  status: {
    alreadyPromoted: "Description created",
  },
  summary: {
    heading: "Descriptions to create",
  },
  reviewer: "Reviewer: {{name}}",
  approvers: "Approval: records admins and workspace admins",
  reviewFirstLine: "Fisqua creates the descriptions only when a records admin or a workspace admin approves.",
  submitApplies: "Fisqua creates the descriptions and their manifests when you submit.",
  approveLine: "Fisqua creates the descriptions and their manifests when you approve.",
  stageDone: "When every entry of the volume is done, its cataloguing stage reads Descriptions created.",
  parentLabel: "Parent description:",
  colNewCode: "New reference code",
  colFields: "Fields carried over",
  editNoteLabel: "Why you changed the codes",
  entriesChosen_one: "{{count}} entry chosen",
  entriesChosen_other: "{{count}} entries chosen",
  cap: "Up to 200 approved entries of one volume",
  promoteThese: "Create descriptions for these entries",
  manifestsPending_one: "{{count}} description of this volume is still waiting for its manifest.",
  manifestsPending_other: "{{count}} descriptions of this volume are still waiting for their manifests.",
  retryManifests: "Create the missing manifests",
  manifestsPendingWorkspace_one: "{{count}} description of this workspace is still waiting for its manifest.",
  manifestsPendingWorkspace_other: "{{count}} descriptions of this workspace are still waiting for their manifests.",
  pendingReason: {
    no_pages: "No pages to show",
    no_entry: "The entry it came from is gone",
    write_failed: "The last write failed",
    busy: "Fisqua was writing a manifest to the same place; try again to write this one.",
    deferred: "Fisqua writes a limited number of manifests at a time; try again to write this one.",
    code_changed: "The description's code changed; try again to write its manifest under the new code.",
  },
  makeTask: "Make a task",
  workspace: {
    tasks: "Description creation tasks",
    noTasks: "No description creation task is open.",
    volumes: "Volumes with approved entries",
    toWrite: "Manifests to write",
    noneToWrite: "Every manifest has been written.",
  },
  untyped: {
    heading: "Approved entries without a type",
    line: "These entries cannot become descriptions until a type is set on the entry.",
    page: "p. {{page}}",
    reason: "No type set",
  },
  refusedRoles: {
    heading: "Roles no longer approved",
    line: "These entries link people or places with a role the federation no longer approves. Change the role on the entry before the descriptions are created.",
  },
  error: {
    generic:
      "The descriptions could not be created. Try again or contact an administrator.",
    record_changed:
      "An entry or a code changed after the work was submitted. Send the task back so the codes can be checked again.",
    invalid_result:
      "Check the codes: each must be different, unused in this workspace, and made of letters, digits and hyphens.",
    entry_too_large:
      "The entry “{{title}}” has too much text to become one description. Send the task back so the entry can be shortened or taken out of the set.",
    no_pages:
      "The entry “{{title}}” has no pages. Send the task back so the entry can be taken out of the set or its pages corrected.",
    role_refused:
      "The entry “{{title}}” is linked to a person or place with a role that is no longer approved ({{roles}}). Send the task back so the role can be changed on the entry.",
    link_not_visible:
      "The entry “{{title}}” is linked to a person or place that is no longer available in this workspace. A project lead or an admin can remove the link on the entry, where it is shown without its name.",
    approved_elsewhere:
      "Another approval of this task was saved before yours, so yours was not applied. The descriptions were created, and Fisqua could not count how many manifests are waiting to be written.",
    approved_elsewhere_one:
      "Another approval of this task was saved before yours, so yours was not applied. The descriptions were created, and 1 manifest is waiting to be written.",
    approved_elsewhere_other:
      "Another approval of this task was saved before yours, so yours was not applied. The descriptions were created, and {{count}} manifests are waiting to be written.",
    submitted_elsewhere:
      "Another submission of this task was saved before yours, so yours was not applied. The descriptions were created, and Fisqua could not count how many manifests are waiting to be written.",
    submitted_elsewhere_one:
      "Another submission of this task was saved before yours, so yours was not applied. The descriptions were created, and 1 manifest is waiting to be written.",
    submitted_elsewhere_other:
      "Another submission of this task was saved before yours, so yours was not applied. The descriptions were created, and {{count}} manifests are waiting to be written.",
    destination_changed:
      "This workspace's manifests now go to a different place from the one these were made for, so they were not written. Ask the Fisqua team to move them.",
    tenant_destination_unset:
      "Descriptions can't be created: this workspace doesn't have a place to store manifests yet. Contact the Fisqua team to set it up.",
  },
} as const;

// @version v0.12.0
