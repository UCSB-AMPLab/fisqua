/**
 * English translations — threads namespace
 *
 * This locale namespace carries the English strings for comment threads
 * on records: the Comments page of a description, a repository, an
 * entity or a place, the link to it in the record's header, the list of
 * open threads of the workspace, the page of the task made from a
 * thread, and the comments on a task.
 *
 * @version v0.12.0
 */
export default {
  title: "Comments",
  intro: "Discuss this record with the other people who work on it. Comments are never published.",
  openCount_one: "{{count}} open thread",
  openCount_other: "{{count}} open threads",
  startLabel: "Start a thread",
  start: "Start thread",
  replyLabel: "Reply to this thread",
  replyReopens: "A reply reopens the thread.",
  reply: "Reply",
  resolve: "Mark as resolved",
  reopen: "Reopen",
  resolved: "Resolved ({{n}})",
  resolvedBy: "Resolved by {{name}} on {{date}}",
  resolvedOn: "Resolved on {{date}}",
  workspace: "Thread from the {{name}} workspace",
  noOpen: "This record has no open threads.",
  deleteThread: "Delete the whole thread?",
  error: {
    length: "A comment has to be between 1 and 2,000 characters long.",
    gone: "This thread was deleted. Reload the page to see the current ones.",
    forbidden: "You can't change this comment.",
    in_task: "This thread has an open task. The thread is resolved once the task is finished.",
    not_made: "The task was not created. Reload the page: the thread may have been resolved, or already have a task.",
    closed: "This task is closed, so its comments can no longer be added to or changed.",
  },
  turnIntoTask: "Turn into a task",
  leaveInBacklog: "No one yet: leave it in the backlog",
  instruction: "Instruction (optional)",
  instructionHint: "It is added to the thread as a reply.",
  createTask: "Create task",
  taskOpenHint: "The thread is resolved once this task is finished.",
  task: {
    madeBy: "Created by {{name}}",
    reviewer: "Review: {{name}}",
    thread: "Comment thread",
    openThread: "Reply in the thread",
    done: "What was done",
    doneLabel: "Describe what you did",
    finish: "Finish the task",
    finishHint: "The thread is marked as resolved too.",
    reviewHint: "The thread stays open until someone approves your work.",
    approveHint: "The thread is marked as resolved too.",
    withdraw: "Withdraw the task",
    withdrawLabel: "Why you are withdrawing it",
    withdrawHint: "The thread stays open.",
    withdrawnBy: "Withdrawn by {{name}}",
  },
  // The comments on a task.
  onTask: {
    intro: "Discuss this task with the other people who can open it. Comments are never published.",
    label: "Add a comment",
    add: "Add comment",
    none: "This task has no comments.",
    closed: "The task is closed. Its comments can be read, but no more can be added.",
  },
  list: {
    title: "Open threads",
    intro: "Comment threads on records that nobody has marked as resolved yet, with the latest activity first.",
    empty: "There are no open threads.",
    empty_filtered: "There are no open threads on records of this type.",
    type: "Record type:",
    all_types: "All",
    apply: "Filter",
  },
  type: {
    description: "Description",
    repository: "Repository",
    entity: "Entity",
    place: "Place",
  },
  column: {
    record: "Record",
    thread: "Thread",
    author: "Started by",
    replies: "Replies",
    last: "Last activity",
  },
} as const;

// @version v0.12.0
