/**
 * Tests — the QC flag card, rendered
 *
 * This suite renders `QcFlagCard` to static markup in English and
 * Spanish. It pins:
 *
 *   - the problem's label comes from the shared QC vocabulary, read from
 *     `problem` (an image-quality code a flag stores as `other`) and else
 *     from `problemType`;
 *   - a flag with no description shows its problem's label in its place;
 *   - a flag with a description shows the description.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import enCapture from "../../app/locales/en/capture";
import esCapture from "../../app/locales/es/capture";
import enFlags from "../../app/locales/en/qc_flags";
import esFlags from "../../app/locales/es/qc_flags";
import enCommon from "../../app/locales/en/common";
import esCommon from "../../app/locales/es/common";
import { QcFlagCard, type QcFlagCardData } from "../../app/components/qc-flags/qc-flag-card";

const FLAG: QcFlagCardData = {
  id: "flag-1",
  pageId: "page-1",
  problemType: "damaged",
  description: "Torn corner",
  status: "open",
  resolutionAction: null,
  resolverNote: null,
  reportedBy: "user-1",
  reportedByName: "Test Reporter",
  createdAt: Date.UTC(2026, 11, 20, 12),
};

async function render(flag: QcFlagCardData, lang: "en" | "es" = "en") {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({
    lng: lang,
    fallbackLng: "es",
    defaultNS: "common",
    resources: {
      en: { capture: enCapture, qc_flags: enFlags, common: enCommon },
      es: { capture: esCapture, qc_flags: esFlags, common: esCommon },
    },
    interpolation: { escapeValue: false },
  });
  const Stub = createRoutesStub([{ path: "/", Component: () => React.createElement(QcFlagCard, { flag }) }]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: ["/"] })));
}

const body = (html: string) => html.match(/<p class="mb-2 text-sm[^"]*">([^<]*)<\/p>/)?.[1];

describe("the QC flag card", () => {
  it("shows the description when the flag has one", async () => {
    const html = await render(FLAG);
    expect(html).toContain(">Damaged</span>");
    expect(body(html)).toBe("Torn corner");
  });

  it("shows the problem's label in place of an empty description", async () => {
    expect(body(await render({ ...FLAG, description: "" }))).toBe("Damaged");
    expect(body(await render({ ...FLAG, description: "" }, "es"))).toBe("Deteriorada");
  });

  it("labels a flag by its problem in the shared vocabulary", async () => {
    const html = await render({ ...FLAG, problemType: "other", problem: "glare", description: "Lamp reflection" });
    expect(html).toContain(">Glare/reflection</span>");
  });
});

// @version v0.12.0
