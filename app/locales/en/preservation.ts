/**
 * English translations — preservation namespace
 *
 * This locale namespace carries the English strings of the read-only
 * preservation pages: the federation's page (its introduction, the
 * summary strip, the copy policy box, the filters and the list of OCFL
 * objects grouped by collection), the page of one object (its facts, its
 * versions, its copies with their fixity status and next check, and its
 * history), and the labels of the registry's statuses, results, copy
 * roles, copy states, location types, check methods and event kinds.
 * Version messages, the inventory's user name, OCFL ids, locators,
 * workspace slugs and unit kinds are stored data and are shown as
 * stored, untranslated. The dashboard card lives in the dashboard
 * namespace and the sidebar item in the sidebar namespace.
 *
 * @version v0.11.0
 */
export default {
  federation: {
    title: "Preservation",
    intro:
      "Preservation keeps the masters of every digitized volume safe for the long term, independent of the catalogue and the website. Fisqua stores each volume as an object in a standard layout called OCFL (Oxford Common File Layout), so the files can be read and checked without Fisqua: every object is a plain folder with its files, a list of them, and a checksum for each. Copies of each object are kept in more than one place, and each copy is checked on a schedule to prove its files have not changed. On this page you see every object, its copies, and when each copy was last checked.",
    federation: "Federation",
    empty_title: "No objects are registered yet",
    empty_body: "When you register objects from the command line, or Fisqua preserves a new volume, you find them here.",
    policy_error:
      "This federation's copy policy could not be read, so Fisqua cannot show the status of its copies. Whoever manages the federation's settings can correct the stored policy.",
  },
  summary: {
    objects_one: "{{count}} object",
    objects_other: "{{count}} objects",
    versions_one: "{{count}} version",
    versions_other: "{{count}} versions",
    copies_one: "{{count}} copy",
    copies_other: "{{count}} copies",
    withdrawn_one: "{{count}} withdrawn",
    withdrawn_other: "{{count}} withdrawn",
    below_policy_one: "{{count}} object below the copy policy",
    below_policy_other: "{{count}} objects below the copy policy",
    by_status: "Copies by fixity status",
  },
  policy: {
    heading: "Copy policy",
    copies: "{{copies}} copies, in at least {{types}} kinds of location",
    cadence_canonical: "Canonical copies: a check every {{days}} days",
    cadence_offsite: "Offsite copies: a check every {{days}} days",
    cadence_local: "Local copies: a check every {{days}} days",
    cadence_offline_none: "Offline copies: no check scheduled",
    cadence_location: "Copies in {{location}}: a check every {{days}} days",
    default: "The federation has not set its own policy, so Fisqua applies the defaults.",
  },
  filter: {
    collection: "Collection",
    workspace: "Workspace",
    fixity: "Fixity",
    fixity_any: "Fixity of any copy",
    fixity_needs_check: "Needs a check",
    location: "Location",
    policy: "Copy policy",
    policy_below: "Below policy",
    policy_met: "Meets policy",
    description: "Description",
    linked: "Linked",
    unlinked: "No description",
    any: "Any",
  },
  list: {
    showing: "{{from}}–{{to}} of {{count}}",
    copies_of: "{{count}} of {{min}}",
    no_description: "No description",
    below_policy: "Below policy",
    matching_copy: "Copy in that state",
    empty_filter: "No object matches these filters.",
  },
  col: {
    object: "Object",
    description: "Description",
    head: "Head",
    files: "Files",
    size: "Size",
    copies: "Copies",
    version: "Version",
    created: "Created",
    message: "Message",
    created_by: "Created by",
    location: "Location",
    role: "Role",
    state: "State",
    head_seen: "Version verified",
    last_check: "Last check",
    method: "Method",
    scope: "Scope",
    next_check: "Next check",
    fixity: "Fixity",
    when: "When",
    event: "Event",
    copy: "Copy",
    result: "Result",
    origin: "Origin",
    by: "By",
  },
  below: {
    reason_copies: "{{count}} of {{min}} copies",
    reason_types: "{{count}} of {{min}} kinds of location",
  },
  status: {
    ok: "Verified",
    due: "Check due",
    overdue: "Overdue",
    never_checked: "Never checked",
    failing: "Failing",
    stale: "Out of date",
    precedence:
      "When more than one applies, Fisqua shows the first of these: out of date, failing, never checked, then the copy's schedule.",
  },
  status_help: {
    ok: "Passed on {{date}}. The next check is due on {{due}}.",
    ok_unscheduled: "Passed on {{date}}. No check of this copy is scheduled under the policy.",
    due: "Passed on {{date}}. A check has been due since {{due}}.",
    overdue: "Passed on {{date}}. A check has been due since {{due}}, for more than {{days}} days.",
    never_checked: "No fixity check of this copy is recorded. A check is due now.",
    failing: "The latest check, on {{date}}, did not pass ({{result}}).",
    stale:
      "This copy was last verified at v{{seen}}, and the object is now at v{{head}}. Earlier checks do not cover the new version.",
  },
  status_why: {
    never_checked: "No check of this copy has run yet, so its files are not yet proven.",
    failing: "The last check found a file missing or changed. The other copies can be used to restore it.",
    stale: "This copy does not yet hold the object's newest version.",
  },
  result: {
    pass: "Passed",
    fail: "Failed",
    partial: "Partial",
  },
  location: {
    b2: "Backblaze B2",
    dropbox: "Dropbox",
    nas: "NAS",
    glacier: "Glacier",
    ucsb_storage: "UCSB storage",
    physical_media: "Physical media",
    other: "Other",
  },
  role: {
    canonical: "Canonical",
    offsite: "Offsite",
    local: "Local",
    offline: "Offline",
  },
  copy_state: {
    present: "Present",
    missing: "Missing",
    retired: "Retired",
  },
  object_state: {
    active: "Active",
    withdrawn: "Withdrawn",
  },
  object: {
    back: "Back to preservation",
    eyebrow: "Preservation · Object",
    ocfl_id: "OCFL id",
    reference_code: "Reference code",
    open_description: "Open the description",
    unlinked: "No catalogue description is linked to this object.",
    unlinked_why:
      "This object holds material that came in a delivery without a catalogue record of its own. It is preserved in full while the records are made; once a record exists, Fisqua links the object to it.",
    workspace: "Workspace",
    unit_kind: "Unit kind",
    head_version: "Head version",
    digest: "Digest algorithm",
    inventory: "Inventory SHA-256",
    state: "State",
    withdrawn_banner: "This object was withdrawn from preservation on {{date}}. Its versions, copies and history are kept.",
  },
  versions: {
    heading: "Versions",
    intro:
      "A version is one capture round. A rescan or a correction is added as a new version; an earlier version is never changed. The first version is the capture as delivered, and each later one holds only the files that are new or different. That way you can always tell what was captured when, and nothing already preserved can be altered by mistake.",
    counts_note: "Files and size are of everything the object holds at that version, not only what was added in it.",
    as_stored: "Messages are shown as the inventory stores them.",
  },
  copies: {
    heading: "Copies",
    intro:
      "Each copy is a complete, identical copy of the object, kept in a different place, such as a cloud storage service, a shared drive or a server on site. Keeping copies in different kinds of storage means that a fault, a mistaken deletion or a closed account in one place does not lose the material. The copy policy says how many copies each object needs and in how many kinds of place. This federation keeps copies in: {{locations}}.",
    fixity_intro:
      "A fixity check reads every file of a copy and compares its checksum with the one recorded when the file was preserved. A match proves the file is exactly as it was captured. Files can change silently through disk faults or failed transfers, so each copy is checked again at a set interval, and a copy whose check is overdue or has failed needs attention.",
    head_seen_none: "None yet",
    never: "Never",
    due_now: "Now",
    not_scheduled: "Not scheduled",
    after_update: "Once the copy is up to date",
    object_lock: "Object Lock",
    lock_none: "None",
    lock_compliance: "Compliance mode, until {{date}}",
    below_policy: "Below the copy policy: {{copies}} of {{min}} copies, {{types}} of {{minTypes}} kinds of location.",
    stale_not_counted: "An out-of-date copy is not counted toward the policy.",
  },
  method: {
    ocfl_validate: "OCFL validation against the inventory",
    bagit_full: "Full BagIt validation",
    manifest_compare: "Comparison with the manifest",
    payload_oxum: "Payload-Oxum",
    rclone_check: "rclone check",
    md5_crosscheck: "MD5 cross-check",
  },
  scope: {
    full: "Every file of every version",
    head_version: "This version's files; earlier versions by presence and size",
  },
  history: {
    heading: "History",
    intro: "Fisqua adds entries to this history and never changes or removes one.",
    source: "Source: {{source}}",
    recorded: "Recorded on {{date}}",
  },
  event: {
    object_registered: "Registered",
    version_added: "Version added",
    copy_added: "Copy added",
    copy_missing: "Copy missing",
    copy_retired: "Copy retired",
    fixity_check: "Fixity check",
    object_withdrawn: "Withdrawn",
  },
  origin: {
    run: "In Fisqua",
    imported: "Imported from records",
    operator: "Entered by hand",
  },
} as const;

// @version v0.11.0
