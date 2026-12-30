/**
 * English translations — settings namespace
 *
 * This locale namespace carries the English strings for the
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
  title: "Settings",
  profile: "Profile",
  name: "Name",
  email: "Email address",
  save: "Save changes",
  saved: "Changes saved",
  language: "Language",
  language_es: "Español",
  language_en: "English",
  connected_accounts: "Connected accounts",
  github_connected: "Connected",
  github_not_connected: "Not connected",
  github_connect: "Connect",

  // Notifications: the digest-frequency preference the sweep reads.
  notifications: "Notifications",
  notificationsHint:
    "An email summary of what happens with your work: tasks assigned to you, sent back to you, waiting for your review, or approved; answers to the records you proposed; and new comments.",
  freqLegend: "Summary frequency",
  freq_15min: "Every 15 minutes",
  freq_hourly: "Hourly",
  freq_daily: "Daily",
  freq_weekly: "Weekly",
  freq_off: "Off",
  pronouns: "Pronouns",
  pronouns_hint:
    "Fisqua shows them beside your name and, in Spanish, uses them for words about you: Revisora, Revisor, Revisore or, if you choose none, Revisor/a.",
} as const;

// @version v0.12.0
