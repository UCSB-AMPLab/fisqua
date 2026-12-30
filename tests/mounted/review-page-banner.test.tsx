/**
 * Tests — the vocabulary review's banner across a move to another page
 *
 * The vocabulary review shows one failure banner for the latest ruling
 * submitted on it. This suite mounts the page in a LinkeDOM document and
 * pins that a failed rejection shows the banner, and that moving to
 * another page of the queue clears it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import React, { act, useState } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import { mount, mountDom } from "./dom";

let Page: React.ComponentType<any>;
let resources: any;

beforeAll(async () => {
  mountDom("http://localhost/admin/decisions/vocabulary");
  Page = (await import("../../app/routes/_auth.admin.decisions.vocabulary")).default as React.ComponentType<any>;
  resources = (await import("../../app/locales")).default;
});

const onPage = (page: number) => ({
  terms: [{ id: `t-${page}`, canonical: `Notario ${page}`, proposedByName: null, createdAt: 1_800_000_000_000, entityCount: 1 }],
  total: 40,
  page,
  totalPages: 2,
  vocabMatches: [],
});

describe("the vocabulary review's banner", () => {
  it("clears a failed rejection's banner on a move to another page of the queue", async () => {
    let show: (state: { loaderData: unknown; actionData: unknown }) => void = () => {};
    function Holder() {
      const [state, setState] = useState<{ loaderData: unknown; actionData: unknown }>({ loaderData: onPage(1), actionData: { ok: false, error: "conflict" } });
      show = setState;
      return React.createElement(Page, { ...state, params: {}, matches: [] });
    }
    const inst = i18next.createInstance();
    await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
    const Stub = createRoutesStub([{ path: "/admin/decisions/vocabulary", Component: Holder }]);
    const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/admin/decisions/vocabulary"] })));
    const failure = resources.en.decisions.errorGeneric as string;
    expect(page.container.textContent).toContain(failure);
    await act(async () => show({ loaderData: onPage(2), actionData: undefined }));
    expect(page.container.textContent).not.toContain(failure);
    await page.unmount();
  });
});

// @version v0.12.0
