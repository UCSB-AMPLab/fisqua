/**
 * Tests — the entry navigation on an entry whose description exists
 *
 * When Fisqua creates an entry's description, the entry's description
 * status becomes `promoted`. A proposer comes back to such an entry to
 * correct and resend a proposal, so the editor's entry navigation
 * (`EntryNav`) has to show it. This suite mounts the navigation in a
 * LinkeDOM document and pins that every description status, `promoted`
 * included, renders with its label and a badge colour.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import React from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { mount, mountDom } from "./dom";

let EntryNav: React.ComponentType<any>;
let resources: any;

beforeAll(async () => {
  mountDom("http://localhost/projects/pr-1/describe/en-1");
  EntryNav = (await import("../../app/components/description/entry-nav")).EntryNav as React.ComponentType<any>;
  resources = (await import("../../app/locales")).default;
});

async function render(descriptionStatus: string | null) {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  return mount(
    React.createElement(
      I18nextProvider,
      { i18n: inst },
      React.createElement(EntryNav, {
        currentIndex: 0,
        totalEntries: 3,
        currentEntry: { title: "Carta", referenceCode: "co-a-1", descriptionStatus },
        onPrev: () => {},
        onNext: () => {},
        prevDisabled: true,
        nextDisabled: false,
      }),
    ),
  );
}

describe("the entry navigation", () => {
  it("shows an entry whose description was created", async () => {
    const { container, unmount } = await render("promoted");
    expect(container.textContent).toContain("Description created");
    expect(container.querySelector("span.rounded-full")?.className).toMatch(/bg-/);
    await unmount();
  });

  it("shows an entry nobody has been assigned as not started", async () => {
    const { container, unmount } = await render(null);
    expect(container.textContent).toContain("Not started");
    await unmount();
  });

  it("shows every other description status with its label", async () => {
    for (const [status, label] of [["unassigned", "Not started"], ["in_progress", "In progress"], ["described", "Described"], ["approved", "Approved"]]) {
      const { container, unmount } = await render(status);
      expect(container.textContent).toContain(label);
      await unmount();
    }
  });
});

// @version v0.12.0
