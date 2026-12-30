/**
 * English translations — volume_board namespace
 *
 * This locale namespace carries the English strings for the volume
 * board and a project's Overview: the filters, the columns, the stage
 * each module gives a volume, by module, and what each module warns of.
 *
 * @version v0.12.0
 */
export default {
  title: "Volume board",
  intro: "Each row is a volume. See how far capture, processing, preservation, cataloguing and export have taken it, and what is still open.",
  empty: "There are no volumes for you to see here yet.",
  empty_filtered: "No volume matches these filters.",
  empty_project: "This project has no volumes linked to a description yet.",
  unlinked_one: "{{count}} volume of this project has no description, so it is not in the table.",
  unlinked_other: "{{count}} volumes of this project have no description, so they are not in the table.",
  open_volumes: "Open the project's volumes",
  no_tasks: "No open tasks",
  more_tasks_one: "{{count}} more",
  more_tasks_other: "{{count}} more",
  unlisted_tasks_one: "{{count}} more task is not listed here.",
  unlisted_tasks_other: "{{count}} more tasks are not listed here.",
  filter: {
    text: "Title or code:",
    project: "Project:",
    all_projects: "All",
    held: "With something in:",
    any_module: "Any module",
    tasks: "With open tasks",
    apply: "Filter",
  },
  column: {
    volume: "Volume",
    capture: "Capture",
    processing: "Processing",
    preservation: "Preservation",
    cataloguing: "Cataloguing",
    export: "Export",
    tasks: "Open tasks",
  },
  stage: {
    capture: {
      none: "No delivery",
      delivered: "Received",
      in_qc: "In capture QC",
      retakes_requested: "Retakes requested",
      qc_passed: "Capture QC approved",
      refused: "Delivery refused",
    },
    processing: {
      none: "Not registered",
      received: "Not processed yet",
      processed: "Processed",
      published: "Published",
    },
    preservation: {
      none: "Not registered",
      registered: "Registered",
      preserved: "Preserved",
      unknown: "Copy policy can't be read",
    },
    cataloguing: {
      none: "In no project",
      unstarted: "Not started",
      segmenting: "Being segmented",
      segmented: "Segmentation in review",
      segmentation_approved: "Segmentation approved",
      describing: "Being described",
      described: "Described",
      reviewed: "Descriptions approved",
      promoted: "Descriptions created",
    },
    export: {
      unpublished: "Description not published",
      awaiting_export: "Waiting to be exported",
      exported: "Exported",
    },
  },
  warning: {
    capture: {
      failing: "With a problem",
    },
    processing: {
      failing: "Failed",
      restricted: "Restricted",
    },
    preservation: {
      failing: "A copy failed its check",
      overdue: "Check overdue",
    },
    export: {
      changed: "Changed since export",
    },
  },
} as const;

// @version v0.12.0
