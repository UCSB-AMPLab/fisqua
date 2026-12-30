/**
 * Spanish translations — volume_admin namespace
 *
 * This locale namespace carries the Spanish strings for the volume
 * detail page under `/admin/volumes/$id` — the breadcrumb, the
 * "open in viewer" affordance, the section headings (progress,
 * assignments, workflow, metadata, danger zone) and the empty-state
 * copy for the entries table.
 *
 * @version v0.12.0
 */
export default {
  breadcrumb_volumes: "Volúmenes",
  open_in_viewer: "Abrir en el visor",
  pages: "{{count}} páginas",
  section_progress: "Progreso",
  section_assignments: "Asignaciones",
  section_workflow: "Flujo de trabajo",
  section_metadata: "Metadatos",
  section_danger_zone: "Zona de riesgo",
  entries_empty: "Aún no hay entradas. Las entradas se crean durante la segmentación.",
  col_description_status: "Estado de descripción",
  col_count: "Cantidad",
  col_total: "Total",
  cataloguer_label: "Quién cataloga (segmentación)",
  reviewer_label: "Quién revisa",
  unassigned: "Sin asignar",
  change_status_to: "Cambiar estado a",
  select_new_status: "Seleccionar nuevo estado...",
  apply: "Aplicar",
  no_transitions: "No hay transiciones de estado disponibles para tu rol.",
  sent_back_prefix: "Devuelto:",
  sent_back_reason: "Motivo de la devolución",
  name_label: "Nombre",
  reference_code_label: "Código de referencia",
  save_metadata: "Guardar metadatos",
  metadata_updated: "Metadatos del volumen actualizados",
  cataloguer_assigned: "Catalogación asignada",
  cataloguer_unassigned: "Catalogación desasignada",
  reviewer_assigned: "Revisión asignada",
  reviewer_unassigned: "Revisión desasignada",
  status_changed: "Estado cambiado a {{status}}",
  error_name_required: "El nombre y el código de referencia son obligatorios",
  error_invalid_request: "Solicitud inválida",
  error_unknown_action: "Acción desconocida",
  error_transition_failed: "La transición falló",
  error_volume_has_open_task: "Este volumen, o alguna de sus entradas, tiene una tarea abierta, así que el estado del volumen no se puede cambiar aquí.",
  error_assign: {
    no_task: "Primero asigna a quien cataloga; después nombra a quien revisa.",
    not_member: "Esta persona no forma parte del proyecto.",
    refused: "No se pudo hacer esta asignación.",
  },
  delete_eligible: "Este volumen está sin comenzar y sin asignar, así que se puede eliminar.",
  delete_ineligible:
    "Este volumen no se puede eliminar: solo se pueden eliminar los volúmenes sin comenzar y sin asignar. Primero cambia el estado a “Sin comenzar” y quita las asignaciones.",
  delete_confirm: "¿Eliminar {{name}}? Esto no se puede deshacer.",
  delete_button: "Eliminar volumen",
  force_delete_heading: "Eliminación forzada (Superadministrador/a)",
  force_delete_warning:
    "Se eliminarán el volumen y todas sus entradas, comentarios, alertas y registros de actividad, con todo el trabajo de catalogación que se hizo sobre él. Esto no se puede deshacer.",
  force_delete_type_name: "Escribe “{{name}}” para confirmar",
  force_delete_confirm:
    "¿Realmente forzar la eliminación de {{name}}? Se destruirá todo el trabajo de catalogación.",
  force_delete_name_mismatch:
    "El nombre escrito no coincide. Escribe “{{name}}” exactamente.",
  force_delete_button: "Forzar la eliminación del volumen",
} as const;

// @version v0.12.0
