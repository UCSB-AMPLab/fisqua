/**
 * Spanish translations — user_admin namespace
 *
 * This locale namespace carries the Spanish strings for the
 * `/admin/users/*` surface: the list's summary line, search, area
 * filter, badge legend and the table of people from the federation;
 * the area names; the role labels and descriptions of the detail
 * page's sections (Platform, Federation, Records management,
 * Authorities, Cataloguing, Digitization, Imports and exports); the
 * project and reviewed-volume tables; the access history; and the
 * notices, tooltips, errors and confirmations of both pages; and the
 * list page's Language section, the workspace's default interface
 * language. Each role label for a person comes in four forms, chosen by
 * i18next context from the person's pronouns: the base key (combined
 * form) when none is set, `_she`, `_he` and `_they`.
 *
 * @version v0.12.0
 */
export default {
  people_count_one: "{{count}} persona en este espacio de trabajo",
  people_count_other: "{{count}} personas en este espacio de trabajo",
  federation_people_count: "{{number}} de otros espacios de {{federation}}",
  search_label: "Buscar por nombre o correo",
  search_placeholder: "Nombre o correo",
  area_label: "Área",
  area_all: "Todas las áreas",
  area_platform: "Plataforma",
  area_federation: "Federación",
  area_records: "Gestión documental",
  area_authorities: "Autoridades",
  area_cataloguing: "Catalogación",
  area_digitization: "Digitalización",
  area_imports: "Importación y exportación",
  legend_area: "Área",
  legend_administers: "administra el área",
  legend_works: "trabaja en el área",
  no_matches: "No se encontró a nadie con esta búsqueda.",
  col_access: "Acceso",
  col_last_active: "Última actividad",
  no_access_yet: "Aún sin acceso",
  badge_reader: "Lector/a",
  badge_reader_she: "Lectora",
  badge_reader_he: "Lector",
  badge_reader_they: "Lectore",
  federation_heading: "Personas de {{federation}}",
  federation_intro:
    "Trabajan aquí, pero pertenecen a otros espacios de trabajo de la federación. Sus perfiles se gestionan en su espacio de trabajo de origen.",
  col_home_workspace: "Espacio de trabajo de origen",
  platform_admin: "Personas que administran la plataforma",
  col_access_here: "Acceso aquí",
  federation_role_steward: "Encargado/a de la federación",
  federation_role_steward_she: "Encargada de la federación",
  federation_role_steward_he: "Encargado de la federación",
  federation_role_steward_they: "Encargade de la federación",
  federation_role_staff: "Equipo de la federación",
  reviews_volumes_one: "revisa {{count}} volumen",
  reviews_volumes_other: "revisa {{count}} volúmenes",
  role_super_admin: "Superadministrador/a",
  role_super_admin_she: "Superadministradora",
  role_super_admin_he: "Superadministrador",
  role_super_admin_they: "Superadministradore",
  role_user_manager: "Gestor/a de usuarios",
  role_user_manager_she: "Gestora de usuarios",
  role_user_manager_he: "Gestor de usuarios",
  role_user_manager_they: "Gestore de usuarios",
  role_steward: "Encargado/a",
  role_steward_she: "Encargada",
  role_steward_he: "Encargado",
  role_steward_they: "Encargade",
  role_staff: "Miembro del equipo",
  role_workspace_admin: "Administrador/a del espacio de trabajo",
  role_workspace_admin_she: "Administradora del espacio de trabajo",
  role_workspace_admin_he: "Administrador del espacio de trabajo",
  role_workspace_admin_they: "Administradore del espacio de trabajo",
  role_records_admin: "Administrador/a de registros",
  role_records_admin_she: "Administradora de registros",
  role_records_admin_he: "Administrador de registros",
  role_records_admin_they: "Administradore de registros",
  role_archive_user: "Lector/a",
  role_archive_user_she: "Lectora",
  role_archive_user_he: "Lector",
  role_archive_user_they: "Lectore",
  role_authorities_admin: "Administrador/a de autoridades",
  role_authorities_admin_she: "Administradora de autoridades",
  role_authorities_admin_he: "Administrador de autoridades",
  role_authorities_admin_they: "Administradore de autoridades",
  role_cataloguing_admin: "Administrador/a de catalogación",
  role_cataloguing_admin_she: "Administradora de catalogación",
  role_cataloguing_admin_he: "Administrador de catalogación",
  role_cataloguing_admin_they: "Administradore de catalogación",
  role_cataloguer: "Catalogador/a",
  role_cataloguer_she: "Catalogadora",
  role_cataloguer_he: "Catalogador",
  role_cataloguer_they: "Catalogadore",
  role_digitization_admin: "Administrador/a de digitalización",
  role_digitization_admin_she: "Administradora de digitalización",
  role_digitization_admin_he: "Administrador de digitalización",
  role_digitization_admin_they: "Administradore de digitalización",
  role_imports_admin: "Administrador/a de importaciones",
  role_imports_admin_she: "Administradora de importaciones",
  role_imports_admin_he: "Administrador de importaciones",
  role_imports_admin_they: "Administradore de importaciones",
  super_admin_description:
    "Acceso total a todas las áreas, incluyendo gestión de usuarios y configuración del sistema",
  user_manager_description:
    "Invitar usuarios, editar perfiles y asignarlos a proyectos",
  steward_description:
    "Solo puede otorgarlo alguien con el rol de Superadministrador/a. Quien lo tiene se encarga del almacenamiento, del procesamiento de imágenes y de las autoridades compartidas de la federación",
  staff_description:
    "Solo puede otorgarlo alguien con el rol de Encargado/a. Quien lo tiene trabaja en todos los espacios de trabajo de la federación",
  workspace_admin_description:
    "Administrar todas las áreas, los proyectos y los usuarios de este espacio de trabajo",
  records_admin_description:
    "Gestionar descripciones, repositorios y vocabularios",
  archive_user_description:
    "Consultar los registros publicados de este espacio de trabajo, sin editarlos",
  authorities_admin_description:
    "Gestionar entidades, lugares y duplicados",
  cataloguing_admin_description:
    "Gestionar proyectos y miembros del equipo, y asignar tareas de creación de descripciones",
  digitization_admin_description:
    "Gestionar el escáner y los volúmenes que entrega, y asignar quién revisa las capturas",
  imports_admin_description:
    "Importar datos a este espacio de trabajo y descargar sus exportaciones en formatos legibles por máquina",
  scope_platform: "Todos los espacios de trabajo",
  scope_workspace: "Este espacio de trabajo",
  last_active_on: "Última actividad: {{date}}",
  never_active: "Sin actividad registrada",
  joined_on: "Se unió el {{date}}",
  section_profile: "Perfil",
  section_access_history: "Historial de acceso",
  history_role_granted: "{{actor}} le otorgó el rol de {{role}}",
  history_role_revoked: "{{actor}} le retiró el rol de {{role}}",
  history_federation_granted: "{{actor}} le otorgó el rol de {{role}} de la federación",
  history_federation_revoked: "{{actor}} le retiró el rol de {{role}} de la federación",
  history_project_added: "{{actor}} asignó a esta persona a {{project}} con el rol de {{role}}",
  history_project_changed: "{{actor}} cambió el rol de esta persona en {{project}} por el de {{role}}",
  history_project_removed: "{{actor}} retiró a esta persona de {{project}}",
  history_invited: "{{actor}} invitó a esta persona con el rol de {{role}}",
  history_invited_no_role: "{{actor}} invitó a esta persona",
  history_empty: "Aún no hay cambios registrados en el acceso de esta persona.",
  col_volume_reviewed: "Volumen que revisa",
  col_status: "Estado",
  no_reviewed_volumes: "No revisa ningún volumen.",
  reviewers_assigned_note:
    "La revisión se asigna en la pantalla “Revisión de capturas”.",
  self_warning:
    "Esta es tu propia cuenta. Los cambios de rol están deshabilitados para evitar una degradación accidental.",
  non_superadmin_notice:
    "Para cambiar los roles necesitas el rol de Superadministrador/a o el de Administrador/a del espacio de trabajo.",
  tenant_admin_roles_notice:
    "Puedes otorgar los roles de este espacio de trabajo. Los de Superadministrador/a y Gestor/a de usuarios solo puede otorgarlos alguien con el rol de Superadministrador/a.",
  self_role_badge_tooltip: "No puedes cambiar tus propios roles",
  platform_role_tooltip: "Solo puede otorgarlo alguien con el rol de Superadministrador/a",
  workspace_role_tooltip:
    "Solo puede otorgarlo alguien con el rol de Administrador/a del espacio de trabajo",
  steward_grant_tooltip:
    "Solo puede otorgarlo alguien con el rol de Superadministrador/a en el espacio de trabajo principal de la federación",
  staff_grant_tooltip: "Solo puede otorgarlo alguien con el rol de Encargado/a de la federación",
  invite_role_label: "Rol inicial",
  invite_role_none: "Sin rol",
  invite_role_hint:
    "Sin un rol, la persona invitada solo verá una página de inicio vacía.",
  name_label: "Nombre",
  email_label: "Correo",
  never: "Nunca",
  save_profile: "Guardar perfil",
  save_roles: "Guardar roles",
  error_email_required: "El correo es obligatorio",
  error_email_duplicate: "Otro usuario ya tiene este correo",
  error_invalid_request: "Solicitud inválida",
  error_cannot_change_own_roles: "No puedes cambiar tus propios roles",
  error_role_not_assignable:
    "La solicitud incluía un rol que no se puede otorgar desde esta cuenta. No se cambió ningún rol.",
  error_roles_changed:
    "Se modificó el acceso de esta persona mientras tenías esta página abierta. Vuelve a cargarla e inténtalo de nuevo.",
  error_last_workspace_admin:
    "Al menos una persona debe conservar el rol de Administrador/a del espacio de trabajo. Primero otórgaselo a alguien más.",
  error_operator_no_grants:
    "No puedes cambiar roles durante una suplantación.",
  error_forbidden: "Prohibido",
  success_profile_updated: "Perfil actualizado",
  success_roles_updated: "Roles actualizados",
  // DRAFT: Spanish awaiting review (language_heading, language_help).
  language_heading: "Idioma",
  language_label: "Idioma predeterminado de la interfaz",
  language_browser: "Según el navegador",
  language_es: "Español",
  language_en: "Inglés",
  language_help:
    "Quienes no hayan elegido un idioma ven este espacio de trabajo en el idioma que selecciones aquí. Si una persona elige un idioma con los enlaces EN / ES o lo guarda en su configuración, se respeta esa elección.",
  language_submit: "Guardar idioma predeterminado",
  language_saved: "Idioma predeterminado guardado.",
  pronouns_label: "Pronombres",
  pronouns_readonly: "Solo esta persona puede elegir sus pronombres, en su propia configuración.",
  standing_field: "Rol en este espacio de trabajo",
  standing_hint: "Lo define quien administra la catalogación. Fisqua registra cada cambio en el historial de acceso.",
  standing_readonly_tooltip: "Solo quien administra la catalogación define el rol de una persona.",
  coordinates_one: "Coordina {{count}} proyecto",
  coordinates_other: "Coordina {{count}} proyectos",
  lead_on: "Coordinación",
  history_standing_set: "{{actor}} le asignó el rol de {{standing}}",
  history_standing_removed: "{{actor}} le quitó el rol",
  history_standing_migrated: "Fisqua le asignó el rol de {{standing}} al reemplazar los roles de proyecto",
  history_project_added_member: "{{actor}} agregó a esta persona a {{project}}",
  history_lead_given: "{{actor}} le asignó la coordinación de {{project}}",
  history_lead_removed: "{{actor}} le quitó la coordinación de {{project}}",
  error_standing_changed: "Alguien cambió el rol de esta persona mientras tenías la página abierta.",
  error_volunteers_off: "El rol de Voluntario/a está desactivado en este espacio de trabajo.",
  error_own_standing: "Nadie puede definir su propio rol.",
} as const;

// @version v0.12.0
