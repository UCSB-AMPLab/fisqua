/**
 * Tests — a rejection that fails shows on the vocabulary review's banner
 *
 * The vocabulary review takes rulings three ways: a card's keep or merge
 * and a row's approval go through fetchers, and a row's rejection goes
 * through the inline panel's form, whose result reaches the page as its
 * action data. This suite renders the page and pins that a failed
 * rejection shows the page's generic failure banner, the one a failed
 * merge shows, and that a successful one shows none. The fetcher paths
 * cannot be driven by a static render; their results reach the same
 * banner through the page's effects.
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
import ReviewQueuePage from "../../app/routes/_auth.admin.decisions.vocabulary";

const loaderData = {
  terms: [
    { id: "t-1", canonical: "Notario", proposedByName: null, createdAt: 1_800_000_000_000, entityCount: 1 },
  ],
  total: 1,
  page: 1,
  totalPages: 1,
  vocabMatches: [],
};

async function render(actionData: unknown): Promise<string> {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const path = "/admin/decisions/vocabulary";
  const Stub = createRoutesStub([
    { path, Component: () => React.createElement(ReviewQueuePage as React.ComponentType<any>, { loaderData, actionData, params: {}, matches: [] }) },
  ]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [path] })));
}

const failure = (resources as any).en.decisions.errorGeneric as string;

describe("the vocabulary review's banner", () => {
  it("shows a rejection that answered conflict", async () => {
    const html = await render({ ok: false, error: "conflict" });
    expect(html).toContain(failure);
    expect(html).toContain('role="alert"');
  });

  it("shows nothing after a rejection that saved", async () => {
    expect(await render({ ok: true, action: "rejected" })).not.toContain(failure);
  });

  it("shows nothing before any ruling", async () => {
    expect(await render(undefined)).not.toContain(failure);
  });
});

// @version v0.12.0
