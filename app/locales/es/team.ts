/**
 * Spanish translations — team namespace
 *
 * This locale namespace carries the Spanish strings for the
 * collaborative-cataloguing team page — the cross-project member
 * table, the project-assignment dialog, the Set standing popover, the
 * standings legend's counts, and the load indicators that surface
 * active volumes and entries per person.
 *
 * @version v0.12.0
 */
export default {
  title: "Equipo",
  name: "Nombre",
  email: "Correo",
  projects: "Proyectos",
  active_volumes: "Volúmenes activos",
  active_entries: "Entradas activas",
  idle: "Sin asignaciones activas",
  assign_to_project: "Asignar a proyecto",
  select_project: "Seleccionar proyecto",
  assign: "Asignar",
  cancel: "Cancelar",
  remove_from_project: "Eliminar",
  confirm_remove: "¿Eliminar a {{name}} de {{project}}?",
  error_user_not_found: "Usuario no encontrado",
  error_project_not_found: "Proyecto no encontrado",
  error_already_member: "El usuario ya es miembro de este proyecto",
  error_membership_not_found: "Membresía no encontrada",
  success_assigned: "Usuario asignado al proyecto",
  success_removed: "Usuario eliminado del proyecto",
  set_standing: "Definir rol",
  set_standing_title: "Rol de {{name}}",
  save_standing: "Guardar rol",
  standing_audited: "Fisqua registra el cambio en el historial de acceso de esta persona.",
  standing_count_one: "{{count}} persona",
  standing_count_other: "{{count}} personas",
  empty_reviewer: "Todavía nadie tiene el rol de Revisor/a.",
  empty_volunteer: "Todavía nadie tiene el rol de Voluntario/a.",
  success_standing_saved: "Rol guardado",
} as const;

// @version v0.12.0
