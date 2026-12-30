/**
 * Tests — the shared people pill and a name with pronouns
 *
 * This suite renders `PeoplePill` and `PersonName` under the real
 * English and Spanish bundles and pins that:
 *
 *   - the Spanish pill takes the person's form: Revisor/a with no
 *     pronouns, Revisora, Revisor or Revisore with ella, él or elle;
 *   - the English pill never changes with pronouns;
 *   - each kind carries its colours, and the two sizes their type;
 *   - a name shows the email only when there is no name, and the
 *     pronouns beside it in the interface's language; `personLabel`
 *     gives the same as plain text;
 *   - the surfaces that showed a role use the shared pill: a comment
 *     card shows the author's name with pronouns, and the email only
 *     without a name, and its historical pill takes the author's
 *     current form; a decision comment once snapshotted `admin` shows
 *     no pill, and Fisqua keeps the System pill; no file under `app/`
 *     keeps a role colour map of its own.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import resources from "../../app/locales";
import { PeoplePill } from "../../app/components/people/people-pill";
import { PersonName, personLabel } from "../../app/components/people/person-name";
import type { PillKind, Pronouns } from "../../app/lib/people";
import { createRoutesStub } from "react-router";
import { CommentCard } from "../../app/components/comments/comment-card";
import { DecisionComment, type ThreadComment } from "../../app/components/admin/decision-comment";
import { OutlineReplyAuthor } from "../../app/components/outline/outline-comment-card";
import { ActivityHeading } from "../../app/routes/_auth.users.$userId.activity";

function instance(lng: "en" | "es") {
  const i18n = i18next.createInstance();
  i18n.init({ lng, fallbackLng: "es", resources, defaultNS: "common", interpolation: { escapeValue: false }, initImmediate: false });
  return i18n;
}
const I18N = { en: instance("en"), es: instance("es") };

const render = (lng: "en" | "es", node: React.ReactElement) =>
  renderToStaticMarkup(<I18nextProvider i18n={I18N[lng]}>{node}</I18nextProvider>);
/** Renders `node` inside a data router, for components that read the root loader's data. */
const renderRouted = (lng: "en" | "es", node: React.ReactElement) => {
  const Stub = createRoutesStub([{ id: "root", path: "/", Component: () => node, loader: () => ({}) }]);
  return render(lng, <Stub initialEntries={["/"]} hydrationData={{ loaderData: { root: {} } }} />);
};
const text = (html: string) => html.replace(/<[^>]+>/g, "");
const pillHtml = (lng: "en" | "es", kind: PillKind | "none", pronouns: Pronouns | null, size: "house" | "table" = "table") =>
  render(lng, <PeoplePill kind={kind} pronouns={pronouns} size={size} />);
const cls = (kind: PillKind | "none", size: "house" | "table" = "table") => /class="([^"]+)"/.exec(pillHtml("en", kind, null, size))![1];

describe("PeoplePill", () => {
  it.each([
    [null, "Revisor/a"],
    ["she", "Revisora"],
    ["he", "Revisor"],
    ["they", "Revisore"],
  ] as const)("es reviewer pill with %s reads %s", (p, label) => {
    expect(text(pillHtml("es", "reviewer", p))).toBe(label);
  });

  it("es pills of every kind take the forms", () => {
    expect(text(pillHtml("es", "volunteer", "they"))).toBe("Voluntarie");
    expect(text(pillHtml("es", "cataloguer", "she"))).toBe("Catalogadora");
    expect(text(pillHtml("es", "lead", "he"))).toBe("Coordinador");
    expect(text(pillHtml("es", "lead", null))).toBe("Coordinador/a");
    expect(text(pillHtml("es", "none", "she"))).toBe("Sin rol");
  });

  it("en pills never change with pronouns", () => {
    for (const p of [null, "she", "he", "they"] as const) {
      expect(text(pillHtml("en", "lead", p))).toBe("Lead");
      expect(text(pillHtml("en", "reviewer", p))).toBe("Reviewer");
    }
    expect(text(pillHtml("en", "none", null))).toBe("No standing");
  });

  it("each kind carries its ruled classes", () => {
    expect(cls("volunteer")).toContain("bg-parchment");
    expect(cls("volunteer")).toContain("ring-parchment-deep");
    expect(cls("cataloguer")).toContain("bg-indigo-tint");
    expect(cls("reviewer")).toContain("bg-white");
    expect(cls("reviewer")).toContain("ring-sage");
    expect(cls("lead")).toContain("bg-verdigris-tint");
    expect(cls("none")).toContain("bg-stone-100");
  });

  it("house size is 10px uppercase; table size is 12px sentence case", () => {
    const house = cls("reviewer", "house");
    for (const c of ["text-[10px]", "font-semibold", "uppercase", "tracking-[0.06em]", "px-[7px]", "py-px", "rounded-full"]) {
      expect(house).toContain(c);
    }
    const table = cls("reviewer", "table");
    expect(table).toContain("text-xs");
    expect(table).toContain("rounded-full");
    expect(table).not.toContain("uppercase");
  });

  it("carries a tooltip when given one", () => {
    expect(render("en", <PeoplePill kind="reviewer" pronouns={null} size="house" title="Role when posting" />)).toContain(
      'title="Role when posting"',
    );
  });
});

