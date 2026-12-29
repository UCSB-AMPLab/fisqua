/**
 * Traducciones al español — namespace descriptions (administración)
 *
 * This locale namespace deals with las etiquetas de la administración
 * para el formulario de descripción archivística estándar-consciente.
 * Un solo namespace con
 * sobreescrituras por estándar; claves por nombre de columna; las
 * secciones también se traducen vía i18n. Las claves planas
 * `field_X` / `section_X` de v0.3 se normalizan a claves anidadas
 * `fields.<columna>` / `sections.<id>`, con las sobreescrituras por
 * estándar como claves literales hermanas en el mismo nivel (p. ej.
 * `sections["context.dacs"]` junto a `sections.context`).
 *
 * Configuración keySeparator (verificada 2026-05-03 contra
 * `app/middleware/i18next.ts`): el proyecto NO establece
 * `keySeparator: false`, así que i18next usa el separador punto por
 * defecto. En ese modo, el resolver de i18next busca primero una
 * coincidencia literal de la clave antes de descender; almacenar la
 * sobreescritura como clave literal `"context.dacs"` resuelve
 * correctamente vía `t("sections.context.dacs")` sin romper
 * `t("sections.context")`. Esa es la forma que consume `tStd`
 * (`app/lib/i18n/standard-aware.ts`).
 *
 * Estilo: español colombiano (forma tú, sin voseo). Nunca `querés`,
 * `preferís`, `sabés`, `tenés`, `sos`; siempre `quieres`, `prefieres`,
 * `sabes`, `tienes`, `eres`.
 *
 * @version v0.12.0
 */
