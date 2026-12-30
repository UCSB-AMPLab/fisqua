/**
 * Spanish translations — threads namespace
 *
 * This locale namespace carries the Spanish strings (Colombian Spanish,
 * tú-form) for comment threads on records: the Comments page of a
 * description, a repository, an entity or a place, the link to it in the
 * record's header, the list of open threads of the workspace, the page of
 * the task made from a thread, and the comments on a task.
 *
 * @version v0.12.0
 */
export default {
  title: "Comentarios",
  intro: "Conversa sobre este registro con las demás personas que trabajan en él. Los comentarios nunca se publican.",
  openCount_one: "{{count}} hilo abierto",
  openCount_other: "{{count}} hilos abiertos",
  startLabel: "Abre un hilo",
  start: "Abrir hilo",
  replyLabel: "Responde en este hilo",
  replyReopens: "Si respondes, el hilo se reabre.",
  reply: "Responder",
  resolve: "Marcar como resuelto",
  reopen: "Reabrir",
  resolved: "Resueltos ({{n}})",
  resolvedBy: "{{name}} lo marcó como resuelto el {{date}}",
  resolvedOn: "Resuelto el {{date}}",
  workspace: "Hilo del espacio de trabajo {{name}}",
  noOpen: "Este registro no tiene hilos abiertos.",
  deleteThread: "¿Eliminar todo el hilo?",
  error: {
    length: "El comentario debe tener entre 1 y 2.000 caracteres.",
    gone: "Alguien eliminó este hilo. Vuelve a cargar la página para ver los que hay ahora.",
    forbidden: "No puedes cambiar este comentario.",
    in_task: "Este hilo tiene una tarea abierta. Se marcará como resuelto cuando alguien la termine.",
    not_made: "No se creó la tarea. Vuelve a cargar la página: es posible que el hilo ya esté resuelto o ya tenga una tarea.",
    closed: "Esta tarea ya está cerrada: no se pueden agregar comentarios ni cambiar los que hay.",
  },
  turnIntoTask: "Convertir en tarea",
  leaveInBacklog: "Nadie por ahora: dejarla en Pendientes",
  instruction: "Qué hay que hacer (opcional)",
  instructionHint: "Lo que escribas se agregará al hilo como respuesta.",
  createTask: "Crear tarea",
  taskOpenHint: "El hilo se marcará como resuelto cuando alguien termine esta tarea.",
  task: {
    madeBy: "Creada por {{name}}",
    reviewer: "Revisión: {{name}}",
    thread: "Hilo de comentarios",
    openThread: "Responder en el hilo",
    done: "Qué se hizo",
    doneLabel: "Describe lo que hiciste",
    finish: "Terminar la tarea",
    finishHint: "El hilo también se marcará como resuelto.",
    reviewHint: "El hilo sigue abierto hasta que alguien apruebe tu trabajo.",
    approveHint: "El hilo también se marcará como resuelto.",
    withdraw: "Retirar la tarea",
    withdrawLabel: "Por qué la retiras",
    withdrawHint: "El hilo seguirá abierto.",
    withdrawnBy: "Retirada por {{name}}",
  },
  // Los comentarios de una tarea.
  onTask: {
    intro: "Conversa sobre esta tarea con las demás personas que pueden abrirla. Los comentarios nunca se publican.",
    label: "Escribe un comentario",
    add: "Agregar comentario",
    none: "Esta tarea no tiene comentarios.",
    closed: "La tarea ya está cerrada. Puedes leer los comentarios, pero no agregar más.",
  },
  list: {
    title: "Hilos abiertos",
    intro: "Hilos de comentarios que todavía no se han marcado como resueltos. Están ordenados por su última actividad, de la más reciente a la más antigua.",
    empty: "No hay hilos abiertos.",
    empty_filtered: "No hay hilos abiertos sobre registros de este tipo.",
    type: "Tipo de registro:",
    all_types: "Todos",
    apply: "Filtrar",
  },
  type: {
    description: "Descripción",
    repository: "Repositorio",
    entity: "Entidad",
    place: "Lugar",
  },
  column: {
    record: "Registro",
    thread: "Hilo",
    author: "Abierto por",
    replies: "Respuestas",
    last: "Última actividad",
  },
} as const;

// @version v0.12.0
