/**
 * Tests — giving a project's backlog tasks to people, mounted
 *
 * This suite mounts the backlog page with a task on a record that not
 * everyone in the project can open, and pins that only those who can
 * are offered as its doer and reviewer, that a person chosen before
 * such a task was selected is let go, and that a task
 * whose record the reader cannot open says so in place of a name, on a
 * list and on the work board's card. It also pins that an address naming
 * a volume to create descriptions from opens the new-task dialog on it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, expect, it } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import type { TaskCardRow } from "../../app/lib/tasks/cards";
import { mount, mountDom, settle } from "./dom";

let Page: any;
let TaskCard: any;
let i18n: any;

beforeAll(async () => {
  mountDom("http://localhost/");
  Page = (await import("../../app/routes/_auth.projects.$id.pendientes")).default;
  ({ TaskCard } = await import("../../app/components/work/task-card"));
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources: (await import("../../app/locales")).default, interpolation: { escapeValue: false } });
});

const person = (id: string) => ({ id, name: id, email: `${id}@example.test`, pronouns: null, standing: "reviewer", lead: false });
const card = (id: string, kind: string, over: Partial<TaskCardRow> = {}): TaskCardRow => ({
  task: { id, tenantId: "t", projectId: "p", kind, subjectType: "description", subjectId: "d", state: "backlog", assigneeId: null, reviewerId: null, reviewerPool: null, writeId: "w", closedAt: null },
  workspace: { id: "t", slug: "t", name: "T" }, kindLabelKey: `work:kind.${kind}`, record: { label: `Record ${id}`, type: null, page: null },
  volumeCode: null, volumeName: null, volumeId: null, projectName: "P", assignee: null, reviewer: null, daysInState: 0, href: null, ...over,
});
const hidden: Partial<TaskCardRow> = { record: { label: null, type: null, page: null, hidden: true } };

async function show(element: React.ReactElement, at = "/") {
  const Stub = createRoutesStub([{ path: "/", Component: () => element, loader: () => ({ entries: [] }), HydrateFallback: () => null }]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={[at]} /></I18nextProvider>);
  await settle(5);
  return view;
}

it("offers only the people who can open the tasks selected", async () => {
  const people = [person("Opens"), person("Also opens"), person("Does not")];
  const loaderData = {
    kind: "page", mayAssign: true, project: { id: "p", name: "P" }, backlogTotal: 2, waiting: [], reviewerChanges: {}, onBoard: 0, volumes: [], assignees: people, reviewers: people,
    backlog: [card("one", "cataloguing.segmentation"), card("two", "records.follow-up", hidden)],
    openTo: { "records.follow-up": ["Opens", "Also opens"] },
    reviewersOf: { "cataloguing.segmentation": ["Opens", "Also opens", "Does not"], "records.follow-up": ["Opens"] },
  };
  const view = await show(<Page loaderData={loaderData} />);
  const all = (selector: string) => Array.from(view.container.querySelectorAll(selector)) as any[];
  const press = async (el: any) => {
    await act(async () => void el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    await settle(5);
  };
  const offered = (name: string) => all(`input[name="${name}"]`).map((i) => i.getAttribute("value")).filter(Boolean);
  const giveDisabled = () => all('input[name="bulk-assignee"]')[0].closest("fieldset").parentNode.querySelectorAll("button")[1].disabled;

  expect(view.container.textContent).toContain("A record you can't open");
  await press(all("li button")[0]);
  expect(offered("bulk-assignee")).toEqual(["Opens", "Also opens", "Does not"]);
  await press(all('input[name="bulk-assignee"][value="Does not"]')[0]);
  expect(giveDisabled()).toBe(false);
  await press(all("li button")[1]);
  expect(offered("bulk-assignee")).toEqual(["Opens", "Also opens"]);
  expect(offered("bulk-reviewer")).toEqual(["Opens"]);
  expect(giveDisabled()).toBe(true);
  await view.unmount();
});

it("offers no reviewer for work on shared records, which goes to the stewards", async () => {
  const people = [person("One"), person("Two")];
  const loaderData = {
    kind: "page", mayAssign: true, project: { id: "p", name: "P" }, backlogTotal: 2, waiting: [], reviewerChanges: {}, onBoard: 0, volumes: [], assignees: people, reviewers: people, openTo: {}, reviewersOf: {},
    backlog: [card("shared", "authorities.follow-up", { reviewer: "pool" }), card("own", "authorities.follow-up")],
  };
  const view = await show(<Page loaderData={loaderData} />);
  const all = (selector: string) => Array.from(view.container.querySelectorAll(selector)) as any[];
  const press = async (el: any) => {
    await act(async () => void el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    await settle(5);
  };
  await press(all("li button")[1]);
  expect(all('input[name="bulk-reviewer"]')).toHaveLength(3);
  await press(all("li button")[0]);
  expect(all('input[name="bulk-assignee"]')).toHaveLength(3);
  expect(all('input[name="bulk-reviewer"]')).toHaveLength(0);
  const form = all('input[name="bulk-assignee"]')[0].closest("fieldset").parentNode;
  expect(form.textContent).toContain("Review: the federation's stewards");
  await view.unmount();
});

it("says on the work board's card that the record cannot be opened", async () => {
  const view = await show(<ul><TaskCard card={card("two", "records.follow-up", hidden)} /></ul>);
  expect(view.container.textContent).toContain("A record you can't open");
  await view.unmount();
});

it("opens the new-task dialog on description creation, with the volume the address names", async () => {
  const volume = (id: string, approvedEntries: number) => ({ id, name: id, referenceCode: id, status: "x", openSegmentation: false, approvedEntries });
  const loaderData = {
    kind: "page", mayAssign: true, project: { id: "p", name: "P" }, backlogTotal: 0, waiting: [], reviewerChanges: {}, onBoard: 0, assignees: [], reviewers: [], openTo: {}, reviewersOf: {}, backlog: [],
    volumes: [volume("v-1", 1), volume("v-2", 3)],
  };
  const pressed = (view: any) => view.container.querySelector('[role="dialog"] button[aria-pressed="true"]')?.textContent;
  const named = await show(<Page loaderData={loaderData} />, "/?promote=v-2");
  expect(pressed(named)).toBe("Description creation");
  expect(Array.from(named.container.querySelectorAll("select option")).find((o: any) => o.selected)?.getAttribute("value")).toBe("v-2");
  await named.unmount();
  const plain = await show(<Page loaderData={loaderData} />);
  expect(pressed(plain)).toBeUndefined();
  await plain.unmount();
});

// @version v0.12.0
