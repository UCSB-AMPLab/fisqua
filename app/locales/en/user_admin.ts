/**
 * English translations — user_admin namespace
 *
 * This locale namespace carries the English strings for the
 * `/admin/users/*` surface: the list's summary line, search, area
 * filter, badge legend and the table of people from the federation;
 * the area names; the role labels and descriptions of the detail
 * page's sections (Platform, Federation, Records management,
 * Authorities, Cataloguing, Digitization, Imports and exports); the
 * project and reviewed-volume tables; the access history; and the
 * notices, tooltips, errors and confirmations of both pages; and the
 * list page's Language section, the workspace's default interface
 * language.
 *
 * @version v0.12.0
 */
export default {
  people_count_one: "{{count}} person in this workspace",
  people_count_other: "{{count}} people in this workspace",
  federation_people_count: "{{number}} from {{federation}}",
  search_label: "Search by name or email",
  search_placeholder: "Name or email",
  area_label: "Area",
  area_all: "All areas",
  area_platform: "Platform",
  area_federation: "Federation",
  area_records: "Records management",
  area_authorities: "Authorities",
  area_cataloguing: "Cataloguing",
  area_digitization: "Digitization",
  area_imports: "Imports and exports",
  legend_area: "Area",
  legend_administers: "administers the area",
  legend_works: "works in the area",
  no_matches: "No one matches this search.",
  col_access: "Access",
  col_last_active: "Last active",
  no_access_yet: "No access yet",
  badge_reader: "Reader",
  federation_heading: "From {{federation}}",
  federation_intro:
    "Members of other workspaces in the federation who work here. Their profiles are managed in their own workspace.",
  col_home_workspace: "Home workspace",
  platform_admin: "Platform admins",
  col_access_here: "Access here",
  federation_role_steward: "Federation steward",
  federation_role_staff: "Federation staff",
  reviews_volumes_one: "reviews {{count}} volume",
  reviews_volumes_other: "reviews {{count}} volumes",
  role_super_admin: "Super admin",
  role_user_manager: "User manager",
  role_steward: "Steward",
  role_staff: "Staff",
  role_workspace_admin: "Workspace admin",
  role_records_admin: "Records admin",
  role_archive_user: "Reader",
  role_authorities_admin: "Authorities admin",
  role_cataloguing_admin: "Cataloguing admin",
  role_cataloguer: "Cataloguer",
  role_digitization_admin: "Digitization admin",
  role_imports_admin: "Imports admin",
  super_admin_description:
    "Full access to all areas, including user management and system settings",
  user_manager_description:
    "Invite users, edit profiles, and assign them to projects",
  steward_description:
    "Granted by a super admin. Runs storage, the media pipeline, and shared authorities for the federation",
  staff_description:
    "Granted by a steward. Works across the federation's workspaces",
  workspace_admin_description:
    "Administer every area of this workspace, its projects, and its users",
  records_admin_description:
    "Manage descriptions, repositories, and vocabularies",
  archive_user_description: "Read-only access to this workspace's published records",
  authorities_admin_description:
    "Manage entities, places, and duplicates",
  cataloguing_admin_description:
    "Manage projects and team members, and give out description creation tasks",
  digitization_admin_description:
    "Manage capture volumes, the scanner, and reviewer assignment",
  imports_admin_description:
    "Run imports into this workspace and download its machine-readable exports",
  scope_platform: "All workspaces",
  scope_workspace: "This workspace",
  last_active_on: "Last active {{date}}",
  never_active: "Never active",
  joined_on: "Joined {{date}}",
  section_profile: "Profile",
  section_access_history: "Access history",
  history_role_granted: "{{role}} granted by {{actor}}",
  history_role_revoked: "{{role}} revoked by {{actor}}",
  history_federation_granted: "Federation {{role}} granted by {{actor}}",
  history_federation_revoked: "Federation {{role}} revoked by {{actor}}",
  history_project_added: "Added to {{project}} as {{role}} by {{actor}}",
  history_project_changed: "Role in {{project}} changed to {{role}} by {{actor}}",
  history_project_removed: "Removed from {{project}} by {{actor}}",
  history_invited: "Invited as {{role}} by {{actor}}",
  history_invited_no_role: "Invited by {{actor}}",
  history_empty: "No changes to this person's access are recorded yet.",
  col_volume_reviewed: "Volume reviewed",
  col_status: "Status",
  no_reviewed_volumes: "Not reviewing any volumes.",
  reviewers_assigned_note: "Reviewers are assigned on the Capture QC screen.",
  self_warning:
    "This is your own account. Role changes are disabled to prevent accidental self-demotion.",
  non_superadmin_notice: "Only a super admin or a workspace admin can change roles.",
  tenant_admin_roles_notice:
    "You can grant the roles for this workspace. Super admin and user manager can only be granted by a super admin.",
  self_role_badge_tooltip: "You cannot change your own roles",
  platform_role_tooltip: "Only a super admin can grant this role",
  workspace_role_tooltip: "Only a workspace admin can grant this role",
  steward_grant_tooltip:
    "Only a super admin of the federation's lead workspace can grant this role",
  staff_grant_tooltip: "Only a federation steward can grant this role",
  invite_role_label: "Initial role",
  invite_role_none: "No role",
  invite_role_hint:
    "Without a role, the new user signs in to an empty dashboard.",
  name_label: "Name",
  email_label: "Email",
  never: "Never",
  save_profile: "Save profile",
  save_roles: "Save roles",
  error_email_required: "Email is required",
  error_email_duplicate: "Another user already has this email",
  error_invalid_request: "Invalid request",
  error_cannot_change_own_roles: "You cannot change your own roles",
  error_role_not_assignable:
    "That request included a role you cannot grant. No roles were changed.",
  error_roles_changed:
    "Someone changed this person's access after you opened the page. Reload the page and try again.",
  error_last_workspace_admin:
    "This workspace needs at least one workspace admin. Make someone else workspace admin first.",
  error_operator_no_grants: "Roles cannot be changed during an operator session.",
  error_forbidden: "Forbidden",
  success_profile_updated: "Profile updated",
  success_roles_updated: "Roles updated",
  language_heading: "Language",
  language_label: "Default interface language",
  language_browser: "Follow the browser",
  language_es: "Spanish",
  language_en: "English",
  language_help:
    "Visitors who have not chosen a language see this workspace in the one selected here. A language chosen with the EN / ES links or saved in a person's own settings takes precedence.",
  language_submit: "Save default language",
  language_saved: "Default language saved.",
  pronouns_label: "Pronouns",
  pronouns_readonly: "Only this person can set their pronouns, in their own settings.",
  standing_field: "Standing in this workspace",
  standing_hint: "Set by a Cataloguing admin. Fisqua records each change in the access history.",
  standing_readonly_tooltip: "Only a Cataloguing admin sets a person's standing.",
  coordinates_one: "Lead on {{count}} project",
  coordinates_other: "Lead on {{count}} projects",
  lead_on: "Lead on",
  history_standing_set: "Standing set to {{standing}} by {{actor}}",
  history_standing_removed: "Standing removed by {{actor}}",
  history_standing_migrated: "Given the {{standing}} standing when standings replaced project roles",
  history_project_added_member: "Added to {{project}} by {{actor}}",
  history_lead_given: "Made lead of {{project}} by {{actor}}",
  history_lead_removed: "Removed as lead of {{project}} by {{actor}}",
  error_standing_changed: "Someone changed this standing while you had the page open.",
  error_volunteers_off: "Volunteers are off in this workspace.",
  error_own_standing: "Nobody sets their own standing.",
} as const;

// @version v0.12.0
