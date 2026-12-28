/**
 * Tests — a possible duplicate's comparison, rendered
 *
 * This suite pins the comparison of the two records on the page of a
 * possible duplicate's task, in English and in Spanish: each record's
 * outside identifiers, the descriptions that name it with its roles and
 * the name as recorded, the people and places named in those
 * descriptions, and where the record came from, with a plain statement
 * when nothing records how it was created. Names and the history link to
 * their pages only for someone who may open them (`may.openRecords`). A
 * closed merge with no evidence, as one ruled before evidence was asked
 * for, shows its answer. A record merged away or deleted since is said to
 * be so, and nothing is claimed of a deleted one.
 *
 * Rendered with `renderToStaticMarkup` and an isolated i18next instance
 * over the real locale bundles, inside `createRoutesStub`.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import resources from "../../app/locales";
import { PairTaskPageView } from "../../app/components/work/pair-task-page";

async function makeI18n(lang: "en" | "es") {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({
    lng: lang,
    fallbackLng: "es",
    defaultNS: "common",
    resources,
    interpolation: { escapeValue: false },
  });
  return inst;
}

function side(over: Record<string, unknown>) {
  return {
    id: "x",
    name: "Juan de Mosquera",
    code: "ne-x",
    entityType: "person",
    dates: null,
    nameVariants: [],
    sources: null as object | null,
    wikidataId: null,
    viafId: null,
    dbeId: null,
    tgnId: null,
    placeType: null,
    mergedInto: null,
    gone: null as string | null,
    goneInto: null as string | null,
    shared: false,
    ...over,
  };
}

const LEFT = side({
  id: "left-id",
  code: "ne-left",
  wikidataId: "Q-prueba-1",
  descriptionTotal: 12,
  descriptions: [
    {
      id: "desc-1",
      title: "Pleito por tierras",
      referenceCode: "co-acc-1",
      dateExpression: "1711",
      dateStart: "1711-01-01",
      dateEnd: null,
      roles: ["plaintiff"],
      relationRoles: [],
      roleLabels: ["Rol de prueba"],
      nameAsRecorded: "Ju.o de Mosquera",
    },
  ],
  entities: [
    { id: "wit", name: "Pedro Testigo", code: "ne-wit", count: 12 },
    { id: "solo", name: "Solo Izquierda", code: "ne-solo", count: 1 },
  ],
  places: [{ id: "pop", name: "Popayán", code: "nl-pop", count: 3 }],
  origin: {
    createdAt: Date.UTC(2026, 3, 1),
    legacyIds: [{ provider: "django-zasqua", id: "801088" }],
    journal: null,
    pipeline: {
      createdAt: Date.UTC(2026, 3, 16),
      decisionSource: "agent",
      decisionRule: null,
      reasoning: "Same given name and surname.",
      mentionCount: 48,
      pipelineEntityId: "acc-00002",
    },
    splitFrom: [],
    absorbed: { count: 2, latestAt: Date.UTC(2026, 3, 16) },
  },
});

const RIGHT = side({
  id: "right-id",
  code: "ne-right",
  name: "Juan Mosquera",
  descriptionTotal: 0,
  descriptions: [],
  entities: [{ id: "wit", name: "Pedro Testigo", code: "ne-wit", count: 1 }],
  places: [],
  origin: {
    createdAt: Date.UTC(2026, 6, 3),
    legacyIds: [],
    journal: {
      userName: "Ana Archivista",
      note: null,
      createdAt: Date.UTC(2026, 6, 3),
      run: null,
    },
    pipeline: null,
    splitFrom: [],
    absorbed: null,
  },
});

const BARE = side({
  id: "bare-id",
  code: "ne-bare",
  descriptionTotal: 0,
  descriptions: [],
  entities: [],
  places: [],
  origin: {
    createdAt: Date.UTC(2026, 6, 3),
    legacyIds: [],
    journal: null,
    pipeline: null,
    splitFrom: [],
    absorbed: null,
  },
});

async function renderPage(lang: "en" | "es", right = RIGHT, over: { openRecords?: boolean; state?: string; result?: unknown } = {}) {
  const inst = await makeI18n(lang);
  const path = "/tareas/t1";
  const data = {
    page: "pair",
    task: { id: "t1", kind: "authorities.duplicate-pair", state: over.state ?? "backlog", writeId: "w1", createdAt: 1, reviewOutcome: null, reviewerPool: null },
    recordKind: "entities",
    project: null,
    filer: null,
    assignee: null,
    reviewer: null,
    shared: false,
    a: LEFT,
    b: right,
    facts: null,
    result: over.result ?? null,
    notes: [],
    comments: { list: [], open: false, viewer: { userId: "u1", isAdmin: true }, refIds: {} },
    may: { take: false, answer: false, review: false, approve: false, release: false, fileSplit: false, openRecords: over.openRecords ?? true },
    reviewWaived: { merge: false, apart: false, unsure: false },
    reviewerChange: null,
    me: "u1",
  };
  const Stub = createRoutesStub([{ path, Component: () => React.createElement(PairTaskPageView as any, { data }) }]);
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [path] })),
  );
}

describe("a possible duplicate's comparison", () => {
  it("shows what the descriptions and the record's history say of each record, in English", async () => {
    const html = await renderPage("en");
    for (const text of [
      "Q-prueba-1",
      "Named in",
      "co-acc-1",
      "Pleito por tierras",
      "Rol de prueba",
      "Recorded as “Ju.o de Mosquera”",
      "and 11 more",
      "Entities in the same descriptions",
      "Places in the same descriptions",
      "Popayán",
      "Origin",
      "Created by the automatic entity identification process",
      "Criterion: agent",
      "48 mentions",
      "Earlier identifiers",
      "django-zasqua",
      "2 records merged into this one",
      "Created by Ana Archivista",
    ]) {
      expect(html).toContain(text);
    }
  });

  it("shows them in Spanish", async () => {
    const html = await renderPage("es");
    for (const text of [
      "Aparece en",
      "Figura como “Ju.o de Mosquera”",
      "y 11 más",
      "Entidades en las mismas descripciones",
      "Lugares en las mismas descripciones",
      "Origen",
      "Creado por el proceso automático de identificación de entidades",
      "Criterio: agent",
      "48 menciones en las fuentes que analizó el proceso",
      "Identificadores anteriores",
      "Creado por Ana Archivista",
    ]) {
      expect(html).toContain(text);
    }
  });

  it("links the names and the history only for someone who may open those pages", async () => {
    const links = ['href="/admin/entities/wit"', 'href="/admin/places/pop"', 'href="/admin/entities/left-id/history"'];
    const open = await renderPage("en");
    for (const link of links) expect(open).toContain(link);
    const closed = await renderPage("en", RIGHT, { openRecords: false });
    expect(closed).not.toContain('href="/admin/');
    expect(closed).toContain("Pedro Testigo");
    expect(closed).toContain("2 records merged into this one");
  });

  it("says plainly when nothing records a record's origin", async () => {
    expect(await renderPage("en", BARE)).toContain("Fisqua has no record of how this record was created.");
    expect(await renderPage("es", BARE)).toContain("Fisqua no tiene constancia de cómo se creó este registro.");
  });

  it("shows a closed merge that carries no evidence", async () => {
    const html = await renderPage("en", RIGHT, { state: "done", result: { answer: "merge", survivorId: "left-id", note: "Nota de prueba" } });
    expect(html).toContain("Nota de prueba");
    expect(html).toContain("ne-left");
  });

  it("says that a record was merged away or deleted, in both languages", async () => {
    const closed = { state: "done", result: { answer: "merge", survivorId: "left-id", note: "" } };
    const merged = { ...RIGHT, gone: "merged", goneInto: "ne-left" };
    expect(await renderPage("en", merged, closed)).toContain("ne-right was merged into ne-left.");
    expect(await renderPage("es", merged, closed)).toContain("El registro ne-right se fusionó con ne-left.");
    expect(await renderPage("en", { ...merged, goneInto: null }, closed)).toContain("ne-right was merged into another record.");
    expect(await renderPage("es", { ...merged, goneInto: null }, closed)).toContain("El registro ne-right se fusionó con otro.");
    const deleted = { ...BARE, name: "ne-bare", gone: "deleted", origin: null };
    const en = await renderPage("en", deleted, { state: "withdrawn" });
    expect(en).toContain("ne-bare was deleted.");
    expect(en).not.toContain("Fisqua has no record of how this record was created.");
    expect(en).not.toContain("No descriptions attached yet");
    expect(await renderPage("es", deleted, { state: "withdrawn" })).toContain("Se eliminó el registro ne-bare.");
  });

  it("names the records a merge added to the sources only when they are given with a name", async () => {
    const withSources = (sources: object) => ({ ...RIGHT, sources });
    const merged = (record: object) => withSources({ is: "parts", parts: ["Card\nMerged into ", record, " on 2026-12-01"] });
    expect(await renderPage("en", merged({ name: "Ana", code: "ne-ana", href: null }))).toContain("Merged into Ana (ne-ana) on 2026-12-01");
    expect(await renderPage("en", merged({ name: null, code: null, href: null }))).toContain("Merged into a record you can&#x27;t open on 2026-12-01");
    expect(await renderPage("en", withSources({ is: "text", text: "Card" }))).toContain("Card");
    expect(await renderPage("es", withSources({ is: "changed" }))).toContain("Las fuentes no se muestran");
  });

  it("does not name a record this one was split from when it is given without a name", async () => {
    const split = { ...BARE, origin: { ...(BARE as any).origin, splitFrom: [{ createdAt: 1, userName: "Ana", sourceId: null, sourceName: null, sourceCode: null }] } };
    expect(await renderPage("en", split)).toContain("Split from a record you can&#x27;t open by Ana");
  });
});

/* @version v0.12.0 */
