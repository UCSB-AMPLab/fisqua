/**
 * English translations — dashboard namespace
 *
 * This locale namespace carries the English strings for the
 * authenticated-tree chrome — the primary side-nav (Home, Projects,
 * Members, My assignments, All volumes, Settings, Log out, Admin) and
 * the per-section headings on the dashboard surface, including the stewards' count of preservation copies
 * that need a fixity check (`preservation`).
 *
 * @version v0.12.0
 */
export default {
  nav: {
    home: "Home",
    projects: "Projects",
    members: "Members",
    switch_workspace: "Switch workspace",
    my_assignments: "My assignments",
    all_volumes: "All volumes",
    settings: "Settings",
    log_out: "Log out",
    admin: "Admin",
  },
  greeting: "Welcome, {{name}}",
  role: {
    admin: "Administrator — full access",
    lead_one: "Lead of {{count}} project",
    lead_other: "Lead of {{count}} projects",
    cataloguer_one: "Cataloguer in {{count}} project",
    cataloguer_other: "Cataloguer in {{count}} projects",
    reviewer_one: "Reviewer in {{count}} project",
    reviewer_other: "Reviewer in {{count}} projects",
  },
  stats: {
    descriptions: "Descriptions",
    entities: "Entities",
    places: "Places",
    repositories: "Repositories",
    users: "Users",
  },
  heading: {
    dashboard: "Home",
    recent_activity: "Recent activity",
  },
  member_dashboard: {
    page_title: "My projects",
    empty_messages: "No messages yet. Comments and status updates from your projects will appear here.",
  },
  empty: {
    records_title: "Ready to catalog",
    records_body:
      "Create archival descriptions, manage repositories, or import existing records.",
    go_to_descriptions: "Go to descriptions",
    go_to_imports: "Go to imports",
    no_projects_body: "Create one to get started.",
    no_projects_assigned: "You have no assigned projects",
    no_projects_assigned_body: "Projects appear here when an admin or lead assigns you.",
    no_volumes_title: "No volumes yet",
    no_volumes_body: "Add an IIIF manifest to get started.",
  },
  stat_volumes: "Volumes to segment",
  stat_entries: "Entries to describe",
  stat_messages: "New messages",
  last_login: "Last login: {{date}}",
  announcement_label: "System announcement (visible to all users)",
  set_announcement: "Set announcement",
  clear_announcement: "Clear",
  announcement: {
    dismiss: "Dismiss announcement",
  },
  new_project: "New project",
  manage_users: "Manage users",
  preservation: {
    need_check_one: "{{count}} copy needs a fixity check",
    need_check_other: "{{count}} copies need a fixity check",
    part_overdue_one: "{{count}} overdue",
    part_overdue_other: "{{count}} overdue",
    part_failing_one: "{{count}} failing",
    part_failing_other: "{{count}} failing",
    part_never_checked: "{{count}} never checked",
    part_stale_one: "{{count}} out of date",
    part_stale_other: "{{count}} out of date",
  },
  by: "by {{name}}",
  unnamed: "Unnamed",
  activity: {
    unnamed_user: "Unnamed user",
    last_active: "Last active {{time}}",
    tab_activity: "Recent activity",
    tab_volumes: "Volumes ({{count}})",
    no_activity: "No activity recorded yet.",
    no_volumes: "No volumes assigned yet.",
    event: {
      login: "Logged in",
      volume_opened: "Opened volume",
      status_changed: "Changed status",
      review_submitted: "Submitted review",
      assignment_changed: "Assignment changed",
      status_changed_to: "Changed status to {{to}}",
      volume_opened_detail: "Opened volume: {{name}}",
      assignment_changed_detail: "Assignment changed: {{name}}",
      description_status_changed: "Description status changed",
      description_status_changed_to: "Description status changed to {{to}}",
      description_assignment_changed: "Description assignment changed",
      description_assignment_changed_detail: "Description assignment changed: {{title}}",
      resegmentation_flagged: "Re-segmentation issue reported",
      resegmentation_flagged_detail: "Re-segmentation issue reported on: {{name}}",
      comment_added: "Comment added",
      comment_added_detail: "Comment added on: {{title}}",
      qc_flag_raised: "QC flag raised",
      qc_flag_raised_detail: "QC flag raised on img {{pageLabel}}",
      qc_flag_resolved: "QC flag resolved",
      qc_flag_resolved_detail: "QC flag {{action}} on img {{pageLabel}}",
    },
    just_now: "Just now",
  },
  your_standing: "Your standing: {{standing}}",
  coordinates_one: "You're lead on {{count}} project",
  coordinates_other: "You're lead on {{count}} projects",
} as const;

// @version v0.12.0
