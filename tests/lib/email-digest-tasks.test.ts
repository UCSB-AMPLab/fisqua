/**
 * Tests — task groups in the digest
 *
 * This suite renders digests through `renderDigestEmail`
 * (`app/lib/email-digest.server.ts`) with the real English and Spanish
 * translators, and pins how task events read in them: the groups come
 * in the order waiting for your review, sent back, assigned, approved;
 * a task item is
 * the kind's name and the subject's label as the link, then, in stone,
 * "with changes" when the reviewer changed the result and the name of
 * the person who acted; the count sits inside each heading; a subject
 * label or a name holding markup is escaped; and the subject line
 * counts every item.
 *
 * The kind's name is read through an existing key, `KIND_KEY`, so the
 * test does not depend on the names the kinds will carry.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import type { TFunction } from "i18next";
import { renderDigestEmail, type DigestItem } from "../../app/lib/email-digest.server";
import { emailTranslator } from "../../app/lib/email-locale.server";
import type { AppConfig } from "../../app/lib/config.server";

const cfg = { appName: "Fisqua" } as AppConfig;
const ACCOUNT = "https://alpha.fisqua.test/configuracion";
const MARK = "https://fisqua.test/brand/fisqua-mark-email-2x.png";
const KIND_KEY = "work:kind.cataloguing.segmentation";
const STONE = `<span style="color:#78716C;">`;
const EDUARDO = { name: "Eduardo Castro", email: "eduardo@example.test", pronouns: null };
const ANA = { name: "Ana Ruiz", email: "ana@example.test", pronouns: "she" as const };

const task = (
  kind: "task_in_review" | "task_sent_back" | "task_assigned" | "task_approved",
  over: Partial<Extract<DigestItem, { taskId: string }>> = {},
): DigestItem => ({
  kind,
  taskId: `t-${kind}`,
  kindLabelKey: KIND_KEY,
  subjectLabel: "Protocolo 3 (1551-1558)",
  url: `https://alpha.fisqua.test/projects/p-1#${kind}`,
  actor: EDUARDO,
  edited: false,
  ...over,
});
const oneOfEachKind: DigestItem[] = [
  task("task_approved"),
  task("task_assigned"),
  task("task_sent_back"),
  task("task_in_review"),
];

describe("task groups in the digest", () => {
  let en: TFunction;
  let es: TFunction;
  beforeAll(async () => {
    en = await emailTranslator("en");
    es = await emailTranslator("es");
  });
  const render = (t: TFunction, items: DigestItem[], locale: "en" | "es" = "en") => renderDigestEmail(t, cfg, items, ACCOUNT, locale, MARK);

  it("puts the task groups in order", () => {
    const { html } = render(en, oneOfEachKind);
    const positions = [
      "1 task is waiting for your review",
      "1 task was sent back to you",
      "1 task was assigned to you",
      "Your work on 1 task was approved",
    ].map((s) => html.indexOf(s));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("an item is the kind and the subject as the link, then who acted in stone", () => {
    const { html } = render(en, [task("task_assigned")]);
    expect(en(KIND_KEY)).not.toBe(KIND_KEY.split(":").pop());
    expect(html).toContain(
      `<a href="https://alpha.fisqua.test/projects/p-1#task_assigned" style="color:#2C5C53;text-decoration:none;">${en(KIND_KEY)} · Protocolo 3 (1551-1558)</a>${STONE} · Eduardo Castro</span></li>`,
    );
  });

  it("approved with changes reads 'with changes' after the task, before who acted", () => {
    const items = [task("task_approved", { edited: true })];
    expect(render(en, items).html).toContain(`</a>${STONE} with changes</span>${STONE} · Eduardo Castro</span>`);
    expect(render(es, items, "es").html).toContain(`</a>${STONE} con cambios</span>${STONE} · Eduardo Castro</span>`);
    expect(render(en, [task("task_approved")]).html).not.toContain("with changes");
  });

  it("the actor's pronouns follow the name, in the email's language", () => {
    const items = [task("task_assigned", { actor: ANA })];
    expect(render(en, items).html).toContain(`${STONE} · Ana Ruiz (she/her)</span>`);
    expect(render(es, items, "es").html).toContain(`${STONE} · Ana Ruiz (ella)</span>`);
  });

  it("no pronouns are shown when none are set", () => {
    expect(render(en, [task("task_assigned")]).html).toContain(`${STONE} · Eduardo Castro</span>`);
  });

  it("counts in the heading: 2 tasks were assigned to you / Te asignaron 2 tareas", () => {
    const items = [task("task_assigned"), task("task_assigned", { taskId: "t-2", subjectLabel: "Protocolo 4" })];
    expect(render(en, items).html).toContain(">2 tasks were assigned to you</h2>");
    expect(render(es, items, "es").html).toContain(">Te asignaron 2 tareas</h2>");
    const spanish = render(es, oneOfEachKind, "es").html;
    for (const heading of ["1 tarea espera tu revisión", "Te devolvieron 1 tarea", "Te asignaron 1 tarea", "Se aprobó tu trabajo en 1 tarea"]) {
      expect(spanish).toContain(`>${heading}</h2>`);
    }
  });

  it("shows the email when the actor has no name, and no actor part when there is no actor", () => {
    const named = render(en, [task("task_assigned", { actor: { name: null, email: "eduardo@example.test", pronouns: null } })]).html;
    expect(named).toContain(`</a>${STONE} · eduardo@example.test</span></li>`);
    const none = render(en, [task("task_assigned", { actor: null })]).html;
    expect(none).toContain(`· Protocolo 3 (1551-1558)</a></li>`);
  });

  it("escapes a subject label and a name holding markup", () => {
    const { html } = render(en, [task("task_sent_back", { subjectLabel: "<b>Tomo</b>", actor: { name: "<i>Ana</i>", email: "a@example.test", pronouns: null } })]);
    expect(html).toContain("&lt;b&gt;Tomo&lt;/b&gt;");
    expect(html).not.toContain("<b>Tomo</b>");
    expect(html).toContain("&lt;i&gt;Ana&lt;/i&gt;");
    expect(html).not.toContain("<i>Ana</i>");
  });

  it("the subject line counts every item", () => {
    expect(render(en, oneOfEachKind).subject).toBe("4 updates in Fisqua");
  });

  it("without an account link, leaves out the whole line on changing how often it is sent", () => {
    for (const [t, locale] of [[en, "en"], [es, "es"]] as const) {
      const linked = renderDigestEmail(t, cfg, oneOfEachKind, ACCOUNT, locale, MARK).html;
      const plain = renderDigestEmail(t, cfg, oneOfEachKind, null, locale, MARK).html;
      for (const key of ["emails:manageLine", "emails:accountLinkLabel"]) {
        expect(linked).toContain(t(key) as string);
        expect(plain).not.toContain(t(key) as string);
      }
      expect(plain).toContain(t("emails:colophon") as string);
      expect(plain).not.toContain("null");
    }
  });

});

// @version v0.12.0
