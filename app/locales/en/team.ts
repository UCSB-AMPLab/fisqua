/**
 * English translations — team namespace
 *
 * This locale namespace carries the English strings for the
 * collaborative-cataloguing team page — the cross-project member
 * table, the project-assignment dialog, the Set standing popover, the
 * standings legend's counts, and the load indicators that surface
 * active volumes and entries per person.
 *
 * @version v0.12.0
 */
export default {
  title: "Team",
  name: "Name",
  email: "Email",
  projects: "Projects",
  active_volumes: "Active volumes",
  active_entries: "Active entries",
  idle: "No active assignments",
  assign_to_project: "Assign to project",
  select_project: "Select project",
  assign: "Assign",
  cancel: "Cancel",
  remove_from_project: "Remove",
  confirm_remove: "Remove {{name}} from {{project}}?",
  error_user_not_found: "User not found",
  error_project_not_found: "Project not found",
  error_already_member: "User is already a member of this project",
  error_membership_not_found: "Membership not found",
  success_assigned: "User assigned to project",
  success_removed: "User removed from project",
  set_standing: "Set standing",
  set_standing_title: "Standing of {{name}}",
  save_standing: "Save standing",
  standing_audited: "Fisqua records the change in this person's access history.",
  standing_count_one: "{{count}} person",
  standing_count_other: "{{count}} people",
  empty_reviewer: "No one has the Reviewer standing yet.",
  empty_volunteer: "No one has the Volunteer standing yet.",
  success_standing_saved: "Standing saved",
} as const;

// @version v0.12.0
