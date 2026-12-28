/**
 * Tests — the split workbench asks for more entry links under the task
 *
 * This suite mounts `SplitWorkbench` in a LinkeDOM document at a split
 * task's page (`?task=`), with more links from entries than the first
 * page shows, and pins that the "show more" button asks the route for
 * the next page with every search parameter the page has, `task`
 * included, and adds the links it gets back after the first; a link
 * on an entry the person may not open is listed unnamed, with no volume
 * code or role.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import React, { act } from "react";
import { createRoutesStub } from "react-router";
import { mount, mountDom, settle } from "./dom";

let Workbench: React.ComponentType<any>;
const loads: string[] = [];

beforeAll(async () => {
  mountDom("http://localhost/admin/entities/e-1/split?task=t-1&tab=entries");
  Workbench = (await import("../../app/components/admin/split-workbench")).SplitWorkbench as React.ComponentType<any>;
});

const link = (i: number) => ({ id: `ee-${i}`, role: "creator", entryTitle: `Carta ${i}`, volumeCode: "v-1" });

describe("the split workbench's entry links", () => {
  it("asks for the next page under the page's search parameters, task included", async () => {
    const t = (key: string) => key;
    const Page = () =>
      React.createElement(Workbench, {
        eyebrow: "Split",
        record: "Ana Ruiz",
        recordCode: "ne-a",
        cards: { cards: [], totalCards: 0, totalLinks: 0, hiddenCards: 0, allLinkIds: [] },
        entryLinks: [link(1), link(2)],
        entryLinksTotal: 3,
        entryLinksPageSize: 2,
        showAsRecorded: false,
        roleLabel: (r: string) => r,
        placeRoleLabel: (r: string) => r,
        fieldRows: [],
        nameVariantRows: [],
        initialName: "Ana Ruiz",
        nameLabel: "Name",
        recordUpdatedAt: 1,
        conflictModifiedAt: null,
        t,
      });
    const Stub = createRoutesStub([
      {
        path: "/admin/entities/:id/split",
        Component: Page,
        loader: ({ request }) => {
          loads.push(request.url);
          return new URL(request.url).searchParams.has("entryLinksOffset")
            ? { entryLinks: { links: [link(3), { id: "ee-4", role: null, entryTitle: null, volumeCode: null, hidden: true }] } }
            : null;
        },
      },
    ]);
    const page = await mount(React.createElement(Stub, { initialEntries: ["/admin/entities/e-1/split?task=t-1&tab=entries"] }));
    await settle(10);
    loads.length = 0;
    const more = Array.from(page.container.querySelectorAll("button")).find((b) => b.textContent === "splitEntriesMore")!;
    expect(more).toBeTruthy();
    await act(async () => more.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    await settle(20);
    const asked = loads.map((u) => new URL(u)).find((u) => u.searchParams.has("entryLinksOffset"))!;
    expect(asked.pathname).toBe("/admin/entities/e-1/split");
    expect(Object.fromEntries(asked.searchParams)).toEqual({ task: "t-1", tab: "entries", entryLinksOffset: "2" });
    expect(page.container.textContent).toContain("Carta 3");
    // A link on an entry the person may not open is listed unnamed, with no code or role, on the later page too.
    const rows = Array.from(page.container.querySelectorAll("li"));
    const hidden = rows.find((r) => r.textContent?.includes("splitEntryHidden"))!;
    expect(hidden).toBeTruthy();
    expect(hidden.textContent).not.toContain("v-1");
    expect(hidden.textContent).not.toContain("creator");
    page.unmount();
  });
});

/* @version v0.12.0 */
