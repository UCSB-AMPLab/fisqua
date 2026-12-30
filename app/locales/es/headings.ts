/**
 * Spanish translations — headings namespace
 *
 * This locale namespace carries the Spanish strings (Colombian Spanish,
 * tú-form) for the page of a heading from a subject index: what the
 * index says of it, the manuscript it cites, the four answers with their
 * fields, the answer given, and why a move is refused.
 *
 * @version v0.12.0
 */
export default {
  proposed: "Tipo sugerido según el índice: {{type}}",
  type: {
    topic: "Tema",
    corporate: "Entidad corporativa",
    person: "Persona",
    family: "Familia",
    place: "Lugar",
  },
  uncertain: "La sugerencia es dudosa",
  filedBy: "Origen: {{name}}",
  filingName: "Nombre para ordenar en el índice:",
  indexSays: "Lo que dice el índice",
  manuscript: "Manuscrito citado",
  noManuscript: "El índice no cita ningún manuscrito en este encabezado.",
  manuscriptUnknown: "El índice cita {{code}}, pero ninguna descripción de este espacio de trabajo tiene ese código de referencia.",
  similar: "Registros parecidos",
  noSimilar: "En este espacio de trabajo no hay registros con un nombre parecido.",
  mentions: "Descripciones que mencionan este encabezado",
  mentionsRelated: "Descripciones que mencionan términos relacionados",
  noMentions: "Ninguna descripción menciona este encabezado.",
  answerTitle: "¿Qué es este encabezado?",
  answerGiven: "Respuesta",
  option: {
    create: "Crear un registro",
    link: "Ya tiene registro",
    topic: "Dejarlo como tema",
    not_needed: "El encabezado no se necesita",
  },
  optionHint: {
    create: "Es una persona, familia, entidad corporativa o lugar que todavía no tiene registro.",
    link: "Elige el registro de esa persona, familia, entidad corporativa o lugar. El manuscrito citado quedará vinculado a ese registro.",
    topic: "Es un tema, no una persona ni una entidad ni un lugar. Se guarda la forma del nombre y no se crea ningún registro.",
    not_needed: "No hay que hacer nada con él.",
  },
  outside: "Marca las coincidencias externas que quieras guardar con el registro",
  confirmNew: "Es otra persona, otra entidad u otro lugar: crear un registro nuevo de todos modos",
  chooseRecord: "Registro",
  searchEntity: "Buscar personas, familias y entidades corporativas",
  searchPlace: "Buscar lugares",
  chosen: "Elegiste: {{name}}",
  citedOptional: "Déjalo vacío si no sabes a qué manuscrito se refiere el índice. En ese caso no se creará ningún vínculo.",
  citedMissing: "La descripción del manuscrito citado en esta respuesta ya no existe.",
  citedReplace: "Escribe el código de referencia de otra descripción.",
  citedReplaceOrRemove: "Escribe el código de referencia de otra descripción o quita el manuscrito.",
  citedRemove: "Quitar el manuscrito",
  reviewerWhileEditing: "Para cambiar quién revisa, primero cancela la edición de la respuesta.",
  topicName: "Forma del nombre",
  reason: "Por qué no se necesita",
  required: "Obligatorio",
  submit: "Terminar la tarea",
  finishHint: "Tu respuesta se aplicará apenas termines la tarea.",
  reviewHint: "Alguien que administre las autoridades revisará tu respuesta antes de que se aplique.",
  stewardsHint: "Como toda la federación comparte los registros, su administración revisa cada registro nuevo antes de que se cree.",
  cancel: "Cancelar",
  approveHint: "La respuesta se aplicará cuando la apruebes.",
  approveNotYours: "Puedes devolver esta respuesta, pero solo la puede aprobar alguien que administre las autoridades.",
  editNote: "Por qué cambiaste la respuesta",
  recordMade: "Registro creado",
  recordLinked: "Registro que ya existe",
  link: {
    made: "El manuscrito quedó vinculado al registro.",
    present: "El manuscrito ya estaba vinculado al registro.",
    none: "No se vinculó ningún manuscrito al registro.",
  },
  role: "Rol en el manuscrito citado",
  refused: {
    generic: "No se pudo hacer. Vuelve a cargar la página e inténtalo de nuevo.",
    changed: "Otra persona cambió esta tarea. Vuelve a cargar la página.",
    not_allowed: "No puedes hacer esto en esta tarea.",
    steward_required: "Solo la administración de la federación puede revisar esta respuesta.",
    note_required: "Primero escribe una nota.",
    invalid_result: "La respuesta está incompleta. Revisa los campos.",
    record_exists: "Ya hay un registro de este tipo con este nombre. Si es el mismo, elige “Ya tiene registro”.",
    no_code_prefix: "Este espacio de trabajo todavía no tiene un prefijo para los códigos de los registros nuevos. Pídele a un operador de Fisqua que lo defina.",
    record_changed: "El registro o sus vínculos cambiaron después de que abriste la página. No se guardó nada. Vuelve a cargar la página e inténtalo de nuevo.",
    subject_not_found: "No se encuentra el manuscrito citado.",
    evidence_refused: "Ese rol no está entre los aprobados.",
  },
} as const;

// @version v0.12.0
