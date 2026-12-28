/**
 * Spanish translations — dashboard namespace
 *
 * This locale namespace carries the Spanish strings for the
 * authenticated-tree chrome — the primary side-nav (Inicio, Proyectos,
 * Miembros, Mis asignaciones, Todos los volúmenes,
 * Configuración, Cerrar sesión, Administración) and the per-section
 * headings on the dashboard surface, including the stewards' count of preservation copies
 * that need a fixity check (`preservation`).
 *
 * @version v0.12.0
 */
export default {
  nav: {
    home: "Inicio",
    projects: "Proyectos",
    members: "Miembros",
    switch_workspace: "Cambiar de espacio de trabajo",
    my_assignments: "Mis asignaciones",
    all_volumes: "Todos los volúmenes",
    settings: "Configuración",
    log_out: "Cerrar sesión",
    admin: "Administración",
  },
  greeting: "Hola, {{name}}",
  role: {
    admin: "Administración — acceso completo",
    lead_one: "Coordinación de {{count}} proyecto",
    lead_other: "Coordinación de {{count}} proyectos",
    cataloguer_one: "Catalogación en {{count}} proyecto",
    cataloguer_other: "Catalogación en {{count}} proyectos",
    reviewer_one: "Revisión en {{count}} proyecto",
    reviewer_other: "Revisión en {{count}} proyectos",
  },
  stats: {
    descriptions: "Descripciones",
    entities: "Entidades",
    places: "Lugares",
    repositories: "Repositorios",
    users: "Usuarios",
  },
  heading: {
    dashboard: "Inicio",
    recent_activity: "Actividad reciente",
  },
  member_dashboard: {
    page_title: "Mis proyectos",
    empty_messages: "Aún no hay mensajes. Los comentarios y cambios de estado de tus proyectos aparecerán aquí.",
  },
  empty: {
    records_title: "Todo listo para catalogar",
    records_body:
      "Crea descripciones archivísticas, administra repositorios o importa registros existentes.",
    go_to_descriptions: "Ir a descripciones",
    go_to_imports: "Ir a importaciones",
    no_projects_body: "Crea uno para empezar.",
    no_projects_assigned: "No tienes proyectos asignados",
    no_projects_assigned_body: "Aquí verás los proyectos a los que te agreguen.",
    no_volumes_title: "Aún no hay volúmenes",
    no_volumes_body: "Agrega un manifiesto IIIF para empezar.",
  },
  stat_volumes: "Volúmenes por segmentar",
  stat_entries: "Entradas por describir",
  stat_messages: "Mensajes nuevos",
  last_login: "Último acceso: {{date}}",
  announcement_label: "Anuncio del sistema (visible para todos los usuarios)",
  set_announcement: "Establecer anuncio",
  clear_announcement: "Borrar",
  announcement: {
    dismiss: "Descartar el anuncio",
  },
  new_project: "Nuevo proyecto",
  manage_users: "Administrar usuarios",
  preservation: {
    need_check_one: "{{count}} copia necesita una verificación de integridad",
    need_check_other: "{{count}} copias necesitan una verificación de integridad",
    part_overdue_one: "{{count}} vencida",
    part_overdue_other: "{{count}} vencidas",
    part_failing_one: "{{count}} fallida",
    part_failing_other: "{{count}} fallidas",
    part_never_checked: "{{count}} sin verificar",
    part_stale_one: "{{count}} desactualizada",
    part_stale_other: "{{count}} desactualizadas",
  },
  by: "por {{name}}",
  unnamed: "Sin nombre",
  activity: {
    unnamed_user: "Usuario sin nombre",
    last_active: "Última actividad {{time}}",
    tab_activity: "Actividad reciente",
    tab_volumes: "Volúmenes ({{count}})",
    no_activity: "Aún no hay actividad registrada.",
    no_volumes: "Aún no hay volúmenes asignados.",
    event: {
      login: "Inicio de sesión",
      volume_opened: "Volumen abierto",
      status_changed: "Cambio de estado",
      review_submitted: "Revisión enviada",
      assignment_changed: "Asignación modificada",
      status_changed_to: "Cambio de estado a {{to}}",
      volume_opened_detail: "Volumen abierto: {{name}}",
      assignment_changed_detail: "Asignación modificada: {{name}}",
      description_status_changed: "Cambio de estado de descripción",
      description_status_changed_to: "Cambio de estado de descripción a {{to}}",
      description_assignment_changed: "Asignación de descripción modificada",
      description_assignment_changed_detail: "Asignación de descripción modificada: {{title}}",
      resegmentation_flagged: "Problema de segmentación reportado",
      resegmentation_flagged_detail: "Problema de segmentación reportado en: {{name}}",
      comment_added: "Comentario agregado",
      comment_added_detail: "Comentario agregado en: {{title}}",
      qc_flag_raised: "Marca de calidad reportada",
      qc_flag_raised_detail:
        "Marca de calidad reportada en img {{pageLabel}}",
      qc_flag_resolved: "Marca de calidad resuelta",
      qc_flag_resolved_detail:
        "Marca de calidad {{action}} en img {{pageLabel}}",
    },
    just_now: "Ahora",
  },
  your_standing: "Tu rol: {{standing}}",
  coordinates_one: "Coordinas {{count}} proyecto",
  coordinates_other: "Coordinas {{count}} proyectos",
} as const;

// Version: v0.11.0 (2026-04-17) — page-level annotations

// @version v0.12.0
