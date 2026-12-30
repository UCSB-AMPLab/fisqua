/**
 * Tests — the history of a record, rendered
 *
 * This suite renders the page's body from entries of each type, in
 * English and Spanish. It pins that a value with markup in it is shown
 * as text; that a long value is cut with the whole of it on the page; a
 * field's label in the tenant's descriptive standard and its stored name
 * when it has none; a change under the name of the task that caused it,
 * with its doer and reviewer; a record, run or task without a link where
 * the reader may not open it; and the links between pages.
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
import { RecordHistory } from "../../app/components/admin/record-history";
import { VALUE_CUT, type HistoryEntry, type RecordHistoryPage } from "../../app/lib/record-history";

async function render(entries: HistoryEntry[], over: Partial<RecordHistoryPage> = {}, lang: "en" | "es" = "en", standard: "isadg" | "rad" = "isadg") {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: lang, resources: { en, es }, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([
    {
      path: "/admin/descriptions/:id/history",
      Component: () => (
        <RecordHistory eyebrow="Descriptions" recordType="description" record={{ name: "A letter", code: "co-test-1" }} recordTo="/admin/descriptions/d-1" standard={standard} history={{ entries, earlier: null, latest: true, ...over }} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={["/admin/descriptions/d-1/history"]} />
    </I18nextProvider>,
  );
}

const base = { id: "e-1", at: Date.UTC(2026, 11, 1, 15, 30), person: "Doer", reviewer: null };
const change = (over: Partial<Extract<HistoryEntry, { type: "change" }>> = {}): HistoryEntry => ({ ...base, type: "change", action: "update", fields: [], note: null, run: null, task: null, ...over });
const text = (value: string) => ({ is: "text" as const, text: value });

describe("the history page", () => {
  it("shows markup in a value, a note or a name as text", async () => {
    const markup = '<img src=x onerror="alert(1)"><b>bold</b>';
    const html = await render([
      change({ person: markup, note: markup, fields: [{ field: "title", before: { is: "empty" }, after: text(markup) }, { field: "scopeContent", before: text(markup.repeat(20)), after: { is: "empty" } }] }),
      { ...base, id: "e-2", type: "link", action: "link", record: { name: markup, code: null, href: null }, role: markup, note: null, run: { kind: "import", message: markup, href: null }, task: null },
    ]);
    expect(html).not.toMatch(/<img|<b>/);
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
  });

  it("cuts a long value and keeps the whole of it on the page", async () => {
    const long = "palabra ".repeat(100).trim();
    const html = await render([change({ fields: [{ field: "scopeContent", before: text("short"), after: text(long) }] })]);
    expect(html).toContain(`${long.slice(0, VALUE_CUT).trimEnd().replace(/ \S*$/, "")}`);
    expect(html).toContain("<details");
    expect(html).toContain("Show the whole value");
    expect(html).toContain(`>${long}</span>`);
    expect(html.match(/<details/g)).toHaveLength(1);
  });

  it("shows the items a list lost and gained, and its whole values on request", async () => {
    const list = { field: "functions", before: text("Cura\nTestigo"), after: text("Testigo\nAlcalde") };
    const html = await render([change({ fields: [{ ...list, items: { removed: ["Cura"], added: ["Alcalde"] } }] })]);
    const [shown, whole] = html.split("<details");
    expect(shown).toMatch(/Removed<\/p><ul><li>Cura<\/li><\/ul>.*Added<\/p><ul><li>Alcalde<\/li><\/ul>/);
    expect(shown).not.toContain("Testigo");
    expect(whole).toMatch(/Show the whole value.*Before<\/p>Cura\nTestigo.*After<\/p>Testigo\nAlcalde/s);
    expect(await render([change({ fields: [{ ...list, items: { removed: [], added: ["Alcalde"] } }] })])).not.toContain("Removed</p>");
  });

  it("names a field as its form does, and by its stored name when it has no label", async () => {
    const fields = [{ field: "title", before: text("a"), after: text("b") }, { field: "retiredField", before: { is: "flag" as const, value: false }, after: { is: "flag" as const, value: true } }];
    const html = await render([change({ fields })]);
    expect(html).toMatch(/<dt[^>]*>Title<\/dt>/);
    expect(html).toMatch(/<dt[^>]*>retiredField<\/dt>/);
    expect(html).toContain(">Yes<");
    expect(await render([change({ fields })], {}, "en", "rad")).toMatch(/<dt[^>]*>Title proper<\/dt>/);
    expect(await render([change({ fields })], {}, "es")).toMatch(/<dt[^>]*>Título<\/dt>/);
  });

  it("shows a change under the task that caused it, with its doer and reviewer", async () => {
    const task = { kindLabelKey: "work:kind.cataloguing.description", href: "/projects/p/describe/e" };
    const html = await render([change({ task, reviewer: "Reviewer" })]);
    expect(html).toMatch(new RegExp(`<a[^>]*href="/projects/p/describe/e"[^>]*>Task: ${en.work.kind.cataloguing.description}</a>`));
    expect(html).toContain("Record edited");
    expect(html).toContain("Doer");
    expect(html).toContain("Reviewed by Reviewer");
    expect(html).toContain("2026-12-01");
    const without = await render([change({ task: null, reviewer: "Reviewer" })]);
    expect(without).not.toContain("Task:");
    expect(without).toContain("Record edited");
  });

  it("shows an operation under the task it carried out, and alone without one", async () => {
    const operation = (task: { kindLabelKey: string; href: string | null } | null): HistoryEntry => ({
      ...base, type: "operation", operation: "separate", direction: "source", record: { name: "Person B", code: null, href: "/admin/entities/ent-b" }, reason: "Different dates", movedLinks: null, droppedLinks: null, leftBehind: null, task,
    });
    const title = en.authorities.histSeparate.replace("{{name}}", "Person B");
    const kind = en.work.kind.authorities["duplicate-pair"];
    const html = await render([operation({ kindLabelKey: "work:kind.authorities.duplicate-pair", href: "/tareas/t-1" })]);
    expect(html).toMatch(new RegExp(`<a[^>]*href="/tareas/t-1"[^>]*>Task: ${kind}</a>`));
    expect(html).toMatch(new RegExp(`<a[^>]*href="/admin/entities/ent-b"[^>]*>${title}</a>`));
    expect(await render([operation({ kindLabelKey: "work:kind.authorities.duplicate-pair", href: null })])).toMatch(new RegExp(`<span[^>]*>Task: ${kind}</span>`));
    const alone = await render([operation(null)]);
    expect(alone).not.toContain("Task:");
    expect(alone).toContain(title);
  });

  it("links only what the reader may open, and says so of a record they cannot", async () => {
    const link = (record: { name: string | null; code: string | null; href: string | null }, run: any): HistoryEntry => ({ ...base, type: "link", action: "link", record, role: "witness", note: null, run, task: null });
    const open = await render([link({ name: "Person A", code: null, href: "/admin/entities/e" }, { kind: "revert", message: "Wrong file", href: "/admin/imports/runs/r" })]);
    expect(open).toMatch(/<a[^>]*href="\/admin\/entities\/e"[^>]*>Link added: Person A<\/a>/);
    expect(open).toMatch(/<a[^>]*href="\/admin\/imports\/runs\/r"[^>]*>Reversal of an import: Wrong file<\/a>/);
    expect(open).toContain(`Role: ${en.descriptions_admin.role_witness}`);
    const closed = await render([link({ name: null, code: null, href: null }, { kind: "import", message: null, href: null })]);
    expect(closed).not.toMatch(/admin\/(entities|imports)/);
    expect(closed).toContain("a record you can&#x27;t open");
    expect(closed).toContain("Changed by an import");
  });

  it("shows the records a value names, and only that a value it cannot show has changed", async () => {
    const closed = { name: null, code: null, href: null };
    const open = { name: "Person B", code: "ne-b00001", href: "/admin/entities/ent-b" };
    const change: HistoryEntry = {
      ...base, type: "change", action: "update", note: null, run: null, task: null,
      fields: [
        { field: "sources", before: { is: "empty" }, after: { is: "parts", parts: ["<i>Card</i>\nMerged into ", closed, " on 2026-12-01"] } },
        { field: "notes", before: { is: "empty" }, after: { is: "parts", parts: ["x ".repeat(200), open] } },
        { field: "foldedInto", before: { is: "empty" }, after: { is: "records", records: [closed, open] } },
        { field: "tenantId", before: { is: "changed" }, after: { is: "changed" } },
      ],
    };
    const html = await render([change]);
    expect(html).toMatch(/&lt;i&gt;Card&lt;\/i&gt;\nMerged into .*a record you can&#x27;t open.* on 2026-12-01/s);
    expect(html).toMatch(/<a[^>]*href="\/admin\/entities\/ent-b"[^>]*>Person B<\/a>/);
    expect(html).toContain("Show the whole value");
    expect(html).toContain("The value changed. It is not shown here.");
    expect(html.match(/>Before</g)).toHaveLength(3);
    expect(await render([change], {}, "es")).toContain("El valor cambió, pero no se muestra aquí.");
  });

  it("shows a task with its state and people, and the paging links", async () => {
    const task: HistoryEntry = { ...base, type: "task", person: null, reviewer: null, reviewedByStewards: true, state: "in_review", task: { kindLabelKey: "work:kind.authorities.proposal", href: null } };
    const html = await render([task], { earlier: "1000_abc", latest: false }, "es");
    expect(html).toContain('data-state="in_review"');
    expect(html).toContain("Sin asignar");
    expect(html).toContain(es.work.card.reviewer_pool);
    expect(html).toContain('href="/admin/descriptions/d-1/history?before=1000_abc"');
    expect(html).toContain("Ver anteriores");
    expect(html).toContain("Volver a lo más reciente");
    expect(await render([])).toContain("nothing in its history");
  });
});

// @version v0.12.0
