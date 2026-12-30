/**
 * Tests — the table of volumes, rendered
 *
 * This suite renders the table and its filters in English and Spanish.
 * It pins that every stage a module can give has a label in both
 * languages; a warning in saffron and none in madder; a link only where
 * the row carries one; markup in a title shown as text; the open tasks
 * with the number of the rest; and that the links between pages keep the
 * filters.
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
import { VolumeFilters } from "../../app/components/work/volume-filters";
import { VolumeTable } from "../../app/components/work/volume-table";
import type { BoardCell, BoardRow, VolumeBoardPage } from "../../app/lib/volume-board";

const cell = (stage: string, over: Partial<BoardCell> = {}): BoardCell => ({ stage, warnings: [], href: null, ...over });
const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  id: "d-1", title: "Protocolo 1", code: "co-test-1", href: null, tasks: [], moreTasks: 0, ...over,
  cells: { capture: cell("none"), processing: cell("none"), preservation: cell("none"), cataloguing: cell("none"), export: cell("unpublished"), ...over.cells },
});

async function render(rows: BoardRow[], lang: "en" | "es" = "en", over: Partial<VolumeBoardPage> = {}, address = "/volumenes") {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: lang, resources: { en, es }, interpolation: { escapeValue: false } });
  const board: VolumeBoardPage = { rows, total: rows.length, page: 1, pageSize: 50, filter: { q: "", project: "", held: "", tasks: false }, ...over };
  const Stub = createRoutesStub([
    {
      path: "/volumenes",
      Component: () => (
        <>
          <VolumeFilters filter={board.filter} projects={[{ id: "p-1", name: "Project one" }]} />
          <VolumeTable board={board} empty="Nothing here" />
        </>
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={[address]} />
    </I18nextProvider>,
  );
}

const STAGES = {
  capture: ["none", "delivered", "in_qc", "retakes_requested", "qc_passed", "refused"],
  processing: ["none", "received", "processed", "published"],
  preservation: ["none", "registered", "preserved", "unknown"],
  cataloguing: ["none", "unstarted", "segmenting", "segmented", "segmentation_approved", "describing", "described", "reviewed", "promoted"],
  export: ["unpublished", "awaiting_export", "exported"],
} as const;

describe("the table of volumes", () => {
  it("has a label for every stage and warning, in both languages", () => {
    for (const locale of [en, es]) {
      for (const [column, stages] of Object.entries(STAGES)) expect(Object.keys((locale.volume_board.stage as any)[column]).sort()).toEqual([...stages].sort());
      expect(locale.volume_board.warning).toMatchObject({
        capture: { failing: expect.any(String) },
        processing: { failing: expect.any(String), restricted: expect.any(String) },
        preservation: { failing: expect.any(String), overdue: expect.any(String) },
        export: { changed: expect.any(String) },
      });
    }
  });

  it("shows stages, warnings and links, and a title's markup as text", async () => {
    const html = await render([
      row({
        title: "<b>Protocolo</b>",
        href: "/admin/descriptions/d-1",
        cells: { ...row().cells, processing: cell("processed", { warnings: ["failing", "restricted"], href: "/admin/capture/volumes?state=failed" }), preservation: cell("registered", { warnings: ["overdue"] }) },
      }),
    ]);
    expect(html).toContain("&lt;b&gt;Protocolo&lt;/b&gt;");
    expect(html).toMatch(/<a[^>]*href="\/admin\/capture\/volumes\?state=failed"[^>]*>Processed<\/a>/);
    expect(html).toMatch(/data-warning="failing" class="[^"]*saffron/);
    expect(html).toMatch(/data-warning="restricted" class="[^"]*stone/);
    expect(html).toContain("Check overdue");
    expect(html).not.toContain("madder");
    expect(html).toMatch(/<span class="text-stone-700">Registered<\/span>/);
    expect(await render([row()], "es")).toContain("En ningún proyecto");
  });

  it("lists the open tasks and the number of the rest", async () => {
    const card = {
      task: { id: "t-1", tenantId: "t", projectId: "p", kind: "k", subjectType: "volume", subjectId: "v", state: "in_progress", assigneeId: "u", reviewerId: null, reviewerPool: null, writeId: "w", closedAt: null },
      workspace: { id: "t", slug: "t", name: "T" }, kindLabelKey: "work:kind.cataloguing.segmentation", record: { label: null, type: null, page: null },
      volumeCode: null, volumeName: null, volumeId: "v", projectName: null, assignee: { id: "u", name: "Doer", email: "doer@example.test", pronouns: null }, reviewer: null, daysInState: 0, href: "/projects/p/volumes/v",
    } as BoardRow["tasks"][number];
    const html = await render([row({ tasks: [card], moreTasks: 0 })]);
    expect(html).toMatch(/<a[^>]*href="\/projects\/p\/volumes\/v"[^>]*>Segmentation<\/a>/);
    expect(html).toContain('data-state="in_progress"');
    expect(html).toContain("Doer");
    expect(html).not.toContain("<details");
    // From the fourth on, the tasks are in a disclosure, which says so when there are too many to list.
    const cards = [1, 2, 3, 4, 5].map((n) => ({ ...card, href: null, task: { ...card.task, id: `t-${n}` }, assignee: { ...card.assignee!, name: `Doer ${n}` } }));
    const long = await render([row({ tasks: cards, moreTasks: 7 })]);
    const [shown, rest] = long.split("<details");
    expect(shown).toContain("Doer 3");
    expect(shown).not.toContain("Doer 4");
    expect(rest).toMatch(/<summary[^>]*>.*9 more.*<\/summary>/);
    expect(rest).toMatch(/Doer 4.*Doer 5.*7 more tasks are not listed here/);
    expect(await render([row({ tasks: cards.slice(0, 4) })], "es")).toContain("1 más");
    expect(await render([row()])).toContain("No open tasks");
  });

  it("keeps the filters in the links between pages, and says when there is nothing", async () => {
    const html = await render([row()], "en", { total: 120 }, "/volumenes?q=notaria&tasks=1");
    expect(html).toContain('href="/volumenes?q=notaria&amp;tasks=1&amp;page=2"');
    expect(await render([])).toContain("Nothing here");
  });
});

// @version v0.12.0
