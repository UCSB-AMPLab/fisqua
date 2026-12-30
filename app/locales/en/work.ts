/**
 * English translations — work namespace
 *
 * This locale namespace carries the English strings for tasks: the name
 * of each kind of task, which the notification digest and the task
 * screens show beside the subject's label; the name of each state a
 * task moves through; what a task card and a list row say; and the
 * pages of the common home: a project's backlog and its new-task
 * dialog, the work board, To review and My work.
 *
 * @version v0.12.0
 */
export default {
  kind: {
    cataloguing: {
      segmentation: "Segmentation",
      description: "Description",
      promotion: "Description creation",
    },
    records: {
      reading: "Reading",
      "name-form": "Name form",
      "follow-up": "Follow-up on a comment",
    },
    authorities: {
      reading: "Reading (authorities)",
      "name-form": "Name form (authorities)",
      "duplicate-pair": "Possible duplicate",
      split: "Split a record",
      proposal: "Record proposal",
      "follow-up": "Follow-up on a comment",
      heading: "Heading from a subject index",
    },
    capture: {
      qc: "Capture QC",
      "page-check": "Page check",
    },
  },
  // Kinds whose names are the same, as the board's filter lists them.
  kindFilter: {
    records: { "follow-up": "Follow-up on a comment (records)" },
    authorities: { "follow-up": "Follow-up on a comment (authorities)" },
  },
  step: {
    createDescriptions: "Create descriptions",
  },
  stage: {
    cataloguing: {
      descriptionsCreated: "Descriptions created",
    },
  },
  state: {
    backlog: "Backlog",
    assigned: "Assigned",
    in_progress: "In progress",
    in_review: "In review",
    sent_back: "Sent back",
    done: "Done",
    withdrawn: "Withdrawn",
  },
  card: {
    entry: "{{type}}, p. {{page}}",
    entry_untyped: "Entry, p. {{page}}",
    review_by: "Review:",
    no_reviewer: "No reviewer named",
    reviewer_pool: "Review: the federation's stewards",
    not_assigned: "Not assigned",
    days_in_state_one: "{{count}} day in this state",
    days_in_state_other: "{{count}} days in this state",
    today: "Today",
  },
  action: {
    take: "Take",
    assign: "Assign",
    open: "Open",
    review: "Review",
  },
  reviewer: {
    change: "Change reviewer",
    anyone: "Anyone who can review it",
    cannot: "{{name}} can no longer review this task. Choose someone else.",
  },
  backlog: {
    title: "Backlog",
    empty: "No task is waiting to be assigned.",
    board_line_one: "{{count}} more task is on the work board.",
    board_line_other: "{{count}} more tasks are on the work board.",
    open_board: "Open the board",
    selected_one: "{{count}} selected",
    selected_other: "{{count}} selected",
    assign_selected_one: "Assign {{count}} task",
    assign_selected_other: "Assign {{count}} tasks",
    select_row: "Select {{label}}",
    select_all: "Select all",
  },
  new: {
    pairs: "Pairs",
    project: "Project",
    stewards: "The federation's stewards",
    stewardsWhy: "These records are shared across the federation, so one of its stewards reviews the work.",
    title: "New task",
    kind: "Kind of task",
    volume: "Volume",
    pick_volume: "Choose a volume",
    no_volumes: "This project has no volume ready for this kind of task.",
    entries: "Entries",
    chosen_one: "{{count}} chosen",
    chosen_other: "{{count}} chosen",
    select_all: "Select all",
    loading: "Loading entries…",
    open_task: "Open task",
    prepare: "Prepare these entries for description",
    prepare_hint: "They are not in description yet. Creating the tasks prepares them first.",
    assign_to: "Assign to",
    leave_in_backlog: "No one yet: leave them in the backlog",
    reviewer: "Reviewer",
    no_reviewer: "No reviewer named",
    no_reviewer_standing: "No one holds the Reviewer standing yet.",
    summary_one: "{{count}} task to create.",
    summary_other: "{{count}} tasks to create.",
    summary_skip_one: "{{count}} entry already has an open task and is skipped.",
    summary_skip_other: "{{count}} entries already have an open task and are skipped.",
    create_one: "Create {{count}} task",
    create_other: "Create {{count}} tasks",
  },
  result: {
    filed_one: "{{count}} task created.",
    filed_other: "{{count}} tasks created.",
    assigned_one: "{{count}} task assigned.",
    assigned_other: "{{count}} tasks assigned.",
    skipped_one: "{{count}} skipped.",
    skipped_other: "{{count}} skipped.",
    not_for_volunteers: "A volunteer cannot be given this kind of task.",
    failed: "That could not be done. Reload the page and try again.",
  },
  board: {
    title: "Work board",
    filter_workspace: "Workspace:",
    all_workspaces: "All workspaces",
    filter_project: "Project:",
    filter_kind: "Kind:",
    filter_person: "Assigned to:",
    all: "All",
    anyone: "Anyone",
    show_closed: "Show closed tasks",
    no_tasks: "No tasks",
    more_one: "{{count}} more",
    more_other: "{{count}} more",
  },
  review: {
    title: "To review",
    named: "For you",
    pool: "Open to anyone with the Reviewer standing, and to the project's Lead",
    none: "Nothing is waiting here.",
  },
  mine: {
    title: "My work",
    to_do: "To do",
    in_progress: "In progress",
    waiting: "Waiting for review",
    nothing_to_do: "Nothing to do right now.",
    nothing_in_progress: "Nothing in progress.",
    nothing_waiting: "Nothing is waiting for review.",
    backlog_line_one: "{{count}} task is waiting in the backlog of {{project}}.",
    backlog_line_other: "{{count}} tasks are waiting in the backlog of {{project}}.",
    open_backlog: "Open the backlog",
    sent_back_by: "Sent back by {{name}}:",
    show_done: "Show done tasks",
    hide_done: "Hide done tasks",
  },
} as const;

// @version v0.12.0