export default {
  // Página
  page_title: "Descripciones",
  new_description: "Nueva descripción",
  create_description: "Crear descripción",
  save_changes: "Guardar cambios",
  edit: "Editar",
  discard_changes: "Descartar cambios",
  back_to_descriptions: "Volver a descripciones",
  delete_description: "Eliminar descripción",
  delete_cancel: "Volver",
  move_button: "Mover...",
  move_title: "Mover descripción",
  move_subtitle: "Selecciona la nueva descripción superior de '{{title}}'.",
  move_confirm: "Confirmar movimiento",
  move_cancel: "Cancelar",
  add_child: "Agregar descripción subordinada",
  reorder: "Reordenar",
  breadcrumb_new: "Nueva descripción",
  breadcrumb_root: "Descripciones",
  empty_heading: "No hay descripciones",
  empty_body:
    "Agrega la primera descripción o importa registros existentes.",
  filter_placeholder: "Filtrar...",
  ref_code_helper:
    "Sugerido a partir de la descripción superior. Lo puedes editar.",
  parent_helper: "Descripción superior: {{parentTitle}}",
  level_required_helper:
    "El nivel “{{level}}” también exige estos campos. Los puedes ajustar después en la misma descripción.",

  // Orientación por campo: lo que la propia norma dice que es cada
  // elemento, citado textualmente. Se organiza por norma y NO hereda de
  // una norma a otra: ver FieldConfig.guidance en
  // app/lib/standards/types.ts, porque heredar equivaldría a atribuirle
  // a una norma palabras de otra. La cita viene del config, no de aquí.
  //
  // ISAD(G): Norma Internacional General de Descripción Archivística,
  // 2a ed. (Consejo Internacional de Archivos, Madrid, 2000), tomado
  // del "Objetivo" de cada elemento. Esta versión española es una
  // traducción de referencia, no un documento oficial; se transcribe
  // tal cual, corrigiendo únicamente los errores de digitalización del
  // ejemplar escaneado.
  guidance: {
    "referenceCode.isadg":
      "Identificar de un modo único la unidad de descripción y establecer el vínculo con la descripción que la representa.",
    "title.isadg": "Denominar la unidad de descripción.",
    "dateExpression.isadg":
      "Identificar y consignar la(s) fecha(s) de la unidad de descripción.",
    "descriptionLevel.isadg":
      "Identificar el nivel de organización de la unidad de descripción.",
    "extent.isadg":
      "Identificar y describir: a. la extensión física o lógica y b. el soporte de la unidad de descripción.",
    "creatorDisplay.isadg":
      "Identificar el productor o los productores de la unidad de descripción.",
    "scopeContent.isadg":
      "Proporcionar a los usuarios la información necesaria para apreciar el valor potencial de la unidad de descripción.",
    "provenance.isadg":
      "Proporcionar información sobre la historia de la unidad de descripción que sea significativa para su autenticidad, integridad e interpretación.",
    "arrangement.isadg":
      "Informar sobre la estructura interna, la ordenación y/o el sistema de clasificación de la unidad de descripción.",
    "accessConditions.isadg":
      "Informar sobre la situación jurídica y cualquier otra normativa que restrinja o afecte el acceso a la unidad de descripción.",
    "reproductionConditions.isadg":
      "Identificar cualquier tipo de restricción relativa a la reproducción de la unidad de descripción.",
    "language.isadg":
      "Identificar la(s) lengua(s), escritura(s) y sistemas de símbolos utilizados en la unidad de descripción.",
    "findingAids.isadg":
      "Identificar cualquier tipo de instrumento de descripción relativo a la unidad de descripción.",
    "locationOfOriginals.isadg":
      "En el caso de que la unidad de descripción esté formada por copias, indicar la existencia, localización, disponibilidad y/o eliminación de los originales.",
    "locationOfCopies.isadg":
      "Indicar la existencia, localización y disponibilidad de copias de la unidad de descripción.",
    "relatedMaterials.isadg": "Identificar las unidades de descripción relacionadas.",
    "publicationNote.isadg":
      "Identificar cualquier tipo de publicación que trate o esté basada en el uso, estudio o análisis de la unidad de descripción.",
    "notes.isadg":
      "Dar información que no haya podido ser incluida en ninguna de las otras áreas.",
    "processingInfo.isadg": "Explicar quién y cómo ha preparado la descripción.",
    // DACS: Describing Archives: A Content Standard, 2019.0.3 (Society
    // of American Archivists), del "Purpose and Scope" de cada elemento.
    // A diferencia de ISAD(G), DACS NO tiene edición en español: estas
    // son traducciones nuestras, que la licencia CC-BY permite como obra
    // derivada. "Atribuido" (nunca "atributado") traduce el "devised"
    // de DACS, siguiendo los "títulos atribuidos" de la ISAD(G) española
    // para que ambas normas usen el mismo término.
    "referenceCode.dacs":
      "Este elemento proporciona un identificador único para la unidad que se describe. El identificador puede constar de tres subelementos: un identificador local, un código del repositorio y un código del país.",
    "repositoryId.dacs":
      "Este elemento identifica el nombre y la ubicación del repositorio que custodia los materiales descritos.",
    "title.dacs":
      "Este elemento proporciona una palabra o frase por la cual se conoce o se puede identificar el material descrito. El título puede ser atribuido o formal.",
    "dateExpression.dacs":
      "Este elemento identifica y consigna la o las fechas relacionadas con la creación, reunión, acumulación y/o conservación y uso de los materiales descritos.",
    "extent.dacs":
      "Este elemento indica el volumen y la naturaleza física de los materiales descritos. Se expresa en dos partes: una cantidad y una expresión del volumen o del tipo de material.",
    "creatorDisplay.dacs":
      "Este elemento identifica las entidades, personas y familias vinculadas con la creación, reunión, acumulación y/o conservación y uso de los materiales descritos, para dejarlas debidamente documentadas y usarlas como puntos de acceso con los que los usuarios puedan buscar y recuperar los registros descriptivos.",
    "adminBiogHistory.dacs":
      "La historia administrativa o reseña biográfica aporta información relevante sobre las entidades, personas o familias que se identifican en el elemento Nombre del productor y que, por lo tanto, funcionan como puntos de acceso onomásticos.",
    "scopeContent.dacs":
      "Este elemento aporta información sobre la naturaleza de los materiales y las actividades que refleja la unidad descrita, para que los usuarios puedan juzgar su posible relevancia.",
    "accessConditions.dacs":
      "Este elemento aporta información sobre las restricciones de acceso derivadas de la naturaleza de la información contenida en los materiales descritos, como las que imponen el donante, el repositorio o requisitos legales o reglamentarios.",
    "language.dacs":
      "Este elemento identifica las lenguas, escrituras y sistemas de símbolos empleados en los materiales descritos, sobre todo en cuanto puedan afectar su uso.",
    "relatedMaterials.dacs":
      "Este elemento indica la existencia y la ubicación de materiales de archivo que, por su procedencia, su ámbito de actividad o su tema, guardan una relación estrecha con los materiales descritos, ya sea en el mismo repositorio, en otros repositorios o en otra parte.",
    "publicationNote.dacs":
      "Este elemento identifica las publicaciones que tratan sobre los materiales descritos o que se basan en su uso, estudio o análisis.",
    // El "Purpose and Scope" de 7.1 abarca todas las notas, así que aquí
    // se traduce la regla que cita el config, la 7.1.8.
    "processingInfo.dacs":
      "Consigna la información que pueda influir en cómo se interpretan los documentos o se entiende lo que dice el instrumento de descripción: lo que hicieron el archivista, los custodios o los productores de los documentos, o las convenciones del propio instrumento.",
    // RAD: Rules for Archival Description (Canadian Council of
    // Archives), capítulo 1, versión revisada de julio de 2008. El texto
    // de RAD tiene todos los derechos reservados, así que estos son
    // RESÚMENES nuestros, no citas: el config marca la norma con
    // `guidanceVerbatim: false` y la ayuda no pone comillas.
    "title.rad":
      "Transcribe el título formal que traen los propios documentos; si no lo traen, redacta uno.",
    "editionStatement.rad":
      "Transcribe la mención de edición del documento. Solo en el nivel de unidad documental simple.",
    "dateExpression.rad":
      "La fecha o las fechas de creación. En los niveles de agrupación se consignan las fechas de creación, no los datos de publicación.",
    "extent.rad":
      "Cuántas unidades físicas hay, en cifras arábigas, con la designación específica del tipo de material.",
    "dimensions.rad":
      "Las dimensiones del material, según las reglas de su clase.",
    "seriesStatement.rad":
      "El título de la serie del editor o del artista a la que pertenece el documento; no se trata de una serie archivística.",
    "adminBiogHistory.rad":
      "La historia de la entidad, la persona o la familia responsable de crear, acumular y usar los documentos.",
    "provenance.rad":
      "Los traspasos sucesivos de propiedad, custodia o control de los documentos, con sus fechas, hasta donde se puedan establecer. No se confunde con la historia del productor.",
    "scopeContent.rad":
      "Las funciones o actividades de las que provienen los documentos, la relación entre ellos, cómo están organizados y sus tipos documentales, además del periodo, la materia y el ámbito geográfico que abarcan.",
    "systemOfArrangement.rad":
      "La organización que ayuda a entender los documentos pero no cabe en alcance y contenido: una reorganización hecha por el productor, la ordenación hecha por el archivista, un cambio en el cuadro de clasificación.",
    "relatedMaterials.rad":
      "Grupos de documentos que están fuera de la unidad descrita y guardan una relación significativa con ella porque comparten la responsabilidad de su creación o el ámbito de actividad.",
    "notes.rad":
      "Información descriptiva que no cabe en ninguna otra área.",
  },
  guidance_source: "{{standard}} {{element}}",
  guidance_source_summary: "Según {{standard}} {{element}}",
  guidance_example_label: "p. ej.",
  // Ejemplos tomados de los bloques de Ejemplos de las propias normas.
  // Cada idioma usa los de su edición, así que el español muestra
  // ejemplos de archivos de habla hispana y no la traducción de uno en
  // inglés. Solo se incluyen los que se leen de un vistazo: los de
  // alcance y contenido ocupan un párrafo, así que ese campo lleva
  // únicamente el objetivo.
  guidance_example: {
    "referenceCode.isadg": "ES AGI CORREOS",
    "title.isadg": "Consejo de Inquisición",
    "dateExpression.isadg": "1752-1839",
    "descriptionLevel.isadg": "Fondo",
    "extent.isadg": "895 unidades de instalación",
    "creatorDisplay.isadg": "Consejo Real de España e Indias",
  },

  // Etiquetas de sección: identificadas por el id estable en
  // inglés desde los configs de estándar
  // (`app/lib/standards/{isadg,dacs,rad}.ts`). Las sobreescrituras
  // por estándar viven como claves literales hermanas (p. ej.
  // `"context.dacs"`) y se resuelven vía `tStd(t,
  // "sections.context", standard)`.
  sections: {
    // Compartidas (base ISAD(G) + solapamiento con DACS/RAD)
    identity: "Identificación",
    context: "Contexto",
    content: "Contenido y estructura",
    conditions: "Condiciones de acceso y uso",
    allied: "Materiales relacionados",
    notes: "Notas",
    bibliographic: "Datos bibliográficos",
    digital: "Objetos digitales",
    entities: "Entidades vinculadas",
    places: "Lugares vinculados",

    // Sobreescritura por estándar: DACS llama al bloque de contexto
    // "Nota biográfica/histórica" en lugar de "Contexto".
    "context.dacs": "Nota biográfica/histórica",

    // Etiquetas específicas de DACS
    description_control: "Control de la descripción",
    acquisition: "Información de adquisición y valoración",
    related_materials: "Materiales relacionados",
    conditions_access: "Condiciones de acceso y uso",

    // Etiquetas específicas de RAD
    edition: "Edición",
    // La sección RAD class-specific se renderiza vacía en v0.4 (no
    // hay columnas cartográficas/arquitectónicas/filatélicas tras
    // ver el encabezado de `app/lib/standards/rad.ts`).
    class_specific: "Detalles específicos por clase de material",
    dates_creation: "Fechas de creación",
    physical_description: "Descripción física",
    publishers_series: "Serie del editor",
    archival_description: "Descripción archivística",
    access_points: "Puntos de acceso",
  },

  // Etiquetas de campo: identificadas por el nombre de la
  // columna en `descriptions`. Las sobreescrituras por estándar como
  // claves literales hermanas en el mismo nivel.
  fields: {
    // Área de identificación
    referenceCode: "Código de referencia",
    localIdentifier: "Identificador local",
    legacyIds: "Identificadores anteriores",
    title: "Título",
    translatedTitle: "Título traducido",
    uniformTitle: "Título uniforme",
    descriptionLevel: "Nivel de descripción",
    resourceType: "Tipo de recurso",
    genre: "Género documental",
    repositoryId: "Repositorio",
    parentId: "Descripción superior",
    childCount: "Descripciones subordinadas",

    // Sobreescritura por estándar: RAD distingue "Title proper" de
    // títulos suministrados/paralelos (1.1B1 / 2.1B); ISAD(G) y DACS
    // usan el "Título" sin matices.
    "title.rad": "Título propio",

    // Fechas / extensión
    dateExpression: "Fecha(s)",
    dateStart: "Fecha de inicio",
    dateEnd: "Fecha de fin",
    dateCertainty: "Certeza de fecha",
    extent: "Extensión",
    dimensions: "Dimensiones",
    medium: "Soporte",

    // Contexto
    creatorDisplay: "Creador",
    provenance: "Historia custodial",
    adminBiogHistory: "Historia administrativa/biográfica",

    // Contenido y estructura
    scopeContent: "Alcance y contenido",
    systemOfArrangement: "Sistema de organización",
    physicalCharacteristics: "Características físicas",
    arrangement: "Organización",

    // Condiciones
    accessConditions: "Condiciones que rigen el acceso",
    reproductionConditions: "Condiciones que rigen la reproducción",
    language: "Idioma del material",

    // Materiales relacionados
    locationOfOriginals: "Localización de originales",
    locationOfCopies: "Localización de copias",
    "locationOfOriginals.isadg": "Existencia y localización de los originales",
    "locationOfCopies.isadg": "Existencia y localización de copias",
    relatedMaterials: "Unidades de descripción relacionadas",
    "relatedMaterials.dacs": "Materiales de archivo relacionados",
    "relatedMaterials.rad": "Grupos de documentos relacionados",
    relatedDescriptions: "Descripciones relacionadas",
    publicationNote: "Nota de publicaciones",
    findingAids: "Instrumentos de descripción",

    // Notas / citación
    notes: "Notas",
    internalNotes: "Notas internas",
    preferredCitation: "Citación preferida",

    // Control de la descripción
    processingInfo: "Nota del archivista",
    "processingInfo.dacs": "Información sobre el procesamiento",

    // Adquisición (DACS)
    acquisitionInfo: "Información de adquisición",

    // Bibliográficos
    imprint: "Pie de imprenta",
    editionStatement: "Mención de edición",
    seriesStatement: "Mención de serie",
    volumeNumber: "Número de volumen",
    issueNumber: "Número de ejemplar",
    pages: "Páginas",
    sectionTitle: "Título de sección",
    publicationTitle: "Título de la publicación",

    // Control de descripción
    descriptionsArchivists: "Archivistas",
    revisionHistory: "Historial de revisiones",
    languageOfDescription: "Idioma de la descripción",

    // Identificador DBE (referencia cruzada de autoridad RAD)
    dbeId: "Identificador DBE",

    // Sustituto digital
    iiifManifestUrl: "URL del manifiesto IIIF",
    manifestSha256: "SHA-256 del manifiesto IIIF",
    hasDigital: "Tiene sustituto digital",
  },

  // Vinculación de entidades/lugares
  add_entity: "Agregar entidad",
  add_place: "Agregar lugar",
  search_entity: "Buscar entidad...",
  search_place: "Buscar lugar...",
  role_label: "Rol",
  // Roles de entidad (deben coincidir con ENTITY_ROLES en lib/validation/enums.ts)
  role_creator: "Creador",
  role_author: "Autor",
  role_editor: "Editor",
  role_publisher: "Editor (publicación)",
  role_sender: "Remitente",
  role_recipient: "Destinatario",
  role_mentioned: "Mencionado",
  role_subject: "Tema",
  role_scribe: "Escribano",
  role_witness: "Testigo",
  role_notary: "Notario",
  role_photographer: "Fotógrafo",
  role_artist: "Artista",
  role_plaintiff: "Demandante",
  role_defendant: "Demandado",
  role_petitioner: "Peticionario",
  role_judge: "Juez",
  role_appellant: "Apelante",
  role_official: "Funcionario",
  role_heir: "Heredero",
  role_albacea: "Albacea",
  role_spouse: "Cónyuge",
  role_victim: "Víctima",
  role_grantor: "Otorgante",
  role_donor: "Donante",
  role_seller: "Vendedor",
  role_buyer: "Comprador",
  role_mortgagor: "Deudor hipotecario",
  role_mortgagee: "Acreedor hipotecario",
  role_creditor: "Acreedor",
  role_debtor: "Deudor",
  role_fiador: "Fiador",
  role_apoderado: "Apoderado",
  // Roles de lugar (deben coincidir con PLACE_ROLES en lib/validation/enums.ts)
  role_created: "Creado",
  role_sent_from: "Enviado desde",
  role_sent_to: "Recibido en",
  role_published: "Publicado",
  role_venue: "Lugar",
  // Etiquetas de grupo del selector de rol (optgroups; las claves reflejan ENTITY_ROLE_GROUPS)
  role_group_production: "Producción y menciones",
  role_group_correspondence: "Correspondencia",
  role_group_notarial: "Actuación notarial",
  role_group_legal: "Procedimientos judiciales",
  role_group_family: "Familia y herencia",
  role_group_transactions: "Transacciones",
  role_group_visual: "Materiales visuales",
  honorific_label: "Honorífico",
  function_label: "Función",
  name_as_recorded_label: "Nombre registrado",
  // Certeza de la atribución de un vínculo: qué tan seguro es que la
  // descripción corresponda a la persona o al lugar vinculado
  attribution_certainty_label: "Certeza de la atribución",
  attribution_stated: "Consta en la fuente",
  attribution_probable: "Probable",
  attribution_possible: "Posible",
  link_confirm: "Confirmar",
  link_cancel: "Cancelar",
  remove_link_confirm: "¿Eliminar vínculo con {{name}}?",
  hidden_link_label: "Un registro que ya no está disponible en este espacio de trabajo",
  aria_remove_hidden_link: "Eliminar vínculo con un registro que ya no está disponible en este espacio de trabajo",
  remove_link_button: "Eliminar",
  // Rechazos de una edición o eliminación de vínculo por una relación entre dos personas
  link_error_relation_side_save:
    "Este vínculo es uno de los lados de una relación entre dos personas, y las relaciones no se editan desde este formulario. No se guardó nada.",
  link_error_relation_side_remove:
    "Este vínculo es uno de los lados de una relación entre dos personas. Si lo eliminaras aquí, el otro lado de la relación quedaría sin su par. No se eliminó nada.",
  link_error_relation_changed_save:
    "Este vínculo pasó a formar parte de una relación después de que abriste la página. No se guardó nada. Vuelve a cargar la página para ver el vínculo como está ahora.",
  link_error_relation_changed_remove:
    "Este vínculo pasó a formar parte de una relación después de que abriste la página. No se eliminó nada. Vuelve a cargar la página para ver el vínculo como está ahora.",
  // Refusals of a move on an entry's people and places (project description editor)
  entry_link_error_link_changed:
    "Se modificó este vínculo después de que abriste la página. No se guardó nada. Vuelve a cargar la página para ver el vínculo como está ahora.",
  entry_link_error_duplicate_link:
    "Esta entrada ya está vinculada a este registro con este rol.",
  entry_link_error_role_refused:
    "Este rol no está entre los aprobados. Elige otro.",
  entry_link_error_task_changed:
    "Ya no te corresponde editar la tarea de esta entrada. No se guardó nada.",
  entry_link_error_entry_changed:
    "Después de que abriste la página, esta entrada se envió, se aprobó o se le creó la descripción. No se guardó nada.",
  entry_link_error_record_merged:
    "Después de que lo elegiste, este registro se fusionó con otro o dejó de estar compartido. No se guardó nada. Busca el registro de nuevo.",
  entry_link_error_not_allowed:
    "No puedes cambiar las personas y los lugares de esta entrada.",
  no_results: "No se encontraron resultados",

  // Borrador / changelog
  commit_note_placeholder: "Nota sobre los cambios (opcional)",
  autosave_saving: "Guardando...",
  autosave_saved: "Borrador guardado",
  conflict_banner:
    "{{name}} tiene cambios sin guardar desde {{time}}.",
  overwrite_confirm:
    "Este registro fue modificado por {{name}} a las {{time}}. ¿Deseas sobrescribir?",
  overwrite_button: "Sobrescribir",
  overwrite_cancel: "Cancelar",

  // Publicación
  published_badge: "Publicada",
  unpublished_badge: "No publicada",
  pending_publish: "Pendiente de publicación",
  pending_removal: "Pendiente de retiro",
  live_badge: "En línea",
  publish_action: "Publicar",
  unpublish_action: "Despublicar",

  // Errores
  error_generic: "Ocurrió un error. Inténtalo de nuevo.",
  error_required: "Este campo es obligatorio.",
  error_duplicate_ref:
    "Ya existe una descripción con ese código de referencia.",
  error_invalid_level:
    "El nivel debe ser inferior al de la descripción superior.",
  error_delete_blocked_one:
    "No se puede eliminar porque tiene 1 descripción subordinada.",
  error_delete_blocked_other:
    "No se puede eliminar porque tiene {{count}} descripciones subordinadas.",
  // Base form: i18next falls back to it when Spanish selects the "many" category.
  error_delete_blocked:
    "No se puede eliminar porque tiene {{count}} descripciones subordinadas.",
  error_delete_has_open_proposals:
    "Esta descripción está citada en una propuesta de registro que está en revisión o que se devolvió a quien la propuso. Podrás eliminar la descripción cuando se cierre la propuesta.",
  error_delete_has_open_thread:
    "Esta descripción tiene un hilo de comentarios abierto. Podrás eliminarla cuando el hilo esté resuelto.",
  error_delete_has_open_query:
    "Esta descripción tiene una consulta abierta. Podrás eliminarla cuando se cierre la consulta.",
  error_delete_has_preservation_object:
    "No puedes eliminar esta descripción porque sus imágenes maestras están guardadas en Preservación.",
  error_delete_has_volume:
    "Esta descripción tiene un volumen en el área de catalogación. Retira el volumen de los proyectos en que está antes de eliminar la descripción.",
  error_delete_cascade:
    "Al eliminar esta descripción se eliminarán {{entityCount}} vínculos con entidades y {{placeCount}} vínculos con lugares.",
  error_delete_confirm:
    "¿Eliminar {{title}}? Esta acción no se puede deshacer.",
  error_move_publishing:
    "No se movió la descripción: se está publicando uno de sus volúmenes y, al moverla, a ese volumen se le aplicaría otra configuración de procesamiento. Vuelve a intentarlo cuando esté publicado.",
  error_move_children_one:
    "Junto con esta descripción se moverá su descripción subordinada.",
  error_move_children_other:
    "Junto con esta descripción se moverán sus {{count}} descripciones subordinadas.",
  // Base form: i18next falls back to it when Spanish selects the "many" category.
  error_move_children:
    "Junto con esta descripción se moverán sus {{count}} descripciones subordinadas.",

  // Éxito
  success_created: "Descripción creada.",
  success_updated: "Descripción actualizada.",
  success_deleted: "Descripción eliminada.",
  success_moved: "Descripción movida.",
  success_published: "Descripción publicada.",
  success_unpublished: "Descripción despublicada.",
  success_entity_linked: "Entidad vinculada.",
  success_place_linked: "Lugar vinculado.",
  success_link_removed: "Vínculo eliminado.",
  success_description_linked: "Descripción vinculada.",
  success_description_link_removed: "Vínculo eliminado.",

  // Descripciones relacionadas (vínculos entre dos descripciones del espacio de trabajo)
  related_description_add: "Agregar descripción relacionada",
  related_description_error_self: "No puedes relacionar una descripción consigo misma.",
  related_description_error_duplicate: "Estas descripciones ya están relacionadas.",
  related_description_error_not_found: "Esa descripción no está en este espacio de trabajo.",
  related_description_error_not_linked:
    "Este vínculo ya se había eliminado. Vuelve a cargar la página para ver la lista como está ahora.",

  // Etiquetas de accesibilidad
  aria_move_up: "Mover arriba",
  aria_move_down: "Mover abajo",
  aria_edit_link: "Editar vínculo",
  aria_remove_link: "Eliminar vínculo con {{name}}",
  row_actions: "Acciones: {{title}}",

  // Nombres de los niveles de descripción
  level_fonds: "Fondo",
  level_subfonds: "Subfondo",
  level_series: "Serie",
  level_subseries: "Subserie",
  level_file: "Unidad documental compuesta",
  level_item: "Unidad documental simple",
  level_collection: "Colección",
  level_section: "Sección",
  level_volume: "Volumen",
  level_repository: "Repositorio",

  // Vista
  view_tree: "Árbol de archivos",
  view_columns: "Vista de columnas",

  // Encabezados de tabla en la vista de columnas
  col_reference_code: "Código de referencia",
  col_title: "Título",
  col_level: "Nivel",
  col_repository: "Repositorio",
  col_has_digital: "Objeto digital",
  col_parent_code: "Código superior",
  col_toggle: "Columnas",

  // Filtros de la vista de columnas
  filter_level: "Nivel de descripción",
  filter_repository: "Repositorio",
  filter_has_digital: "Tiene objeto digital",
  search_descriptions: "Buscar por título o código de referencia...",

  // Navegador del árbol
  root_column_title: "Contenido",
  loading: "Cargando...",

  // Transcripción OCR, de solo lectura en la página de detalle
  transcript: {
    label: "Transcripción",
    pages_one: "{{count}} página",
    pages_other: "{{count}} páginas",
    view: "Ver transcripción",
  },

  // Marcador de posición sin manifiesto
  no_manifest: "No hay material digitalizado",
  add_manifest: "Agregar URL de manifiesto IIIF",

  // Visor IIIF
  loading_manifest: "Cargando manifiesto...",
  empty_manifest: "No se encontraron páginas en el manifiesto",
  manifest_load_error: "No se pudo cargar el manifiesto",
  zoom_in: "Acercar",
  zoom_out: "Alejar",
  prev_page: "Página anterior",
  next_page: "Página siguiente",
} as const;

/* @version v0.12.0 */
