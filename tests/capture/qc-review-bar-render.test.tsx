/**
 * Tests — the capture QC viewer's review bar, rendered
 *
 * This suite renders the review bar (`QcReviewBar`) to static markup in
 * English and Spanish and pins what each reader sees: the doer, the
 * review's state, "Assigned to you", the line that nothing goes to the
 * scanner during the review and "Finish the review"; a reviewer of a
 * review in review, its doer's name, Approve and Send back, and no
 * Finish; a reader who is neither, the state and the doer alone.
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
import enWork from "../../app/locales/en/work";
import esWork from "../../app/locales/es/work";
import enWorkflow from "../../app/locales/en/workflow";
import esWorkflow from "../../app/locales/es/workflow";
import { QcReviewBar } from "../../app/components/capture/viewer/qc-review-bar";
import type { ViewerReview } from "../../app/lib/capture/viewer";

async function render(review: ViewerReview, lng: "en" | "es" = "en"): Promise<string> {
  const i18n = i18next.createInstance();
  await i18n.init({
    lng,
    resources: {
      en: { capture: enCapture, work: enWork, workflow: enWorkflow },
      es: { capture: esCapture, work: esWork, workflow: esWorkflow },
    },
    interpolation: { escapeValue: false },
  });
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <QcReviewBar volumeId="v-1" review={review} counts={{ approved: 1, rejected: 1, excluded: 0, undecided: 1 }} saved onShowRejected={() => {}} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

const base: ViewerReview = { taskId: "t-1", state: "in_progress", writeId: "w-1", assignee: { id: "u-1", name: "Test Doer" }, isDoer: true, mayReview: false };

describe("the review bar", () => {
  it("shows the doer their review, the line on the scanner and Finish", async () => {
    const html = await render(base);
    expect(html).toContain("In progress");
    expect(html).toContain("Assigned to you");
    expect(html).toContain("Nothing goes to the scanner during the review.");
    expect(html).toContain("Finish the review");
    expect(html).not.toContain("Approve");
    const es = await render(base, "es");
    expect(es).toContain("Asignada a ti");
    expect(es).toContain("Durante la revisión no se envía nada al escáner.");
    expect(es).toContain("Terminar la revisión");
  });

  it("shows a reviewer Approve and Send back on a review in review", async () => {
    const html = await render({ ...base, state: "in_review", isDoer: false, mayReview: true });
    expect(html).toContain("In review");
    expect(html).toContain("Test Doer");
    expect(html).toContain("Approve");
    expect(html).toContain("Send back");
    expect(html).not.toContain("Finish the review");
  });

  it("shows anyone else the state and the doer alone", async () => {
    const html = await render({ ...base, isDoer: false });
    expect(html).toContain("Test Doer");
    expect(html).not.toContain("Finish the review");
    expect(html).not.toContain("Approve");
  });
});

// @version v0.12.0
