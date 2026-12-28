/**
 * Spanish translations — volume_board namespace
 *
 * This locale namespace carries the Spanish strings (Colombian Spanish, tú-form) for the volume
 * board and a project's Overview: the filters, the columns, the stage
 * each module gives a volume, by module, and what each module warns of.
 *
 * @version v0.12.0
 */
export default {
  title: "Tablero de volúmenes",
  intro: "Cada fila es un volumen. Mira en qué etapa está en cada módulo (captura, procesamiento, preservación, catalogación y exportación) y qué tareas tiene abiertas.",
  empty: "Todavía no hay volúmenes que puedas ver aquí.",
  empty_filtered: "Ningún volumen coincide con estos filtros.",
  empty_project: "Este proyecto todavía no tiene volúmenes vinculados a una descripción.",
  unlinked_one: "{{count}} volumen de este proyecto no tiene descripción, así que no está en la tabla.",
  unlinked_other: "{{count}} volúmenes de este proyecto no tienen descripción, así que no están en la tabla.",
  open_volumes: "Abrir los volúmenes del proyecto",
  no_tasks: "Sin tareas abiertas",
  more_tasks_one: "{{count}} más",
  more_tasks_other: "{{count}} más",
  unlisted_tasks_one: "Hay {{count}} tarea más que no está en esta lista.",
  unlisted_tasks_other: "Hay {{count}} tareas más que no están en esta lista.",
  filter: {
    text: "Título o código:",
    project: "Proyecto:",
    all_projects: "Todos",
    held: "Presente en:",
    any_module: "Cualquier módulo",
    tasks: "Con tareas abiertas",
    apply: "Filtrar",
  },
  column: {
    volume: "Volumen",
    capture: "Captura",
    processing: "Procesamiento",
    preservation: "Preservación",
    cataloguing: "Catalogación",
    export: "Exportación",
    tasks: "Tareas abiertas",
  },
  stage: {
    capture: {
      none: "Sin entrega",
      delivered: "Recibido",
      in_qc: "En revisión de capturas",
      retakes_requested: "Capturas por repetir",
      qc_passed: "Capturas aprobadas",
      refused: "Entrega rechazada",
    },
    processing: {
      none: "Sin registrar",
      received: "Sin procesar",
      processed: "Procesado",
      published: "Publicado",
    },
    preservation: {
      none: "Sin registrar",
      registered: "Registrado",
      preserved: "Preservado",
      unknown: "No se pudo leer la política de copias",
    },
    cataloguing: {
      none: "En ningún proyecto",
      unstarted: "Sin comenzar",
      segmenting: "En segmentación",
      segmented: "Segmentación en revisión",
      segmentation_approved: "Segmentación aprobada",
      describing: "En descripción",
      described: "Descrito",
      reviewed: "Descripciones aprobadas",
      promoted: "Descripciones creadas",
    },
    export: {
      unpublished: "Descripción no publicada",
      awaiting_export: "Por exportar",
      exported: "Exportado",
    },
  },
  warning: {
    capture: {
      failing: "Con un problema",
    },
    processing: {
      failing: "Con error",
      restricted: "Restringido",
    },
    preservation: {
      failing: "Copia con verificación fallida",
      overdue: "Verificación vencida",
    },
    export: {
      changed: "Con cambios sin exportar",
    },
  },
} as const;

// @version v0.12.0
