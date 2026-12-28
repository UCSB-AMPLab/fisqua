/**
 * English translations — people namespace
 *
 * This locale namespace carries the words every screen uses about a
 * person: the three standings a person can hold in a workspace
 * (Volunteer, Cataloguer, Reviewer), Lead, the project role, what each
 * means, and the labels of the pronouns a person can choose. The shared
 * pill (`app/components/people/people-pill.tsx`) and the name with
 * pronouns (`app/components/people/person-name.tsx`) read it.
 *
 * English nouns do not change with a person's pronouns, so this bundle
 * carries the base keys only; i18next falls back to them for any
 * `_she`, `_he` or `_they` context the Spanish bundle carries.
 *
 * @version v0.12.0
 */
export default {
  standing: {
    label: "Standing",
    volunteer: "Volunteer",
    cataloguer: "Cataloguer",
    reviewer: "Reviewer",
    none: "No standing",
    volunteer_description: "Sees only the tasks given to them. Their work is always reviewed.",
    cataloguer_description: "Takes tasks from a backlog. Their work is reviewed before Fisqua applies it.",
    reviewer_description:
      "Takes tasks from a backlog and reviews others' work. Fisqua applies their own work without review.",
  },
  standings_legend: "Standings",
  lead: "Lead",
  lead_description: "Manages the project's members and assigns its work.",
  pronouns: {
    she: "she/her",
    he: "he/him",
    they: "they/them",
    not_set: "Not set",
  },
  volunteer_off: "Volunteers are off in this workspace.",
  federation_default: "Default from the federation",
} as const;

// @version v0.12.0
