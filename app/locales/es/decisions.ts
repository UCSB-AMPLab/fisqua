/**
 * Spanish translations — decisions namespace
 *
 * This module deals with the Spanish strings for the Duplicates and
 * Vocabulary pages of the Authorities section (Duplicados, Términos propuestos),
 * for the page of a possible duplicate's task, for the merge and
 * confirmation windows they share, and for the comments on tasks and
 * records. Colombian Spanish, tú-form, composed from meaning rather than
 * translated phrase-by-phrase; type labels follow the entities module's
 * established terminology.
 *
 * @version v0.12.0
 */
export default {
  // The two pages of the Authorities section
  duplicatesIntro: "Pares de registros que podrían corresponder a la misma persona, familia o entidad corporativa, o al mismo lugar. Cada par se resuelve en una tarea.",
  duplicatesTasksOff: "Las tareas están desactivadas en este espacio de trabajo, así que por ahora nadie puede resolver estos pares.",
  vocabularyIntro: "Estos términos se propusieron para el vocabulario y esperan revisión. Puedes aprobar cada uno, rechazarlo o fusionarlo con un término ya aprobado.",

  // Duplicates: the filter, and the pairs answered in a closed task
  filterOpen: "Sin resolver",
  filterRuled: "Resueltos",
  countAnswered_one: "{{count}} par resuelto en esta página",
  countAnswered_other: "{{count}} pares resueltos en esta página",
  emptyRuledHeading: "Aún no hay pares resueltos",
  ruledOn: "Resuelto el {{date}}",

  // Record types
  typePerson: "Persona",
  typeFamily: "Familia",
  typeCorporate: "Entidad corporativa",
  typePlace: "Lugar",

  // The ask panel and the comment thread of a card
  suggestedActionEyebrow: "Acción sugerida",
  commentsHeading: "Comentarios",

  // The page of a heading's task
  evidenceSeeAll: "Ver todos en la búsqueda",
  externalHeading: "Coincidencias externas",

  // Comment attribution pills
  pillSystem: "Sistema",
  quoteSource: "Citado del catálogo de este espacio de trabajo",

  // Windows
  cancel: "Cancelar",

  errorGeneric: "La decisión no se guardó.",

  addComment: "Agregar un comentario",

  // Acciones sobre comentarios: editar es solo del autor, eliminar es
  // del autor o de un admin, y el botón de eliminar pide un segundo
  // clic de confirmación en vez de abrir un diálogo — eliminar un
  // comentario no es una decisión.
  commentEdit: "Editar",
  commentDelete: "Eliminar",
  commentDeleteArmed: "¿Eliminar?",
  commentEdited: "Editado",
  commentSave: "Guardar",
  commentError: "El comentario no se guardó.",
  commentDeleteError: "El comentario no se eliminó.",

  rejectReasonLabel: "Motivo (opcional)",

  // Duplicates
  dupTypeEntities: "Entidades",
  dupTypePlaces: "Lugares",
  dupDismissedNote:
    "Los pares que se resolvieron como registros distintos no vuelven a esta lista.",

  // Tarjeta de par duplicado. El escaneo pregunta — nunca recomienda
  // sobre identidad — así que el panel usa la ceja de pregunta, no
  // "Acción sugerida". La línea de carga separa la evidencia (prosa de
  // procedencia) de la consecuencia (cuántas descripciones dependen de
  // la forma).
  askQuestionEyebrow: "La pregunta",
  pairLoad_one: "{{formattedCount}} descripción nombra esta forma",
  pairLoad_other: "{{formattedCount}} descripciones nombran esta forma",
  pairLoadNone: "Aún no hay descripciones asociadas",

  // Tarjeta de término de vocabulario: dos paneles para leer las dos
  // formas lado a lado; la línea de carga lleva el uso por entidades,
  // la consecuencia de fusionar un término.
  vocabIncomingLabel: "En espera de revisión",
  vocabExistingLabel: "Ya está en el vocabulario",
  vocabLoad_one: "{{formattedCount}} entidad usa esta forma",
  vocabLoad_other: "{{formattedCount}} entidades usan esta forma",
  vocabLoadNone: "Ninguna entidad usa esta forma todavía",
  keepOwnTerm: "Conservar como término propio",
  mergeIntoExisting: "Fusionar con el término existente",

  // Página de colación del par
  collationFieldLabel: "Campo",

  // Confirmación de fusión: la dirección se elige AQUÍ, y las
  // etiquetas de destino cambian con la selección para que el
  // resultado de ambos registros se lea antes de confirmar. El texto
  // nunca sugiere que se pueda deshacer.
  mergeDirectionLabel: "Qué registro sobrevive",
  mergeSurvives: "Sobrevive",
  mergeRetired: "Retirado",
  mergeModalBody:
    "Un registro sobrevive y conserva su código. El otro se retira: su forma de nombre queda como variante en el registro que sobrevive, y todas las descripciones que le apuntaban se trasladan a este. Esto no se puede deshacer.",
  mergeConfirm: "Fusionar registros",

  // Contexto y preguntas de la tarjeta de par. La pregunta nombra lo
  // que los dos registros tendrían que ser para que la fusión sea
  // correcta; si los dos lados difieren de tipo, la forma genérica
  // pregunta por el registro.
  pairContext: "Dos registros responden a este nombre",
  pairQuestion_person: "¿Son la misma persona?",
  pairQuestion_family: "¿Son la misma familia?",
  pairQuestion_corporate: "¿Son la misma entidad corporativa?",
  pairQuestion_place: "¿Son el mismo lugar?",
  pairQuestion_generic: "¿Son el mismo registro?",

  // Líneas de dirección: una consecuencia mecánica en el tono más
  // discreto de la tarjeta, nunca una recomendación. La forma desigual
  // lleva el código del sobreviviente en mono mediante un span <0>.
  dirEven:
    "Ninguno de los dos registros tiene descripciones: tú eliges qué código sobrevive.",
  dirUneven_one:
    "Fusionar conservaría <0>{{code}}</0>: {{formattedCount}} descripción apunta a él.",
  dirUneven_other:
    "Fusionar conservaría <0>{{code}}</0>: {{formattedCount}} descripciones apuntan a él.",

  // Fusión: título del diálogo y textos guía del motivo por tipo.
  mergeModalTitle: "¿Fusionar los dos registros de {{name}}?",

  // Filas de pares resueltos
  ruledPairMerged: "Fusionados: sobrevivió {{code}}",
  ruledPairKeptBoth: "Se conservaron ambos",

  // Procedencia ausente en el panel y mensajes del par
  pairProvNone: "Sin procedencia registrada.",

  // Filas de contexto de la página del par: las descripciones que
  // nombran cada registro, a quién y qué más nombran, y de dónde salió
  // el registro. Las fechas llegan ya formateadas; las líneas de origen
  // dicen solo lo que está registrado.
  pairRowNamedIn: "Aparece en",
  pairRowEntities: "Entidades en las mismas descripciones",
  pairRowPlaces: "Lugares en las mismas descripciones",
  pairRowOrigin: "Origen",
  pairAsRecorded: "Figura como “{{name}}”",
  pairMoreDescriptions_one: "y {{formattedCount}} más",
  pairMoreDescriptions_other: "y {{formattedCount}} más",
  pairOriginImport: "Importado por {{user}} el {{date}}, en la ejecución “{{message}}”",
  pairOriginImportOther: "Importado el {{date}}, en una ejecución de otro espacio de trabajo",
  pairOriginFile: "Archivo: {{filename}}",
  pairOriginCreatedBy: "Creado por {{user}} el {{date}}",
  pairOriginPipeline: "Creado por el proceso automático de identificación de entidades el {{date}}",
  pairOriginPipelineDecision: "Criterio: {{decision}}",
  pairOriginPipelineMentions_one: "{{formattedCount}} mención en las fuentes que analizó el proceso",
  pairOriginPipelineMentions_other: "{{formattedCount}} menciones en las fuentes que analizó el proceso",
  pairOriginSplitFrom: "Dividido a partir de {{name}} por {{user}} el {{date}}",
  pairOriginAbsorbed_one: "{{formattedCount}} registro fusionado con este",
  pairOriginAbsorbed_other: "{{formattedCount}} registros fusionados con este",
  pairOriginLegacy: "Identificadores anteriores",
  pairOriginRowCreated: "Registro creado el {{date}}",
  pairOriginNone: "Fisqua no tiene constancia de cómo se creó este registro.",

  // Tarjetas de términos cercanos del vocabulario. La procedencia es
  // deliberadamente sobria: el estado es el dato que importa, y las
  // cifras llevan el peso.
  vocabContext: "Término de materia en espera de revisión",
  vocabIncomingProv: "Propuesto para el vocabulario; aún sin aprobar.",
  vocabExistingProv: "Aprobado como término de materia.",
  vocabSuggestedMerge: 'Fusionar con “{{term}}”',
  vocabDirection: "La fusión conserva {{term}}, la forma aprobada.",
  vocabKeepModalTitle: '¿Conservar “{{term}}” como término propio?',
  vocabKeepModalBody:
    "El término se aprueba y entra al vocabulario como forma propia, junto al término existente.",
  whyOwnTerm: "Por qué es una materia aparte",
  vocabMergeModalTitle: "¿Fusionar las dos formas de esta materia?",
  vocabMergeModalBody:
    "Una forma sobrevive como el término de materia. La otra se retira: todas las entidades clasificadas con ella pasan a la forma que sobrevive. Esto no se puede deshacer.",
  whySameSubject: "Por qué son la misma materia",

  // Posibles duplicados como tareas: la selección de la lista, la línea
  // de la tarea y la página de la tarea de un par (`pairTask`).
  selectedPairs_one: "{{count}} par seleccionado",
  selectedPairs_other: "{{count}} pares seleccionados",
  clearSelection: "Limpiar selección",
  makeTasks_one: "Crear {{count}} tarea",
  makeTasks_other: "Crear {{count}} tareas",
  makeATask: "Crear una tarea",
  openTask: "Abrir la tarea",
  pairTask: {
    goneMergedInto: "El registro {{code}} se fusionó con {{survivor}}.",
    goneMerged: "El registro {{code}} se fusionó con otro.",
    goneDeleted: "Se eliminó el registro {{code}}.",
    sourcesWithheld: "Las fuentes no se muestran porque es posible que mencionen un registro que no puedes abrir.",
    madeBy: "Tarea creada por",
    sectFacts: "Hechos que respaldan este par",
    sectRecords: "Los dos registros",
    sectAnswer: "Tu respuesta",
    outMerge_person: "La misma persona: fusionar",
    outMerge_place: "El mismo lugar: fusionar",
    outMerge_generic: "El mismo registro: fusionar",
    outMergeHelp: "Fisqua conserva uno de los registros y le pasa las descripciones del otro. Para cada registro, indica un hecho y cita una descripción.",
    outMergeHelpPlace: "Fisqua conserva uno de los registros y le pasa las descripciones del otro.",
    outApart_person: "Personas distintas: conservar ambos",
    outApart_place: "Lugares distintos: conservar ambos",
    outApart_generic: "Registros distintos: conservar ambos",
    outApartHelp: "Fisqua deja los dos registros como están y saca el par de la lista.",
    outUnsure: "Todavía no está claro",
    outUnsureHelp: "Fisqua deja el par en la lista. En la nota, explica qué haría falta para resolverlo.",
    survivor: "El registro que sobrevive",
    evidence: "Evidencia",
    noteLabel: "Nota para quien revisa",
    reviewFirst: "Fisqua solo modifica los registros cuando la administración de la federación aprueba tu respuesta.",
    reviewFirstWorkspace: "Fisqua solo modifica los registros cuando se aprueba tu respuesta.",
    proposed: "Respuesta propuesta",
    submittedBy: "Enviada por",
    approveLine: "Al aprobar, confirmas la fusión en una ventana y Fisqua fusiona los dos registros.",
    makeSplitTask: "Crear una tarea de división",
    refused_already_merged: "Mientras tanto, uno de los registros se fusionó con otro. Devuelve la tarea o retírala.",
    refused_already_ruled: "Mientras tanto, en otra tarea se resolvió conservar ambos registros. Devuelve la tarea o retírala.",
    notFound: "par no encontrado",
    refused_evidence_refused: "La evidencia ya no es válida: una de las descripciones citadas dejó de estar vinculada a su registro.",
    refused_link_collision: "Si se hiciera la fusión, una descripción quedaría vinculada dos veces a la misma persona con el mismo rol.",
    refused_record_changed: "Los registros cambiaron después de que se envió la respuesta. Devuelve la tarea para que se vuelva a responder.",
    refused_not_allowed: "Solo pueden aprobar una fusión o una división las personas con el rol de Administrador/a de autoridades o de Administrador/a del espacio de trabajo o, si los registros son compartidos, la administración de la federación.",
  },
} as const;

/* @version v0.12.0 */
