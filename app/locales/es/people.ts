/**
 * Spanish translations — people namespace
 *
 * This locale namespace carries the words every screen uses about a
 * person: the three standings a person can hold in a workspace
 * («roles»: Voluntario/a, Catalogador/a, Revisor/a), Coordinador/a, the
 * project role, what each means, and the labels of the pronouns a
 * person can choose. The shared pill and the name with pronouns read
 * it.
 *
 * Every noun for a specific person comes in four forms, chosen by
 * i18next context from the person's own pronouns: the base key, with
 * the combined form, for a person who chose none; `_she` (ella),
 * feminine; `_he` (él), masculine; `_they` (elle), the -e form. Each
 * form is written whole.
 *
 * @version v0.12.0
 */
export default {
  standing: {
    label: "Rol",
    volunteer: "Voluntario/a",
    volunteer_she: "Voluntaria",
    volunteer_he: "Voluntario",
    volunteer_they: "Voluntarie",
    cataloguer: "Catalogador/a",
    cataloguer_she: "Catalogadora",
    cataloguer_he: "Catalogador",
    cataloguer_they: "Catalogadore",
    reviewer: "Revisor/a",
    reviewer_she: "Revisora",
    reviewer_he: "Revisor",
    reviewer_they: "Revisore",
    none: "Sin rol",
    volunteer_description: "Solo ve las tareas que se le asignan. Su trabajo siempre se revisa.",
    cataloguer_description: "Toma tareas de Pendientes. Sus cambios se revisan antes de que Fisqua los aplique.",
    reviewer_description:
      "Toma tareas de Pendientes y revisa el trabajo de otras personas. Fisqua aplica sus propios cambios sin revisión.",
  },
  standings_legend: "Roles",
  lead: "Coordinador/a",
  lead_she: "Coordinadora",
  lead_he: "Coordinador",
  lead_they: "Coordinadore",
  lead_description: "Gestiona a los miembros del proyecto y asigna el trabajo.",
  pronouns: {
    she: "ella",
    he: "él",
    they: "elle",
    not_set: "Sin elegir",
  },
  volunteer_off: "El rol de Voluntario/a está desactivado en este espacio de trabajo.",
  federation_default: "Rol predeterminado de la federación",
} as const;

// @version v0.12.0
