/**
 * English translations — descriptions namespace (admin)
 *
 * This locale namespace deals with the admin-side labels for the
 * standard-aware description form.
 * Single namespace with per-standard overrides as sibling literal-string
 * keys; column-name keys; sections are i18n-keyed too. The flat
 * `field_X` / `section_X` keys from v0.3 normalise to nested
 * `fields.<columnName>` / `sections.<id>` keys, with per-standard
 * overrides as sibling literal-string keys at the same nesting level
 * (e.g. `sections["context.dacs"]` lives next to `sections.context`).
 *
 * keySeparator setting (verified 2026-05-03 against
 * `app/middleware/i18next.ts`): the project does NOT set
 * `keySeparator: false`, so i18next uses its default dot separator.
 * In that mode i18next's resolver checks for an exact literal-key
 * match before drilling, so storing the override as a literal key
 * `"context.dacs"` resolves correctly via `t("sections.context.dacs")`
 * without breaking `t("sections.context")`. This is the shape `tStd`
 * (`app/lib/i18n/standard-aware.ts`) consumes — `tStd(t,
 * "sections.context", "dacs")` resolves the override; `tStd(t,
 * "sections.context", "isadg")` falls back to the bare key.
 *
 * Section ID rename: `section_access` (v0.3) → `sections.conditions`
 * — matches the `accessConditions` column area concept and aligns
 * with `app/lib/standards/isadg.ts`'s ISAD 3.4 section id.
 *
 * Where a standard names an element differently from the shared
 * label, the field carries an override for it: RAD's "Title proper",
 * DACS's "Related archival materials" and "Processing information", RAD's
 * "Related groups of records".
 *
 * @version v0.12.0
 */
