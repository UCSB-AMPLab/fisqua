/**
 * Tests — a deprecation that fails shows on the function page and list
 *
 * A function term is deprecated from its own page or from the functions
 * list, each through a route form, so the action's result reaches the
 * page. This suite renders both pages and pins that a deprecation that
 * answered `conflict` shows the shared failure banner, and that a list
 * with no failed deprecation shows none. A conflict on a term merged
 * since reaches the survivor's page as `?conflict=1`, which shows the
 * same banner.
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
import FunctionPage from "../../app/routes/_auth.admin.vocabularies.functions.$id";
import FunctionList from "../../app/routes/_auth.admin.vocabularies.functions";

const failure = (resources as any).en.common.save.failed as string;

async function render(Page: unknown, path: string, loaderData: unknown, actionData: unknown): Promise<string> {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([
    { path: path.split("?")[0], Component: () => React.createElement(Page as React.ComponentType<any>, { loaderData, actionData, params: { id: "t-1" }, matches: [] }) },
  ]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [path] })));
}

const pageData = {
  term: { id: "t-1", canonical: "Notario", category: null, status: "approved", notes: null, mergedInto: null, updatedAt: 1 },
  linkedEntities: [],
  totalLinked: 0,
};

const listData = {
  terms: [{ id: "t-1", canonical: "Notario", category: null, status: "approved", entityCount: 0 }],
  total: 1,
  page: 1,
  pageSize: 50,
  q: "",
  sort: "entityCount",
  dir: "desc",
  status: "approved",
  category: "",
};

describe("a deprecation that answered conflict", () => {
  it("shows the failure banner on the function page", async () => {
    const html = await render(FunctionPage, "/admin/vocabularies/functions/t-1", pageData, { error: "conflict" });
    expect(html).toContain(failure);
    expect(html).toContain('role="alert"');
  });

  it("shows the failure banner on the survivor's page, carried there from a term merged into it", async () => {
    const html = await render(FunctionPage, "/admin/vocabularies/functions/t-1?conflict=1", pageData, undefined);
    expect(html).toContain(failure);
    expect(html).toContain('role="alert"');
    expect(await render(FunctionPage, "/admin/vocabularies/functions/t-1", pageData, undefined)).not.toContain(failure);
  });

  it("shows the failure banner on the functions list", async () => {
    const html = await render(FunctionList, "/admin/vocabularies/functions", listData, { error: "conflict" });
    expect(html).toContain(failure);
    expect(html).toContain('role="alert"');
  });

  it("shows nothing on the functions list without one", async () => {
    expect(await render(FunctionList, "/admin/vocabularies/functions", listData, undefined)).not.toContain(failure);
    expect(await render(FunctionList, "/admin/vocabularies/functions", listData, { success: true })).not.toContain(failure);
  });
});

// @version v0.12.0
