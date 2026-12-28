/**
 * Spanish translations — promote namespace
 *
 * This locale namespace carries the Spanish strings for the Create
 * descriptions page (the code keeps the name "promote"): a description
 * creation task's bar, the approved-entries table and its
 * reference-code pattern, the reviewer's list of the descriptions to
 * create, the workspace's view of description creation, and the
 * manifests still to be written.
 *
 * @version v0.12.0
 */
export default {
  heading: {
    title: "Crear descripciones",
  },
  approved_entries_one: "{{count}} entrada aprobada",
  approved_entries_other: "{{count}} entradas aprobadas",
  volume: {
    empty: "Ningún volumen tiene entradas aprobadas que aún no tengan descripción.",
  },
  table: {
    selectAll: "Seleccionar todo",
    deselectAll: "Deseleccionar todo",
    col: {
      title: "Título",
      pages: "Páginas",
      refCode: "Código de referencia",
      status: "Estado",
    },
    children_one: "{{count}} entrada subordinada",
    children_other: "{{count}} entradas subordinadas",
  },
  refCode: {
    patternLabel: "Patrón de código de referencia",
    prefixPlaceholder: "Prefijo (p. ej., d)",
    applyPattern: "Aplicar patrón",
  },
  status: {
    alreadyPromoted: "Descripción creada",
  },
  summary: {
    heading: "Descripciones por crear",
  },
  reviewer: "Revisión: {{name}}",
  approvers: "Aprobación: quien administra los registros o el espacio de trabajo",
  reviewFirstLine: "Fisqua solo crea las descripciones cuando alguien que administra los registros o el espacio de trabajo aprueba la tarea.",
  submitApplies: "Cuando envíes el trabajo, Fisqua creará las descripciones y sus manifiestos.",
  approveLine: "Cuando apruebes, Fisqua creará las descripciones y sus manifiestos.",
  stageDone: "Cuando todas las entradas del volumen estén listas, el volumen queda en la etapa de catalogación Descripciones creadas.",
  parentLabel: "Descripción superior:",
  colNewCode: "Código de referencia nuevo",
  colFields: "Campos que se copian",
  editNoteLabel: "Por qué cambiaste los códigos",
  entriesChosen_one: "{{count}} entrada seleccionada",
  entriesChosen_other: "{{count}} entradas seleccionadas",
  cap: "Hasta 200 entradas aprobadas de un mismo volumen",
  promoteThese: "Crear las descripciones de estas entradas",
  manifestsPending_one: "{{count}} descripción de este volumen aún no tiene manifiesto.",
  manifestsPending_other: "{{count}} descripciones de este volumen aún no tienen manifiesto.",
  retryManifests: "Crear los manifiestos que faltan",
  manifestsPendingWorkspace_one: "{{count}} descripción de este espacio de trabajo aún no tiene manifiesto.",
  manifestsPendingWorkspace_other: "{{count}} descripciones de este espacio de trabajo aún no tienen manifiesto.",
  pendingReason: {
    no_pages: "No hay páginas que mostrar",
    no_entry: "Ya no existe la entrada con la que se creó la descripción",
    write_failed: "Falló el último intento de crear el manifiesto",
    busy: "Fisqua estaba creando un manifiesto en el mismo lugar; vuelve a intentarlo para crear este.",
    code_changed: "Se cambió el código de referencia de la descripción; vuelve a intentarlo para crear el manifiesto con el código nuevo.",
    deferred: "Fisqua crea un número limitado de manifiestos cada vez; vuelve a intentarlo para crear este.",
  },
  makeTask: "Crear una tarea",
  workspace: {
    tasks: "Tareas de creación de descripciones",
    noTasks: "No hay ninguna tarea abierta de creación de descripciones.",
    volumes: "Volúmenes con entradas aprobadas",
    toWrite: "Manifiestos por crear",
    noneToWrite: "No falta ningún manifiesto.",
  },
  untyped: {
    heading: "Entradas aprobadas sin tipo",
    line: "No se pueden crear las descripciones de estas entradas hasta que se les asigne un tipo.",
    page: "p. {{page}}",
    reason: "Sin tipo asignado",
  },
  refusedRoles: {
    heading: "Roles que ya no están aprobados",
    line: "En estas entradas hay personas o lugares vinculados con un rol que la federación ya no aprueba. Cambia el rol en la entrada antes de crear las descripciones.",
  },
  error: {
    generic:
      "No se pudieron crear las descripciones. Intenta de nuevo o avísale a quien administra el espacio.",
    record_changed:
      "Se modificó una entrada o un código después de que se envió el trabajo. Devuelve la tarea para que se revisen de nuevo los códigos.",
    invalid_result:
      "Revisa los códigos: cada uno debe ser distinto de los demás, no estar en uso en este espacio de trabajo y tener solo letras, números y guiones.",
    entry_too_large:
      "La entrada “{{title}}” tiene demasiado texto para una sola descripción. Devuelve la tarea para que se acorte la entrada o se quite de la selección.",
    no_pages:
      "La entrada “{{title}}” no tiene páginas. Devuelve la tarea para que se quite la entrada de la selección o se corrijan sus páginas.",
    role_refused:
      "En la entrada “{{title}}” hay una persona o un lugar vinculado con un rol que ya no está aprobado ({{roles}}). Devuelve la tarea para que se cambie el rol en la entrada.",
    link_not_visible:
      "La entrada “{{title}}” está vinculada a una persona o un lugar que ya no está disponible en este espacio de trabajo. Quien coordina el proyecto o administra el espacio de trabajo puede quitar el vínculo en la entrada, donde se muestra sin el nombre.",
    approved_elsewhere:
      "Otra aprobación de esta tarea se guardó antes que la tuya, así que la tuya no tuvo efecto. Las descripciones se crearon, pero Fisqua no pudo contar cuántos manifiestos faltan por crear.",
    approved_elsewhere_one:
      "Otra aprobación de esta tarea se guardó antes que la tuya, así que la tuya no tuvo efecto. Las descripciones se crearon y falta crear 1 manifiesto.",
    approved_elsewhere_other:
      "Otra aprobación de esta tarea se guardó antes que la tuya, así que la tuya no tuvo efecto. Las descripciones se crearon y faltan {{count}} manifiestos por crear.",
    submitted_elsewhere:
      "Otro envío de esta tarea se guardó antes que el tuyo, así que el tuyo no tuvo efecto. Las descripciones se crearon, pero Fisqua no pudo contar cuántos manifiestos faltan por crear.",
    submitted_elsewhere_one:
      "Otro envío de esta tarea se guardó antes que el tuyo, así que el tuyo no tuvo efecto. Las descripciones se crearon y falta crear 1 manifiesto.",
    submitted_elsewhere_other:
      "Otro envío de esta tarea se guardó antes que el tuyo, así que el tuyo no tuvo efecto. Las descripciones se crearon y faltan {{count}} manifiestos por crear.",
    destination_changed:
      "No se crearon los manifiestos que faltan: se habían preparado para un lugar de almacenamiento que ya no es el de este espacio de trabajo. Pídele al equipo de Fisqua que los traslade.",
    tenant_destination_unset:
      "No se pueden crear las descripciones: este espacio de trabajo aún no tiene definido dónde guardar los manifiestos. Pídele al equipo de Fisqua que lo configure.",
  },
} as const;

// @version v0.12.0
