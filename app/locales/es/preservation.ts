/**
 * Spanish translations — preservation namespace
 *
 * This locale namespace carries the Spanish strings of the read-only
 * preservation pages: the federation's page (its introduction, the
 * summary strip, the copy policy box, the filters and the list of OCFL
 * objects grouped by collection), the page of one object (its facts, its
 * versions, its copies with their fixity status and next check, and its
 * history), and the labels of the registry's statuses, results, copy
 * roles, copy states, location types, check methods and event kinds.
 * Colombian Spanish, tú-form. Version messages, the inventory's user
 * name, OCFL ids, locators, workspace slugs and unit kinds are stored
 * data and are shown as stored, untranslated. The dashboard card lives
 * in the dashboard namespace and the sidebar item in the sidebar
 * namespace.
 *
 * @version v0.11.0
 */
export default {
  federation: {
    title: "Preservación",
    intro:
      "La preservación mantiene a salvo a largo plazo las imágenes maestras de cada volumen digitalizado, con independencia del catálogo y del sitio web. Fisqua guarda cada volumen como un objeto con una estructura estándar llamada OCFL (Oxford Common File Layout), de modo que los archivos se pueden leer y verificar sin Fisqua: cada objeto es una carpeta común y corriente con sus archivos, una lista de ellos y una suma de verificación (checksum) de cada uno. Las copias de cada objeto se guardan en más de un lugar, y cada copia se verifica según un calendario fijo para comprobar que sus archivos no han cambiado. En esta página ves cada objeto, sus copias y cuándo se verificó por última vez cada copia.",
    federation: "Federación",
    empty_title: "Aún no hay objetos registrados",
    empty_body:
      "Cuando registres objetos desde la línea de comandos o Fisqua preserve un volumen nuevo, los encontrarás aquí.",
    policy_error:
      "No se pudo leer la política de copias de esta federación, así que Fisqua no puede mostrar el estado de las copias. Quien administre la configuración de la federación puede corregir la política guardada.",
  },
  summary: {
    objects_one: "{{count}} objeto",
    objects_other: "{{count}} objetos",
    versions_one: "{{count}} versión",
    versions_other: "{{count}} versiones",
    copies_one: "{{count}} copia",
    copies_other: "{{count}} copias",
    withdrawn_one: "{{count}} retirado",
    withdrawn_other: "{{count}} retirados",
    below_policy_one: "{{count}} objeto no cumple la política de copias",
    below_policy_other: "{{count}} objetos no cumplen la política de copias",
    by_status: "Copias por estado de integridad",
  },
  policy: {
    heading: "Política de copias",
    copies: "{{copies}} copias, en al menos {{types}} tipos de ubicación",
    cadence_canonical: "Copias canónicas: una verificación cada {{days}} días",
    cadence_offsite: "Copias externas: una verificación cada {{days}} días",
    cadence_local: "Copias locales: una verificación cada {{days}} días",
    cadence_offline_none: "Copias fuera de línea: sin verificación programada",
    cadence_location: "Copias en {{location}}: una verificación cada {{days}} días",
    default: "La federación no ha definido una política propia; Fisqua aplica la predeterminada.",
  },
  filter: {
    collection: "Colección",
    workspace: "Espacio de trabajo",
    fixity: "Integridad",
    fixity_any: "Integridad de alguna copia",
    fixity_needs_check: "Necesita verificación",
    location: "Ubicación",
    policy: "Política de copias",
    policy_below: "No cumplen la política",
    policy_met: "Cumplen la política",
    description: "Descripción",
    linked: "Con descripción",
    unlinked: "Sin descripción",
    any: "Cualquiera",
  },
  list: {
    showing: "{{from}} a {{to}} de {{count}}",
    copies_of: "{{count}} de {{min}}",
    no_description: "Sin descripción",
    below_policy: "No cumple la política",
    matching_copy: "Copia en ese estado",
    empty_filter: "Ningún objeto coincide con estos filtros.",
  },
  col: {
    object: "Objeto",
    description: "Descripción",
    head: "Versión",
    files: "Archivos",
    size: "Tamaño",
    copies: "Copias",
    version: "Versión",
    created: "Creada",
    message: "Mensaje",
    created_by: "Creada por",
    location: "Ubicación",
    role: "Función",
    state: "Estado",
    head_seen: "Versión verificada",
    last_check: "Última verificación",
    method: "Método",
    scope: "Alcance",
    next_check: "Próxima verificación",
    fixity: "Integridad",
    when: "Fecha",
    event: "Evento",
    copy: "Copia",
    result: "Resultado",
    origin: "Origen",
    by: "Responsable",
  },
  below: {
    reason_copies: "{{count}} de {{min}} copias",
    reason_types: "{{count}} de {{min}} tipos de ubicación",
  },
  status: {
    ok: "Verificada",
    due: "Verificación pendiente",
    overdue: "Vencida",
    never_checked: "Sin verificar",
    failing: "Fallida",
    stale: "Desactualizada",
    precedence:
      "Cuando a una copia le corresponde más de un estado, Fisqua muestra el primero de esta lista: desactualizada, fallida, sin verificar y, por último, el que resulte del calendario de verificaciones.",
  },
  status_help: {
    ok: "Verificada el {{date}}. La próxima verificación está programada para el {{due}}.",
    ok_unscheduled: "Verificada el {{date}}. Según la política, esta copia no tiene verificaciones programadas.",
    due: "Verificada el {{date}}. Desde el {{due}} le corresponde una nueva verificación.",
    overdue: "Verificada el {{date}}. Le corresponde una nueva verificación desde el {{due}}, hace más de {{days}} días.",
    never_checked: "No hay ninguna verificación de integridad registrada para esta copia. Le corresponde una verificación desde ya.",
    failing: "La última verificación, del {{date}}, no fue exitosa ({{result}}).",
    stale:
      "Esta copia se verificó por última vez en la v{{seen}}, y el objeto ya va en la v{{head}}. Las verificaciones anteriores no cubren la versión nueva.",
  },
  status_why: {
    never_checked:
      "Esta copia todavía no se ha verificado, así que no está comprobado que sus archivos estén intactos.",
    failing:
      "En la última verificación se encontró un archivo que falta o que cambió. Se puede restaurar a partir de las demás copias.",
    stale: "Esta copia todavía no tiene la versión más reciente del objeto.",
  },
  result: {
    pass: "Exitosa",
    fail: "Fallida",
    partial: "Parcial",
  },
  location: {
    b2: "Backblaze B2",
    dropbox: "Dropbox",
    nas: "NAS",
    glacier: "Glacier",
    ucsb_storage: "Almacenamiento de UCSB",
    physical_media: "Soportes físicos",
    other: "Otra",
  },
  role: {
    canonical: "Canónica",
    offsite: "Externa",
    local: "Local",
    offline: "Fuera de línea",
  },
  copy_state: {
    present: "Presente",
    missing: "No encontrada",
    retired: "Retirada",
  },
  object_state: {
    active: "Activo",
    withdrawn: "Retirado",
  },
  object: {
    back: "Volver a Preservación",
    eyebrow: "Preservación · Objeto",
    ocfl_id: "Identificador OCFL",
    reference_code: "Código de referencia",
    open_description: "Abrir la descripción",
    unlinked: "Este objeto no está vinculado a ninguna descripción del catálogo.",
    unlinked_why:
      "Este objeto contiene material que llegó en una entrega que no tiene un registro propio en el catálogo. Se preserva completo mientras se elaboran los registros; cuando exista uno, Fisqua vincula el objeto con ese registro.",
    workspace: "Espacio de trabajo",
    unit_kind: "Tipo de unidad",
    head_version: "Versión actual",
    digest: "Algoritmo de hash",
    inventory: "SHA-256 del inventario",
    state: "Estado",
    withdrawn_banner: "El {{date}} se retiró este objeto de la preservación. Se conservan sus versiones, copias e historial.",
  },
  versions: {
    heading: "Versiones",
    intro:
      "Cada versión corresponde a una ronda de captura. Una nueva digitalización o una corrección se agrega como una versión nueva; las versiones anteriores nunca se modifican. La primera versión es la captura tal como se entregó, y cada una de las siguientes contiene solo los archivos nuevos o los que cambiaron. Así siempre puedes saber qué se capturó y cuándo, y nada de lo que ya está preservado se puede alterar por error.",
    counts_note: "Los archivos y el tamaño corresponden a todo lo que contiene el objeto en esa versión, no solo a lo que se agregó en ella.",
    as_stored: "Los mensajes se muestran tal como están en el inventario.",
  },
  copies: {
    heading: "Copias",
    intro:
      "Cada copia es una réplica completa e idéntica del objeto, y cada una está en un lugar distinto: un servicio de almacenamiento en la nube, una unidad compartida o un servidor local, por ejemplo. Con copias en distintos tipos de almacenamiento, el material no se pierde si en un lugar hay una falla, alguien borra algo por error o se cierra una cuenta. La política de copias indica cuántas copias necesita cada objeto y en cuántos tipos de lugar. Esta federación guarda copias en: {{locations}}.",
    fixity_intro:
      "En una verificación de integridad se lee cada archivo de una copia y se compara su suma de verificación con la que se registró cuando se preservó el archivo. Si coinciden, queda comprobado que el archivo está exactamente como se capturó. Los archivos pueden cambiar sin que se note, por fallas del disco o errores en una transferencia; por eso cada copia se vuelve a verificar con una periodicidad fija, y una copia cuya verificación esté vencida o haya fallado requiere atención.",
    head_seen_none: "Ninguna aún",
    never: "Nunca",
    due_now: "Ahora",
    not_scheduled: "Sin programar",
    after_update: "Cuando la copia esté al día",
    object_lock: "Object Lock",
    lock_none: "Ninguno",
    lock_compliance: "Modo de cumplimiento (compliance), hasta el {{date}}",
    below_policy: "No cumple la política de copias: {{copies}} de {{min}} copias, {{types}} de {{minTypes}} tipos de ubicación.",
    stale_not_counted: "Una copia desactualizada no cuenta para cumplir la política.",
  },
  method: {
    ocfl_validate: "Validación OCFL contra el inventario",
    bagit_full: "Validación BagIt completa",
    manifest_compare: "Comparación con el manifiesto",
    payload_oxum: "Payload-Oxum",
    rclone_check: "rclone check",
    md5_crosscheck: "Cotejo MD5",
  },
  scope: {
    full: "Todos los archivos de todas las versiones",
    head_version: "Los archivos de esta versión; de las anteriores, solo presencia y tamaño",
  },
  history: {
    heading: "Historial",
    intro: "Fisqua agrega entradas a este historial y nunca modifica ni borra ninguna.",
    source: "Fuente: {{source}}",
    recorded: "Registrado el {{date}}",
  },
  event: {
    object_registered: "Registrado",
    version_added: "Versión agregada",
    copy_added: "Copia agregada",
    copy_missing: "Copia no encontrada",
    copy_retired: "Copia retirada",
    fixity_check: "Verificación de integridad",
    object_withdrawn: "Retirado",
  },
  origin: {
    run: "En Fisqua",
    imported: "Importado de registros anteriores",
    operator: "Ingresado a mano",
  },
} as const;

// @version v0.11.0
