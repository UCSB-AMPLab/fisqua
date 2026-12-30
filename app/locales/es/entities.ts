/**
 * Spanish translations — entities namespace
 *
 * This locale namespace carries the Spanish strings for the entities
 * admin surface — the page heading, the create/edit form, and the
 * primary call-to-action. Entities follow ISAAR(CPF), so the labels
 * stay close to the standard's preferred Spanish phrasing.
 *
 * @version v0.12.0
 */
export default {
  // Page
  title: "Entidades",
  primaryCta: "Agregar entidad",

  // Form
  createTitle: "Nueva entidad",
  createSubmit: "Crear entidad",
  editSave: "Guardar cambios",
  editButton: "Editar entidad",
  discardButton: "Descartar cambios",
  backButton: "Volver a entidades",

  // Delete
  deleteButton: "Eliminar entidad",
  deleteTitle: "Eliminar entidad",
  deleteBody:
    "¿Eliminar {{name}}? Esta acción no se puede deshacer.",
  deleteBlocked: "No se puede eliminar — {{count}} descripciones vinculadas",
  deleteBlockedEntries_one: "No se puede eliminar — 1 entrada vinculada",
  deleteBlockedEntries_other: "No se puede eliminar — {{count}} entradas vinculadas",
  deleteBlockedMergeSurvivor: "Este registro no se puede eliminar porque otros registros se fusionaron con él.",
  deleteBlockedOpenThread: "Esta entidad tiene un hilo de comentarios abierto. Podrás eliminarla cuando el hilo esté resuelto.",
  cascadeWarning: "Esta entidad tiene {{count}} descripciones vinculadas.",
  cascadeExamples: "Ejemplos:",

  // Search
  searchPlaceholder: "Buscar entidades...",
  advancedToggle: "Búsqueda avanzada",
  advancedHide: "Ocultar búsqueda avanzada",
  advancedActive: "Búsqueda avanzada activa",
  advancedClear: "Limpiar",
  advancedSearch: "Buscar",

  // Filter
  allTypes: "Todos los tipos",
  person: "Persona",
  family: "Familia",
  corporate: "Entidad corporativa",
  showMerged: "Mostrar fusionados",
  filterByType: "Filtrar por tipo:",
  typeFilterAria: "Filtrar por tipo: {{type}}",
  attested: "Documentado:",
  yearFromPlaceholder: "desde",
  yearToPlaceholder: "hasta",
  yearFromAria: "Documentado desde el año",
  yearToAria: "Documentado hasta el año",
  functionFilterPlaceholder: "Filtrar por función...",
  functionFilterAria: "Filtrar por función",
  reset: "Restablecer",
  resetAria: "Restablecer todos los filtros",
  countLine: "Mostrando {{shown}} de {{total}} entidades",
  undatedExcluded: "el filtro por años excluye las entidades sin fechas",
  sortByLinksAria: "Ordenar por número de descripciones vinculadas",
  col_attested: "Documentado",

  // Pagination
  previous: "Anterior",
  next: "Siguiente",
  showing: "Mostrando {{count}} entidades",

  // Columns
  columnToggle: "Columnas",

  // Merge
  mergeButton: "Fusionar",
  mergeTitle: "Fusionar entidad",
  mergeSearch: "Buscar registro destino...",
  mergeReassignTitle: "Reasignar vínculos",
  mergeReassignSubtitle:
    "{{name}} tiene {{count}} descripciones vinculadas",
  mergeConfirm: "Confirmar fusión",
  mergeCancel: "Cancelar",
  mergedBanner: "Este registro se fusionó con {{target}}.",
  mergedBannerLink: "Ver registro destino",
  mergedSuffix: "(fusionado)",

  // Split
  splitButton: "Dividir",
  splitTitle: "Dividir entidad",
  splitSubtitle:
    "Se creará un nuevo registro con los datos de {{name}}. Selecciona los vínculos que deben moverse al nuevo registro.",
  splitConfirm: "Confirmar división",
  splitCancel: "Cancelar",
  loadMore: "Cargar más",
  selectAll: "Seleccionar todos",
  deselectAll: "Deseleccionar todos",

  // Success
  successCreated: "Entidad creada.",
  successUpdated: "Entidad actualizada.",
  successDeleted: "Entidad eliminada.",
  successMerged: "Entidad fusionada.",
  successSplit: "Entidad dividida.",

  // Error
  errorGeneric: "Ocurrió un error. Intenta de nuevo.",
  errorRequired: "Este campo es obligatorio.",
  errorInvalidLod: "Formato inválido.",
  errorDuplicateCode: "Ya existe una entidad con ese código.",

  // Field labels
  "field.displayName": "Nombre para mostrar",
  "field.sortName": "Nombre para ordenar",
  "field.surname": "Apellido",
  "field.givenName": "Nombre de pila",
  "field.honorific": "Título honorífico",
  "field.entityType": "Tipo de entidad",
  "field.entityCode": "Código de entidad",
  "field.nameVariants": "Variantes del nombre",
  "field.datesOfExistence": "Fechas de existencia",
  "field.dateStart": "Fecha de inicio",
  "field.dateEnd": "Fecha de fin",
  "field.history": "Historia",
  "field.primaryFunction": "Función principal",
  primary_function_placeholder: "Buscar o escribir una función...",
  "field.legalStatus": "Estatus legal",
  "field.functions": "Funciones",
  "field.mergedInto": "Fusionado con",
  "field.sources": "Fuentes",
  sourcesNotEditable: "No puedes editar las fuentes porque mencionan un registro que no puedes abrir.",
  "field.wikidataId": "Wikidata",
  "field.viafId": "VIAF",
  "field.dbeId": "DBE",
  "field.links": "Vínculos",
  "field.notes": "Notas",
  "field.internalNotes": "Notas internas",
  "field.createdAt": "Creado",
  "field.updatedAt": "Actualizado",

  // Section headings
  sectionIdentity: "Área de identidad",
  sectionDescription: "Área de descripción",
  sectionRelationships: "Relaciones",
  sectionControl: "Control",
  sectionNotes: "Notas",
  sectionInternalNotes: "Notas internas",
  internalBadge: "Interna",

  // Misc
  autoGenerated: "Se genera automáticamente.",
  addVariant: "Agregar variante",
  "name_variants.remove": "Eliminar variante: {{variant}}",
  "name_variants.add": "Agregar variante del nombre",
  "lod.open_record": "Abrir el registro de {{service}} en una pestaña nueva",
  "lod.invalid_format": "Formato no válido",
  breadcrumbNew: "Nueva entidad",
  emptyHeading: "No hay entidades",
  emptyBody:
    "Agrega la primera entidad o importa registros de autoridad existentes.",
  goBack: "Volver",

  // Draft/changelog
  commit_note_placeholder: "Nota sobre los cambios (opcional)",
  autosave_saving: "Guardando...",
  autosave_saved: "Borrador guardado",
  conflict_banner:
    "{{name}} tiene cambios sin guardar desde {{time}}.",
  overwrite_confirm:
    "Este registro fue modificado por {{name}} a las {{time}}. ¿Desea sobreescribir?",
  overwrite_button: "Sobreescribir",
  overwrite_cancel: "Cancelar",

  // Linked descriptions
  linked_descriptions: "Descripciones vinculadas",
  no_linked_descriptions: "Sin descripciones vinculadas",
  add_description_link: "Vincular una descripción",
  search_descriptions: "Buscar descripciones...",
  select_role: "Seleccionar rol",
  link_button: "Vincular",
  edit_link: "Editar vínculo",
  remove_link: "Quitar vínculo",
  remove_link_confirm: "¿Quitar este vínculo?",
  duplicate_link_error: "Esta descripción ya está vinculada con este rol",
  // Rechazos de una edición o eliminación de vínculo por una relación entre dos personas
  link_error_relation_side_save:
    "Este vínculo es uno de los lados de una relación entre dos personas, y las relaciones no se editan desde este formulario. No se guardó nada.",
  link_error_relation_side_remove:
    "Este vínculo es uno de los lados de una relación entre dos personas. Si lo quitaras aquí, el otro lado de la relación quedaría sin su par. No se quitó nada.",
  link_error_relation_changed_save:
    "Este vínculo pasó a formar parte de una relación después de que abriste la página. No se guardó nada. Vuelve a cargar la página para ver el vínculo como está ahora.",
  link_error_relation_changed_remove:
    "Este vínculo pasó a formar parte de una relación después de que abriste la página. No se quitó nada. Vuelve a cargar la página para ver el vínculo como está ahora.",
  role_note_label: "Nota del rol",
  // Certeza de la atribución de un vínculo: qué tan seguro es que la
  // descripción corresponda a la persona o al lugar vinculado
  attribution_certainty_label: "Certeza de la atribución",
  attribution_stated: "Consta en la fuente",
  attribution_probable: "Probable",
  attribution_possible: "Posible",
  sequence_label: "Secuencia",
  honorific_label: "Honorífico",
  function_label: "Función",
  name_as_recorded_label: "Nombre registrado",

  // Entity roles (must match ENTITY_ROLES in lib/validation/enums.ts)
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

  // Rediseño de la página de detalle: tarjeta LOD
  sectionLod: "Datos abiertos enlazados",
} as const;

// @version v0.12.0
