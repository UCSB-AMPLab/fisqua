/**
 * Tests — the task bar on a split task's page
 *
 * This suite renders `SplitTaskBar` (`app/components/work/split-task-bar.tsx`)
 * for the holder of a split task and pins that release is one quiet
 * "Release to the backlog" button in the bar, with no note field until
 * it is chosen, so the work stays at the top of the page. It also pins
 * that the split workbench keeps each field clear of the sticky action
 * bar when the browser scrolls it into view.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import resources from "../../app/locales";
import { SplitTaskBar } from "../../app/components/work/split-task-bar";
import { WORKBENCH_CLASSES } from "../../app/components/admin/split-workbench";

async function render(may: Record<string, boolean>) {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: "en", fallbackLng: "es", resources, defaultNS: "common", interpolation: { escapeValue: false } });
  const task = { id: "t1", writeId: "w1", state: "assigned", assignee: "Juan", reviewer: null, reviewerPool: null, shared: true, notes: [], result: null, may: { answer: true, review: false, approve: false, take: false, release: false, ...may } };
  const Stub = createRoutesStub([{ path: "/", Component: () => React.createElement(SplitTaskBar, { task: task as any }) }]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n }, React.createElement(Stub, { initialEntries: ["/"] })));
}

describe("the split task bar", () => {
  it("offers release as one button, with no note field until it is chosen", async () => {
    const html = await render({ release: true });
    expect(html).toContain(">Release to the backlog<");
    expect(html).not.toContain("Why you are releasing it");
    expect(html).not.toContain('type="text"');
    expect(html).toContain("Review: the federation&#x27;s stewards");
  });

  it("keeps each field of the workbench clear of the sticky action bar", () => {
    expect(WORKBENCH_CLASSES.split(/\s+/)).toEqual(expect.arrayContaining(["[&_input]:scroll-mb-44", "[&_select]:scroll-mb-44", "[&_button]:scroll-mb-44"]));
  });
});

// @version v0.12.0