export default {
  // Page
  page_title: "Descriptions",
  new_description: "New description",
  create_description: "Create description",
  save_changes: "Save changes",
  edit: "Edit",
  discard_changes: "Discard changes",
  back_to_descriptions: "Back to descriptions",
  delete_description: "Delete description",
  delete_cancel: "Go back",
  move_button: "Move...",
  move_title: "Move description",
  move_subtitle: "Select the new parent for '{{title}}'.",
  move_confirm: "Confirm move",
  move_cancel: "Cancel",
  add_child: "Add child",
  reorder: "Reorder",
  breadcrumb_new: "New description",
  breadcrumb_root: "Descriptions",
  empty_heading: "No descriptions",
  empty_body:
    "Add the first description or import existing records.",
  filter_placeholder: "Filter...",
  ref_code_helper:
    "Suggested from parent record. You can edit it.",
  parent_helper: "Parent: {{parentTitle}}",
  level_required_helper:
    "The {{level}} level also requires these. You can revise them later on the description itself.",

  // Field guidance: the standard's OWN statement of what each element
  // is for, quoted verbatim and shown beside the field. Keyed by
  // standard with no cross-standard fallback — see FieldConfig.guidance
  // in app/lib/standards/types.ts for why a fallback would amount to a
  // false attribution. The citation is NOT stored here; it comes from
  // the config, so the two cannot drift into disagreement.
  //
  // ISAD(G): General International Standard Archival Description,
  // 2nd ed. (International Council on Archives, 2000), quoted from the
  // "Purpose" statement of each element.
  guidance: {
    "referenceCode.isadg":
      "To identify uniquely the unit of description and to provide a link to the description that represents it.",
    "title.isadg": "To name the unit of description.",
    "dateExpression.isadg":
      "To identify and record the date(s) of the unit of description.",
    "descriptionLevel.isadg":
      "To identify the level of arrangement of the unit of description.",
    "extent.isadg":
      "To identify and describe a. the physical or logical extent and b. the medium of the unit of description.",
    "creatorDisplay.isadg":
      "To identify the creator (or creators) of the unit of description.",
    "scopeContent.isadg":
      "To enable users to judge the potential relevance of the unit of description.",
    "provenance.isadg":
      "To provide information on the history of the unit of description that is significant for its authenticity, integrity and interpretation.",
    "arrangement.isadg":
      "To provide information on the internal structure, the order and/or the system of classification of the unit of description.",
    "accessConditions.isadg":
      "To provide information on the legal status or other regulations that restrict or affect access to the unit of description.",
    "reproductionConditions.isadg":
      "To identify any restrictions on reproduction of the unit of description.",
    "language.isadg":
      "To identify the language(s), script(s) and symbol systems employed in the unit of description.",
    "findingAids.isadg":
      "To identify any finding aids to the unit of description.",
    "locationOfOriginals.isadg":
      "To indicate the existence, location, availability and/or destruction of originals where the unit of description consists of copies.",
    "locationOfCopies.isadg":
      "To indicate the existence, location and availability of copies of the unit of description.",
    "relatedMaterials.isadg": "To identify related units of description.",
    "publicationNote.isadg":
      "To identify any publications that are about or are based on the use, study, or analysis of the unit of description.",
    "notes.isadg":
      "To provide information that cannot be accommodated in any of the other areas.",
    "processingInfo.isadg": "To explain how the description was prepared and by whom.",
    // DACS: Describing Archives: A Content Standard, 2019.0.3 (Society
    // of American Archivists), quoted from the "Purpose and Scope"
    // statement of each element, trimmed at the Commentary. DACS is
    // published under CC-BY, so verbatim reuse is licensed; the citation
    // is the attribution.
    //
    // DACS has no element for level of description, so that field
    // carries no guidance here — correct, not an omission.
    "referenceCode.dacs":
      "This element provides a unique identifier for the unit being described. The identifier may consist of three subelements: a local identifier, a code for the repository, and a code for the country.",
    "repositoryId.dacs":
      "This element identifies the name and location of the repository that holds the materials being described.",
    "title.dacs":
      "This element provides a word or phrase by which the material being described is known or can be identified. A title may be devised or formal.",
    "dateExpression.dacs":
      "This element identifies and records the date(s) that pertain to the creation, assembly, accumulation, and/or maintenance and use of the materials being described.",
    "extent.dacs":
      "This element indicates the extent and the physical nature of the materials being described. This is handled in two parts, a number (quantity) and an expression of the extent or material type.",
    "creatorDisplay.dacs":
      "This element identifies the corporate bodies, persons, and families associated with the creation, assembly, accumulation, and/or maintenance and use of the materials being described so that they might be appropriately documented and used to create access points by which users can search for and retrieve descriptive records.",
    // 2.7's opening sentence describes what the element's RULES cover
    // rather than what the field is for, so the second sentence — the
    // one that answers "what goes here" — is the one quoted.
    "adminBiogHistory.dacs":
      "The administrative/biographical history provides relevant information about corporate bodies, persons, or families who are identified using the Name of Creator(s) Element and who therefore function as nominal access points.",
    "scopeContent.dacs":
      "This element provides information about the nature of the materials and activities reflected in the unit being described to enable users to judge its potential relevance.",
    "accessConditions.dacs":
      "This element provides information about access restrictions due to the nature of the information in the materials being described, such as those imposed by the donor, by the repository, or by statutory/regulatory requirements.",
    "language.dacs":
      "This element identifies the language(s), script(s), and symbol systems employed in the materials being described, particularly as they may affect its use.",
    "relatedMaterials.dacs":
      "This element indicates the existence and location of archival materials that are closely related to the materials being described by provenance, sphere of activity, or subject matter, either in the same repository, in other repositories, or elsewhere.",
    "publicationNote.dacs":
      "This element identifies any publications that are about or are based on the use, study, or analysis of the materials being described.",
    // 7.1's Purpose and Scope covers every note, so the field quotes
    // the rule it cites, 7.1.8, instead.
    "processingInfo.dacs":
      "Provide information about actions of the archivist, custodians, or creators of the records or conventions in the finding aid that may have an impact on a researcher's interpretation of the records or understanding of the information provided in the finding aid.",
    // RAD: Rules for Archival Description (Canadian Council of
    // Archives), Chapter 1, revised July 2008. RAD's text is all rights
    // reserved, so these are SUMMARIES in our own words, not quotations
    // — the config marks the standard `guidanceVerbatim: false` and the
    // affordance drops the quotation marks accordingly.
    "title.rad":
      "Transcribe the formal title the material itself carries; supply one where it has none.",
    "editionStatement.rad":
      "Transcribe the edition statement on the item. Item-level description only.",
    "dateExpression.rad":
      "The date or dates the material was created. At aggregate levels record creation dates, not publication details.",
    "extent.rad":
      "How many physical units there are, in arabic numerals, with the specific material designation for that class of material.",
    "dimensions.rad":
      "The dimensions of the material, following the rules for its class.",
    "seriesStatement.rad":
      "The title of a publisher's or artist's series the item belongs to — not an archival series.",
    "adminBiogHistory.rad":
      "The history of the body, person or family responsible for creating, accumulating and using the material.",
    "provenance.rad":
      "The successive transfers of ownership, custody or control of the material, with their dates, as far as they can be established. Distinct from the creator's own history.",
    "scopeContent.rad":
      "The functions or activities the records arise from, how they relate to each other, how they are organized and their documentary forms, with the period, subject matter and geographical area they cover.",
    "systemOfArrangement.rad":
      "Arrangement that matters for understanding the material but does not belong in scope and content — a reorganization by the creator, arrangement by the archivist, a change of classification scheme.",
    "relatedMaterials.rad":
      "Groups of records outside the unit being described that have a significant relationship with it through shared responsibility or a shared sphere of activity.",
    "notes.rad":
      "Descriptive information that does not fit any other area.",
  },
  guidance_source: "{{standard}} {{element}}",
  guidance_source_summary: "Based on {{standard}} {{element}}",
  guidance_example_label: "e.g.",
  // Worked examples, quoted from the standards' own Examples blocks.
  // Only where the published example is short enough to read at a
  // glance: scope and content's run to a paragraph, so that field
  // carries the purpose statement alone.
  guidance_example: {
    "referenceCode.isadg": "CA OTY F0453",
    "title.isadg": "Helen Lucas fonds",
    "dateExpression.isadg": "1833-1998 (bulk 1833-1874)",
    "descriptionLevel.isadg": "Fonds",
    "extent.isadg": "103.5 cubic feet (98 boxes)",
    "creatorDisplay.isadg": "Lucas, Helen (1931- )",
  },

  // Section labels: keyed by stable English section id from the
  // standard configs (`app/lib/standards/{isadg,dacs,rad}.ts`). Per-
  // standard overrides live as sibling literal keys (e.g.
  // `"context.dacs"`) and resolve via `tStd(t, "sections.context",
  // standard)` — see file header note on keySeparator semantics.
  sections: {
    // Shared (ISAD(G) baseline + DACS/RAD overlapping)
    identity: "Identification",
    context: "Context",
    content: "Content and structure",
    conditions: "Conditions of access and use",
    allied: "Allied materials",
    notes: "Notes",
    bibliographic: "Bibliographic data",
    digital: "Digital objects",
    entities: "Linked entities",
    places: "Linked places",

    // Per-standard override: DACS calls the context block
    // "Biographical/Historical Note" rather than "Context".
    "context.dacs": "Biographical/Historical Note",

    // DACS-specific section labels
    description_control: "Description Control",
    acquisition: "Acquisition and Appraisal Information",
    related_materials: "Related Materials",
    conditions_access: "Conditions of Access and Use",

    // RAD-specific section labels
    edition: "Edition",
    // RAD class-specific section renders empty in v0.4 (no
    // cartographic/architectural/philatelic columns; see
    // `app/lib/standards/rad.ts` header).
    class_specific: "Class of Materials Specific Details",
    dates_creation: "Dates of Creation",
    physical_description: "Physical Description",
    publishers_series: "Publisher's Series",
    archival_description: "Archival Description",
    access_points: "Access Points",
  },

  // Field labels: keyed by column name on `descriptions`.
  // Per-standard overrides as sibling literal keys at the same level.
  fields: {
    // Identity area
    referenceCode: "Reference code",
    localIdentifier: "Local identifier",
    legacyIds: "Legacy identifiers",
    title: "Title",
    translatedTitle: "Translated title",
    uniformTitle: "Uniform title",
    descriptionLevel: "Level of description",
    resourceType: "Resource type",
    genre: "Genre",
    repositoryId: "Repository",
    parentId: "Parent record",
    childCount: "Child items",

    // Per-standard override: RAD distinguishes "Title proper" from
    // supplied/parallel titles (1.1B1 / 2.1B); ISAD(G) and DACS use
    // the bare "Title".
    "title.rad": "Title proper",

    // Date / extent
    dateExpression: "Date(s)",
    dateStart: "Start date",
    dateEnd: "End date",
    dateCertainty: "Date certainty",
    extent: "Extent",
    dimensions: "Dimensions",
    medium: "Medium",

    // Context
    creatorDisplay: "Creator",
    provenance: "Custodial history",
    adminBiogHistory: "Administrative/Biographical history",

    // Content and structure
    scopeContent: "Scope and content",
    systemOfArrangement: "System of arrangement",
    physicalCharacteristics: "Physical characteristics",
    arrangement: "Arrangement",

    // Conditions
    accessConditions: "Conditions governing access",
    reproductionConditions: "Conditions governing reproduction",
    language: "Language of materials",

    // Allied materials
    locationOfOriginals: "Location of originals",
    locationOfCopies: "Location of copies",
    "locationOfOriginals.isadg": "Existence and location of originals",
    "locationOfCopies.isadg": "Existence and location of copies",
    relatedMaterials: "Related units of description",
    "relatedMaterials.dacs": "Related archival materials",
    "relatedMaterials.rad": "Related groups of records",
    relatedDescriptions: "Related descriptions",
    publicationNote: "Publication note",
    findingAids: "Finding aids",

    // Notes / citation
    notes: "Notes",
    internalNotes: "Internal notes",
    preferredCitation: "Preferred citation",

    // Description control
    processingInfo: "Archivist's note",
    "processingInfo.dacs": "Processing information",

    // Acquisition (DACS)
    acquisitionInfo: "Acquisition information",

    // Bibliographic
    imprint: "Imprint",
    editionStatement: "Edition statement",
    seriesStatement: "Series statement",
    volumeNumber: "Volume number",
    issueNumber: "Issue number",
    pages: "Pages",
    sectionTitle: "Section title",
    publicationTitle: "Publication title",

    // Description control
    descriptionsArchivists: "Archivists",
    revisionHistory: "Revision history",
    languageOfDescription: "Language of description",

    // DBE identifier (RAD authority cross-reference)
    dbeId: "DBE identifier",

    // Digital surrogate
    iiifManifestUrl: "IIIF manifest URL",
    manifestSha256: "IIIF manifest content (SHA-256)",
    hasDigital: "Has digital surrogate",
  },

  // Entity/place linking
  add_entity: "Add entity",
  add_place: "Add place",
  search_entity: "Search entity...",
  search_place: "Search place...",
  role_label: "Role",
  // Entity roles (must match ENTITY_ROLES in lib/validation/enums.ts)
  role_creator: "Creator",
  role_author: "Author",
  role_editor: "Editor",
  role_publisher: "Publisher",
  role_sender: "Sender",
  role_recipient: "Recipient",
  role_mentioned: "Mentioned",
  role_subject: "Subject",
  role_scribe: "Scribe",
  role_witness: "Witness",
  role_notary: "Notary",
  role_photographer: "Photographer",
  role_artist: "Artist",
  role_plaintiff: "Plaintiff",
  role_defendant: "Defendant",
  role_petitioner: "Petitioner",
  role_judge: "Judge",
  role_appellant: "Appellant",
  role_official: "Official",
  role_heir: "Heir",
  role_albacea: "Executor",
  role_spouse: "Spouse",
  role_victim: "Victim",
  role_grantor: "Grantor",
  role_donor: "Donor",
  role_seller: "Seller",
  role_buyer: "Buyer",
  role_mortgagor: "Mortgagor",
  role_mortgagee: "Mortgagee",
  role_creditor: "Creditor",
  role_debtor: "Debtor",
  role_fiador: "Surety",
  role_apoderado: "Attorney-in-Fact",
  // Place roles (must match PLACE_ROLES in lib/validation/enums.ts)
  role_created: "Created",
  role_sent_from: "Sent from",
  role_sent_to: "Sent to",
  role_published: "Published",
  role_venue: "Venue",
  // Role-picker group labels (optgroups; keys mirror ENTITY_ROLE_GROUPS)
  role_group_production: "Production & mentions",
  role_group_correspondence: "Correspondence",
  role_group_notarial: "Notarial attestation",
  role_group_legal: "Legal proceedings",
  role_group_family: "Family & inheritance",
  role_group_transactions: "Transactions",
  role_group_visual: "Visual materials",
  honorific_label: "Honorific",
  function_label: "Function",
  name_as_recorded_label: "Name as recorded",
  // Attribution certainty of a link: how certain it is that the description
  // belongs to the linked person or place
  attribution_certainty_label: "Attribution certainty",
  attribution_stated: "Stated in the source",
  attribution_probable: "Probable",
  attribution_possible: "Possible",
  link_confirm: "Confirm",
  link_cancel: "Cancel",
  remove_link_confirm: "Remove link with {{name}}?",
  hidden_link_label: "A record that is no longer available in this workspace",
  aria_remove_hidden_link: "Remove the link to a record that is no longer available in this workspace",
  remove_link_button: "Remove",
  // Refusals of a link edit or removal because of a relation between two people
  link_error_relation_side_save:
    "This link is one side of a relation between two people, and relations can't be edited in this form. Nothing was saved.",
  link_error_relation_side_remove:
    "This link is one side of a relation between two people. Removing it here would leave the other side of the relation without its partner. Nothing was removed.",
  link_error_relation_changed_save:
    "This link became part of a relation after you opened the page. Nothing was saved. Reload the page to see the link as it is now.",
  link_error_relation_changed_remove:
    "This link became part of a relation after you opened the page. Nothing was removed. Reload the page to see the link as it is now.",
  // Refusals of a move on an entry's people and places (project description editor)
  entry_link_error_link_changed:
    "This link changed after you opened the page. Nothing was saved. Reload the page to see the link as it is now.",
  entry_link_error_duplicate_link:
    "This entry is already linked to this record with this role.",
  entry_link_error_role_refused:
    "This role is not among the approved roles. Choose another role.",
  entry_link_error_task_changed:
    "This entry's task is no longer yours to edit. Nothing was saved.",
  entry_link_error_entry_changed:
    "This entry was submitted, approved or given its description after you opened the page. Nothing was saved.",
  entry_link_error_record_merged:
    "This record was merged into another, or stopped being shared, after you chose it. Nothing was saved. Search for the record again.",
  entry_link_error_not_allowed:
    "You can't change this entry's people and places.",
  no_results: "No results found",

  // Draft/changelog
  commit_note_placeholder: "Note about changes (optional)",
  autosave_saving: "Saving...",
  autosave_saved: "Draft saved",
  conflict_banner:
    "{{name}} has unsaved changes from {{time}}.",
  overwrite_confirm:
    "This record was modified by {{name}} at {{time}}. Overwrite?",
  overwrite_button: "Overwrite",
  overwrite_cancel: "Cancel",

  // Publishing
  published_badge: "Published",
  unpublished_badge: "Unpublished",
  pending_publish: "Pending publish",
  pending_removal: "Pending removal",
  live_badge: "Live",
  publish_action: "Publish",
  unpublish_action: "Unpublish",

  // Errors
  error_generic: "An error occurred. Try again.",
  error_required: "This field is required.",
  error_duplicate_ref:
    "A description with that reference code already exists.",
  error_invalid_level:
    "The level must be below the parent record's level.",
  error_delete_blocked_one:
    "Cannot delete -- {{count}} child description",
  error_delete_blocked_other:
    "Cannot delete -- {{count}} child descriptions",
  // Base form: i18next falls back to it when Spanish selects the "many" category.
  error_delete_blocked:
    "Cannot delete -- {{count}} child descriptions",
  error_delete_has_open_proposals:
    "A record proposal waiting for review, or sent back to its proposer, cites this description. Delete it once the proposal is closed.",
  error_delete_has_open_thread:
    "This description has an open comment thread. You can delete it once the thread is resolved.",
  error_delete_has_open_query:
    "This description has an open query. You can delete it once the query is closed.",
  error_delete_has_preservation_object:
    "A preservation object is linked to this description, so it can't be deleted.",
  error_delete_has_volume:
    "This description is a volume in cataloguing. Remove the volume from its projects before deleting the description.",
  error_delete_cascade:
    "Deleting this description will remove {{entityCount}} entity links and {{placeCount}} place links.",
  error_delete_confirm:
    "Are you sure you want to delete {{title}}? This action cannot be undone.",
  error_move_publishing:
    "The description was not moved: a volume in it is being published, and the move would change its processing settings. Try again when it has been published.",
  error_move_children_one:
    "This description has {{count}} child that will also be moved.",
  error_move_children_other:
    "This description has {{count}} children that will also be moved.",
  // Base form: i18next falls back to it when Spanish selects the "many" category.
  error_move_children:
    "This description has {{count}} children that will also be moved.",

  // Success
  success_created: "Description created.",
  success_updated: "Description updated.",
  success_deleted: "Description deleted.",
  success_moved: "Description moved.",
  success_published: "Description published.",
  success_unpublished: "Description unpublished.",
  success_entity_linked: "Entity linked.",
  success_place_linked: "Place linked.",
  success_link_removed: "Link removed.",
  success_description_linked: "Description linked.",
  success_description_link_removed: "Link removed.",

  // Related descriptions (links between two descriptions of the workspace)
  related_description_add: "Add related description",
  related_description_error_self: "You can't relate a description to itself.",
  related_description_error_duplicate: "These descriptions are already related.",
  related_description_error_not_found: "That description isn't in this workspace.",
  related_description_error_not_linked:
    "This link was already removed. Reload the page to see the list as it is now.",

  // Accessibility labels
  aria_move_up: "Move up",
  aria_move_down: "Move down",
  aria_edit_link: "Edit link",
  aria_remove_link: "Remove link with {{name}}",
  row_actions: "Actions for {{title}}",

  // Description level display names
  level_fonds: "Fonds",
  level_subfonds: "Subfonds",
  level_series: "Series",
  level_subseries: "Subseries",
  level_file: "File",
  level_item: "Item",
  level_collection: "Collection",
  level_section: "Section",
  level_volume: "Volume",
  level_repository: "Repository",

  // View toggle
  view_tree: "File tree",
  view_columns: "Column view",

  // Column view table headers
  col_reference_code: "Reference code",
  col_title: "Title",
  col_level: "Level",
  col_repository: "Repository",
  col_has_digital: "Digital object",
  col_parent_code: "Parent code",
  col_toggle: "Columns",

  // Column view filters
  filter_level: "Description level",
  filter_repository: "Repository",
  filter_has_digital: "Has digital object",
  search_descriptions: "Search by title or reference code...",

  // Tree browser
  root_column_title: "Contents",
  loading: "Loading...",

  // OCR transcript, read-only on the detail page
  transcript: {
    label: "Transcript",
    pages_one: "{{count}} page",
    pages_other: "{{count}} pages",
    view: "View transcript",
  },

  // No manifest placeholder
  no_manifest: "No digitized material",
  add_manifest: "Add IIIF manifest URL",

  // IIIF viewer
  loading_manifest: "Loading manifest...",
  empty_manifest: "No pages found in manifest",
  manifest_load_error: "Could not load manifest",
  zoom_in: "Zoom in",
  zoom_out: "Zoom out",
  prev_page: "Previous page",
  next_page: "Next page",
} as const;

/* @version v0.12.0 */
