/**
 * Spanish translations — no_access namespace
 *
 * This locale namespace carries the Spanish strings for the
 * "access pending" landing — the page a freshly registered user
 * lands on when none of the five role flags has been turned on yet.
 * It exists so that users hitting an unassigned account see a helpful
 * message instead of a bare 403.
 *
 * @version v0.12.0
 */
export default {
  title: "Acceso pendiente",
  description:
    "Tu cuenta está registrada, pero aún no tiene un rol asignado. Para entrar, necesitas que te otorguen acceso: vuelve más tarde o escríbele a quien administra tu proyecto.",
} as const;
