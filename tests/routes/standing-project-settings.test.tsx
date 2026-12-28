/**
 * Tests — the standing project's settings page
 *
 * This suite renders the project settings page
 * (`app/routes/_auth.projects.$id.settings.tsx`) for the workspace's
 * standing project for authority work and for an ordinary project. It
 * pins that the standing project's name is shown as text, not as a
 * field, with the note that it cannot be renamed, archived or deleted
 * directly under it, and that its page offers no archive or delete;
 * an ordinary project keeps its name field and its danger zone.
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
import ProjectSettings from "../../app/routes/_auth.projects.$id.settings";

async function render(standing: boolean) {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: "en", fallbackLng: "es", resources, defaultNS: "common", interpolation: { escapeValue: false } });
  const project = { id: "p1", name: "Autoridades: Neogranadina", description: null, conventions: null, settings: standing ? '{"standing":"authorities"}' : null, archivedAt: null };
  const loaderData = { project, isSuperAdmin: false, documentSubtypes: [], standing };
  const Page = ProjectSettings as unknown as React.ComponentType<any>;
  const Stub = createRoutesStub([{ path: "/", Component: () => React.createElement(Page, { loaderData, params: { id: "p1" }, matches: [] }) }]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n }, React.createElement(Stub, { initialEntries: ["/"] })));
}

describe("the standing project's settings", () => {
  it("shows the name as text with the note under it, and no archive or delete", async () => {
    const html = await render(true);
    expect(html).not.toMatch(/<input[^>]*type="text"[^>]*id="name"/);
    const name = html.indexOf("Autoridades: Neogranadina");
    const note = html.indexOf("cannot be renamed, archived or deleted");
    const description = html.indexOf('id="description"');
    expect(name).toBeGreaterThan(-1);
    expect(note).toBeGreaterThan(name);
    expect(note).toBeLessThan(description);
    expect(html).not.toContain('value="archiveProject"');
    expect(html).not.toContain('value="deleteProject"');
    expect(html).not.toContain("Danger zone");
  });

  it("keeps an ordinary project's name field and danger zone", async () => {
    const html = await render(false);
    expect(html).toMatch(/<input[^>]*type="text"[^>]*id="name"/);
    expect(html).toContain('value="archiveProject"');
    expect(html).not.toContain("cannot be renamed, archived or deleted");
  });
});

// @version v0.12.0