describe("PersonName", () => {
  const nameText = (p: { name: string | null; email: string; pronouns: Pronouns | null }, lng: "en" | "es") =>
    text(render(lng, <PersonName {...p} />));

  it("shows the email only without a name, and es pronouns in Spanish", () => {
    expect(nameText({ name: null, email: "a@x", pronouns: "they" }, "es")).toBe("a@x elle");
    expect(nameText({ name: "Ana", email: "a@x", pronouns: "she" }, "en")).toBe("Ana she/her");
  });

  it("shows nothing after the name when no pronouns are chosen", () => {
    expect(nameText({ name: "Ana", email: "a@x", pronouns: null }, "en")).toBe("Ana");
  });

  it("personLabel gives the name and pronouns as plain text", () => {
    expect(personLabel(I18N.en.t, { name: "Ana", email: "a@x", pronouns: "she" })).toBe("Ana (she/her)");
    expect(personLabel(I18N.es.t, { name: null, email: "a@x", pronouns: "he" })).toBe("a@x (él)");
    expect(personLabel(I18N.es.t, { name: "Ana", email: "a@x", pronouns: null })).toBe("Ana");
  });
});

describe("surfaces with the shared pill", () => {
  const baseComment = {
    id: "c-1", volumeId: "v", entryId: "e", pageId: null, qcFlagId: null, regionX: null, regionY: null, regionW: null, regionH: null,
    parentId: null, authorId: "u", text: "Texto", createdAt: 1, updatedAt: 1,
  };

  it("a comment card shows the author's name with pronouns and not the email", () => {
    const html = text(
      renderRouted("es", <CommentCard comment={{ ...baseComment, authorRole: "cataloguer", authorName: "Ana", authorEmail: "ana@x", authorPronouns: "she" } as any} onReply={() => {}} depth={0} />),
    );
    expect(html).toContain("Ana ella");
    expect(html).not.toContain("ana@x");
  });

  it("a comment card by an author without a name shows the email", () => {
    const html = text(
      renderRouted("en", <CommentCard comment={{ ...baseComment, authorRole: "cataloguer", authorName: null, authorEmail: "ana@x", authorPronouns: null } as any} onReply={() => {}} depth={0} />),
    );
    expect(html).toContain("ana@x");
  });

  it("a historical 'reviewer' snapshot reads Revisora when the author now chooses ella", () => {
    const html = renderRouted("es", <CommentCard comment={{ ...baseComment, authorRole: "reviewer", authorName: "Ana", authorEmail: "ana@x", authorPronouns: "she" } as any} onReply={() => {}} depth={0} />);
    expect(html).toMatch(/data-pill="reviewer"[^>]*>Revisora</);
    expect(html).toContain('title="Rol que tenía al comentar"');
  });

  it("a comment card with no snapshot shows no pill", () => {
    const html = renderRouted("en", <CommentCard comment={{ ...baseComment, authorRole: null, authorName: "Ana", authorEmail: "ana@x", authorPronouns: null } as any} onReply={() => {}} depth={0} />);
    expect(html).not.toContain("data-pill");
  });

  it("an outline reply names its author with pronouns and the pill in the author's form", () => {
    const html = render("es", <OutlineReplyAuthor reply={{ authorName: "Ana", authorEmail: "ana@x", authorPronouns: "they", authorRole: "volunteer" }} />);
    expect(text(html)).toContain("Ana elle");
    expect(html).toMatch(/data-pill="volunteer"[^>]*>Voluntarie</);
  });

  const thread = (over: Partial<ThreadComment>): ThreadComment => ({
    id: "d-1", author: "Pilar", authorId: "u", role: null, isSystem: false, body: "Hola", quote: null, quoteRef: null, note: null,
    createdAt: 1, editedAt: null, pronouns: null, ...over,
  });

  it("a decision comment snapshotted 'admin' shows no pill; Fisqua keeps the System pill", () => {
    const admin = renderRouted("en", <DecisionComment comment={thread({ role: "admin" })} />);
    expect(admin).not.toContain("data-pill");
    expect(text(admin)).not.toMatch(/\bAdmin\b/);
    const reviewer = renderRouted("es", <DecisionComment comment={thread({ role: "reviewer", pronouns: "he" })} />);
    expect(reviewer).toMatch(/data-pill="reviewer"[^>]*>Revisor</);
    const system = text(renderRouted("en", <DecisionComment comment={thread({ author: "Fisqua", authorId: null, isSystem: true })} />));
    expect(system).toContain("System");
  });

  it("the activity page header shows one standing pill and no Lead pill", () => {
    const html = render("es", <ActivityHeading name="Ana" pronouns="she" standing="reviewer" />);
    expect((html.match(/data-pill=/g) ?? []).length).toBe(1);
    expect(html).toMatch(/data-pill="reviewer"[^>]*>Revisora</);
    expect(text(html)).toContain("Ana ella");
    expect(render("en", <ActivityHeading name="Ana" pronouns={null} standing={null} />)).not.toContain("data-pill");
  });

  it("no file under app/ defines a role colour map", () => {
    const sources = import.meta.glob("../../app/**/*.tsx", { query: "?raw", eager: true, import: "default" }) as Record<string, string>;
    const hits = Object.entries(sources)
      .filter(([, src]) => /ROLE_(BADGE|PILL)_(COLORS|STYLES|CLASSES)/.test(src))
      .map(([file]) => file);
    expect(hits).toEqual([]);
  });
});

// @version v0.12.0
