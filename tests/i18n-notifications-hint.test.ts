/**
 * Tests — the notifications hint names tasks
 *
 * This suite pins the hint under the digest-frequency preference on
 * `/configuracion` (`settings:notificationsHint`) in English and
 * Spanish: one summary covers tasks, proposed records and comments, so the
 * hint names the events of each.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { emailTranslator } from "../app/lib/email-locale.server";

const EN_HINT =
  "An email summary of what happens with your work: tasks assigned to you, sent back to you, waiting for your review, or approved; answers to the records you proposed; and new comments.";
const ES_HINT =
  "Un resumen por correo de las novedades en tu trabajo: las tareas que te asignan o te devuelven, las que esperan tu revisión y las que te aprueban; las respuestas a tus propuestas de registro, y los comentarios nuevos.";

describe("the notifications hint", () => {
  it("names tasks in both languages", async () => {
    expect((await emailTranslator("en"))("settings:notificationsHint")).toBe(EN_HINT);
    expect((await emailTranslator("es"))("settings:notificationsHint")).toBe(ES_HINT);
  });
});

// @version v0.12.0
