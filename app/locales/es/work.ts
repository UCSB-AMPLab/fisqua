/**
 * Spanish translations — work namespace
 *
 * This locale namespace carries the Spanish strings for tasks: the name
 * of each kind of task, which the notification digest and the task
 * screens show beside the subject's label; the name of each state a
 * task moves through; what a task card and a list row say; and the
 * pages of the common home: a project's backlog and its new-task
 * dialog, the work board, To review and My work.
 *
 * @version v0.12.0
 */
export default {
  kind: {
    cataloguing: {
      segmentation: "Segmentación",
      description: "Descripción",
      promotion: "Creación de descripciones",
    },
    records: {
      reading: "Lectura",
      "name-form": "Forma del nombre",
      "follow-up": "Seguimiento a un comentario",
    },
    authorities: {
      reading: "Lectura (autoridades)",
      "name-form": "Forma del nombre (autoridades)",
      "duplicate-pair": "Posible duplicado",
      split: "División de un registro",
      proposal: "Propuesta de registro",
      "follow-up": "Seguimiento a un comentario",
      heading: "Encabezado del índice de materias",
    },
    capture: {
      qc: "Revisión de capturas",
      "page-check": "Revisión de páginas",
    },
  },
  // Kinds whose names are the same, as the board's filter lists them.
  kindFilter: {
    records: { "follow-up": "Seguimiento a un comentario (registros)" },
    authorities: { "follow-up": "Seguimiento a un comentario (autoridades)" },
  },
  step: {
    createDescriptions: "Crear descripciones",
  },
  stage: {
    cataloguing: {
      descriptionsCreated: "Descripciones creadas",
    },
  },
  state: {
    backlog: "Pendiente",
    assigned: "Asignada",
    in_progress: "En curso",
    in_review: "En revisión",
    sent_back: "Devuelta",
    done: "Terminada",
    withdrawn: "Retirada",
  },
  card: {
    entry: "{{type}}, p. {{page}}",
    entry_untyped: "Entrada, p. {{page}}",
    review_by: "Revisión:",
    no_reviewer: "Revisión: sin asignar",
    reviewer_pool: "Revisión: la administración de la federación",
    not_assigned: "Sin asignar",
    days_in_state_one: "{{count}} día en este estado",
    days_in_state_other: "{{count}} días en este estado",
    today: "Hoy",
  },
  action: {
    take: "Tomar",
    assign: "Asignar",
    open: "Abrir",
    review: "Revisar",
  },
  reviewer: {
    change: "Cambiar quién revisa",
    anyone: "Cualquier persona que pueda revisar la tarea",
    cannot: "{{name}} ya no puede revisar esta tarea. Elige a otra persona.",
  },
  backlog: {
    title: "Pendientes",
    empty: "No hay tareas sin asignar.",
    board_line_one: "{{count}} tarea más está en el tablero de trabajo.",
    board_line_other: "{{count}} tareas más están en el tablero de trabajo.",
    open_board: "Abrir el tablero",
    selected_one: "{{count}} seleccionada",
    selected_other: "{{count}} seleccionadas",
    assign_selected_one: "Asignar {{count}} tarea",
    assign_selected_other: "Asignar {{count}} tareas",
    select_row: "Seleccionar {{label}}",
    select_all: "Seleccionar todas",
  },
  new: {
    pairs: "Pares",
    project: "Proyecto",
    stewards: "La administración de la federación",
    stewardsWhy: "Como toda la federación comparte estos registros, el trabajo lo revisa su administración.",
    title: "Nueva tarea",
    kind: "Tipo de tarea",
    volume: "Volumen",
    pick_volume: "Elige un volumen",
    no_volumes: "Este proyecto no tiene volúmenes listos para este tipo de tarea.",
    entries: "Entradas",
    chosen_one: "{{count}} seleccionada",
    chosen_other: "{{count}} seleccionadas",
    select_all: "Seleccionar todas",
    loading: "Cargando entradas…",
    open_task: "Tarea abierta",
    prepare: "Preparar estas entradas para la descripción",
    prepare_hint: "Todavía no están en descripción. Al crear las tareas, Fisqua las prepara primero.",
    assign_to: "Asignar a",
    leave_in_backlog: "Nadie por ahora: dejarlas en Pendientes",
    reviewer: "Quién revisa",
    no_reviewer: "Sin asignar",
    no_reviewer_standing: "Todavía nadie tiene el rol de Revisor/a.",
    summary_one: "Se creará {{count}} tarea.",
    summary_other: "Se crearán {{count}} tareas.",
    summary_skip_one: "{{count}} entrada ya tiene una tarea abierta y se omitirá.",
    summary_skip_other: "{{count}} entradas ya tienen una tarea abierta y se omitirán.",
    create_one: "Crear {{count}} tarea",
    create_other: "Crear {{count}} tareas",
  },
  result: {
    filed_one: "Se creó {{count}} tarea.",
    filed_other: "Se crearon {{count}} tareas.",
    assigned_one: "Se asignó {{count}} tarea.",
    assigned_other: "Se asignaron {{count}} tareas.",
    skipped_one: "Se omitió {{count}}.",
    skipped_other: "Se omitieron {{count}}.",
    not_for_volunteers: "Este tipo de tarea no se puede asignar a una persona voluntaria.",
    failed: "No se pudo hacer. Vuelve a cargar la página e inténtalo de nuevo.",
  },
  board: {
    title: "Tablero de trabajo",
    filter_workspace: "Espacio de trabajo:",
    all_workspaces: "Todos los espacios de trabajo",
    filter_project: "Proyecto:",
    filter_kind: "Tipo:",
    filter_person: "Asignada a:",
    all: "Todos",
    anyone: "Cualquiera",
    show_closed: "Mostrar tareas cerradas",
    no_tasks: "Sin tareas",
    more_one: "{{count}} más",
    more_other: "{{count}} más",
  },
  review: {
    title: "Por revisar",
    named: "Para ti",
    pool: "Abiertas a quien tenga el rol de Revisor/a y a la coordinación del proyecto",
    none: "Nada en espera.",
  },
  mine: {
    title: "Mi trabajo",
    to_do: "Por hacer",
    in_progress: "En curso",
    waiting: "Esperan revisión",
    nothing_to_do: "No tienes nada por hacer en este momento.",
    nothing_in_progress: "Nada en curso.",
    nothing_waiting: "Nada en espera de revisión.",
    backlog_line_one: "Hay {{count}} tarea sin asignar en {{project}}.",
    backlog_line_other: "Hay {{count}} tareas sin asignar en {{project}}.",
    open_backlog: "Abrir Pendientes",
    sent_back_by: "Devuelta por {{name}}:",
    show_done: "Mostrar tareas terminadas",
    hide_done: "Ocultar tareas terminadas",
  },
} as const;

// @version v0.12.0
