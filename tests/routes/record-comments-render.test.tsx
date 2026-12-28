/**
 * Tests — the comments of a record, rendered
 *
 * This suite renders the body of the Comments pages, the link to them in
 * a record's header and the list of open threads, in English and
 * Spanish. It pins that the open threads come before the resolved ones,
 * which stand in a closed disclosure; that each comment's writer alone
 * is offered its edit, and the writer or whoever moderates the thread
 * its deletion; that a steward is told whose thread it is; that markup
 * in a comment is shown as text; that an admin is offered to turn an
 * open thread into a task, and that a thread whose task is open links it
 * and offers neither to resolve nor to delete the thread; what the
 * task's page offers its doer and its reviewer; and that the header's link gives the
 * number of open threads and is not there without the page.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import en from "../../app/locales/en";
import es from "../../app/locales/es";
import { CommentsLink } from "../../app/components/admin/comments-link";
import { RecordComments } from "../../app/components/admin/record-comments";
import type { RecordThread } from "../../app/lib/record-threads";
import { FollowUpTaskPageView } from "../../app/components/work/follow-up-task-page";
import OpenThreadsPage from "../../app/routes/_auth.comentarios";

async function render(node: React.ReactElement, lang: "en" | "es" = "en") {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: lang, resources: { en, es }, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([{ path: "/", Component: () => node }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub />
    </I18nextProvider>,
  );
}

const comment = (id: string, authorId: string, body: string) => ({ id, author: `Name of ${authorId}`, authorId, role: null, pronouns: null, isSystem: false, body, quote: null, quoteRef: null, note: null, createdAt: 1_760_000_000_000, editedAt: null });
const thread = (id: string, over: Partial<RecordThread> = {}): RecordThread => ({ id, workspace: null, resolved: null, lastAt: 1, moderated: false, task: null, comments: [comment(id, "u-1", `Words of ${id}`)], ...over });
const page = (threads: RecordThread[], lang?: "en" | "es") =>
  render(<RecordComments eyebrow="Entities" record={{ name: "Person A", code: "ne-a00001" }} recordTo="/admin/entities/e" threads={threads} userId="u-1" assignees={[{ id: "u-3", name: "Cam", email: "cam@example.test", pronouns: null, standing: "cataloguer", lead: false }]} />, lang);
const times = (html: string, text: string) => html.split(text).length - 1;

describe("the comments of a record", () => {
  it("shows the open threads, then the resolved ones in a closed disclosure", async () => {
    const html = await page([thread("t-1", { comments: [comment("t-1", "u-1", "<b>Bold</b>"), comment("t-2", "u-2", "A reply")] }), thread("t-3", { resolved: { by: "Ana", at: 1_760_000_000_000 } })]);
    expect(html).toContain("&lt;b&gt;Bold&lt;/b&gt;");
    const at = html.indexOf("<details");
    expect(html.indexOf('id="t-1"')).toBeLessThan(at);
    expect(html.indexOf('id="t-3"')).toBeGreaterThan(at);
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain("Resolved (1)");
    expect(html).toContain("Resolved by Ana on 2025-10-09");
    expect(times(html, 'maxLength="2000"')).toBe(3);
  });

  it("offers the edit to the writer, and the deletion to the writer and to whoever moderates the thread", async () => {
    const comments = [comment("t-1", "u-2", "One"), comment("t-2", "u-1", "Two")];
    const own = await page([thread("t-1", { comments })]);
    expect([times(own, ">Edit<"), times(own, ">Delete<")]).toEqual([1, 1]);
    const moderated = await page([thread("t-1", { comments, moderated: true })]);
    expect([times(moderated, ">Edit<"), times(moderated, ">Delete<")]).toEqual([1, 2]);
  });

  it("says whose thread it is, only of another workspace's, and says so when there is none open", async () => {
    expect(await page([thread("t-1", { workspace: "Other archive" })], "es")).toContain("Hilo del espacio de trabajo Other archive");
    expect(await page([thread("t-1")], "es")).not.toContain("Hilo de");
    expect(await page([], "es")).toContain("Este registro no tiene hilos abiertos.");
  });
});

describe("a thread and its task", () => {
  const offer = 'value="turnIntoTask"';

  it("offers a task to an admin, of an open thread with no open task", async () => {
    const html = await page([thread("t-1", { moderated: true })]);
    expect(html).toContain(offer);
    expect(html).toContain("Cam");
    expect(html).toContain("Mark as resolved");
    expect(await page([thread("t-1")])).not.toContain(offer);
    expect(await page([thread("t-1", { moderated: true, resolved: { by: null, at: 1 } })])).not.toContain(offer);
    expect(await page([thread("t-1", { moderated: true, task: { open: false, state: "withdrawn", href: "/tareas/k" } })])).toContain(offer);
  });

  it("links an open task, and offers neither to resolve nor to delete the thread", async () => {
    const task = { open: true, state: "assigned" as const, href: "/tareas/k" };
    const html = await page([thread("t-1", { moderated: true, task, comments: [comment("t-1", "u-1", "One"), comment("t-2", "u-1", "Two")] })], "es");
    expect(html).toContain('href="/tareas/k"');
    expect(html).toContain("Seguimiento a un comentario");
    expect(html).not.toContain("Marcar como resuelto");
    expect(html).not.toContain(offer);
    expect(times(html, ">Eliminar<")).toBe(1);
    expect(await page([thread("t-1", { task: { ...task, href: null } })])).not.toContain("/tareas/");
  });

  it("gives the task's page to its doer and its reviewer", async () => {
    const may = { take: false, answer: false, review: false, release: false, withdraw: false };
    const data = {
      page: "follow-up", task: { id: "k", kind: "records.follow-up", state: "assigned", writeId: "w" }, record: { name: "A <letter>", code: "co-1", href: "/admin/descriptions/d" }, threadHref: "/admin/descriptions/d/comments#t-1",
      thread: thread("t-1"), project: "Project", filer: "Ana", assignee: "Ben", reviewer: null, result: null, notes: [{ event: "withdrawn", note: "Not needed", by: "Ana", at: 1 }], may, reviewWaived: false,
    };
    const show = (over: object, lang?: "en" | "es") => render(<FollowUpTaskPageView data={{ ...data, ...over } as any} />, lang);
    const doer = await show({ may: { ...may, answer: true } });
    for (const text of ["A &lt;letter&gt;", 'href="/admin/descriptions/d"', 'href="/admin/descriptions/d/comments#t-1"', "Words of t-1", "Describe what you did", "Submit for review", "Withdrawn by Ana"]) expect(doer).toContain(text);
    expect(await show({ may: { ...may, answer: true }, reviewWaived: true }, "es")).toContain("Terminar la tarea");
    const reviewer = await show({ result: "Corrected the date.", may: { ...may, review: true } }, "es");
    for (const text of ["Corrected the date.", "Aprobar", "Devolver"]) expect(reviewer).toContain(text);
    expect(reviewer).not.toContain("Describe lo que hiciste");
  });
});

describe("the link in a record's header", () => {
  it("gives the number of open threads, none when there are none, and is not there without the page", async () => {
    const link = (open: number | null, lang?: "en" | "es") => render(<CommentsLink to="/x/comments" open={open} />, lang);
    expect(await link(1)).toContain("1 open thread<");
    expect(await link(3, "es")).toContain("3 hilos abiertos<");
    expect(await link(0)).toContain('href="/x/comments"');
    expect(await link(0)).not.toContain("open thread");
    expect(await link(null)).toBe("");
  });
});

describe("the list of open threads", () => {
  const row = { id: "t-1", type: "entity", name: "Person <A>", code: null, href: "/admin/entities/e/comments#t-1", opening: "First words", author: null, workspace: "Other archive", replies: 2, lastAt: 1_760_000_000_000 };
  const Page = OpenThreadsPage as unknown as React.ComponentType<{ loaderData: unknown }>;
  const list = (over: object, lang?: "en" | "es") => render(<Page loaderData={{ rows: [row], total: 51, page: 1, pageSize: 50, types: ["entity", "place"], type: "entity", ...over }} />, lang);

  it("links each thread, and keeps the filter in the links between pages", async () => {
    const html = await list({});
    expect(html).toContain('href="/admin/entities/e/comments#t-1"');
    expect(html).toContain("Person &lt;A&gt;");
    expect(html).toContain("Thread from the Other archive workspace");
    expect(html).toContain("?type=entity&amp;page=2");
    expect(times(html, "<option")).toBe(3);
  });

  it("says that there are none, with a filter and without", async () => {
    expect(await list({ rows: [], total: 0, type: "" }, "es")).toContain("No hay hilos abiertos.");
    expect(await list({ rows: [], total: 0 }, "es")).toContain("No hay hilos abiertos sobre registros de este tipo.");
  });
});

// @version v0.12.0
