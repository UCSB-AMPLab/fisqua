/**
 * Spanish translations — settings namespace
 *
 * This locale namespace carries the Spanish strings for the
 * per-user account-settings page — the profile form (name, email),
 * the save affordance, and the language picker. Language labels are
 * deliberately rendered in their own language ("Español", "English")
 * rather than translated. It also carries the notifications
 * preference: one digest frequency covers tasks and comments, and its
 * hint names both.
 *
 * @version v0.12.0
 */
export default {
  title: "Configuración",
  profile: "Perfil",
  name: "Nombre",
  email: "Correo electrónico",
  save: "Guardar cambios",
  saved: "Cambios guardados",
  language: "Idioma",
  language_es: "Español",
  language_en: "English",
  connected_accounts: "Cuentas conectadas",
  github_connected: "Conectado",
  github_not_connected: "No conectado",
  github_connect: "Conectar",

  // Notificaciones: la preferencia de frecuencia que lee el barrido.
  // "Desactivado" concuerda con "el resumen".
  notifications: "Notificaciones",
  notificationsHint:
    "Un resumen por correo de las novedades en tu trabajo: las tareas que te asignan o te devuelven, las que esperan tu revisión y las que te aprueban; las respuestas a tus propuestas de registro, y los comentarios nuevos.",
  freqLegend: "Frecuencia del resumen",
  freq_15min: "Cada 15 minutos",
  freq_hourly: "Cada hora",
  freq_daily: "Una vez al día",
  freq_weekly: "Una vez a la semana",
  freq_off: "Desactivado",
  pronouns: "Pronombres",
  pronouns_hint:
    "Fisqua los muestra junto a tu nombre y, en español, ajusta según ellos las palabras que se refieren a ti: revisora, revisor, revisore o, si no eliges ninguno, revisor/a.",
} as const;

// @version v0.12.0
