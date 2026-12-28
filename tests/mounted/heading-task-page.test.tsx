/**
 * Tests — answering a heading on its page
 *
 * This suite mounts the page of a heading in a LinkeDOM document and
 * pins that each of the four answers shows its own fields, started from
 * what the index suggests; that the form names the task's version it was
 * opened on; that a name that exists gives the choice to confirm a new
 * record; that the comment box is shown only while the task is open; that
 * whoever may change the reviewer is offered it; that an answer opened
 * to be changed keeps the citation submitted, and what is typed in it,
 * from one answer to another; that a manuscript that no longer exists is
 * said to be missing, and sent until it is changed or removed; that one
 * whose code is left as it was is sent by its id; that required fields
 * are marked; that the
 * reviewer cannot be changed while the answer is edited; and that what the person
 * cannot open is named without a link.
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
import { mount, mountDom, settle, submit } from "./dom";

let View: any;
let i18n: any;

beforeAll(async () => {
  mountDom("http://localhost/");
  ({ HeadingTaskPageView: View } = await import("../../app/components/work/heading-task-page"));
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources: (await import("../../app/locales")).default, interpolation: { escapeValue: false } });
});

const data = (over: Record<string, unknown> = {}) => ({
  page: "heading",
  task: { id: "t-1", kind: "authorities.heading", state: "assigned", writeId: "w-1" },
  heading: { heading: "Test, Ana", proposedType: "person", proposedName: "Test, Ana", sortName: null, proposedRole: "mentioned", citedRef: "TEST 1", uncertain: true, candidates: [{ scheme: "lcsh", id: "sh-1", label: "Outside", href: "https://example.test/sh-1" }] },
  cited: { id: "d-1", referenceCode: "TEST 1", title: "A letter", dateExpression: null, scopeContent: null },
  citedFixed: true,
  opens: { records: true, authorities: true },
  similar: [{ type: "entity", id: "e-1", code: "ne-a00001", name: "Ana Test" }],
  mentions: { phrase: [], related: [], count: 0 },
  quotations: [],
  comments: { list: [], refIds: {}, open: true, viewer: { userId: "u", isAdmin: false } },
  answer: null,
  record: null,
  project: "Headings",
  filer: "Test index",
  assignee: "Doer",
  reviewer: null,
  reviewerChange: null,
  reviewedByStewards: false,
  roles: { entityGroups: [{ group: null, label: null, options: [{ value: "mentioned", label: "Mentioned" }] }], placeOptions: [{ value: "mentioned", label: "Mentioned" }], labels: { entity: {}, place: {}, relation: {} } },
  maptilerKey: null,
  notes: [],
  shares: false,
  waived: { create: true, other: true },
  may: { take: false, answer: true, review: false, approve: false, release: false, withdraw: false },
  ...over,
});

async function open(over: Record<string, unknown> = {}, reply: unknown = { ok: true }) {
  const sent: Record<string, string>[] = [];
  const Stub = createRoutesStub([{ path: "/", Component: () => <View data={data(over)} />, action: async ({ request }) => { sent.push(Object.fromEntries(await request.formData()) as Record<string, string>); return reply; } }]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={["/"]} /></I18nextProvider>);
  await settle(5);
  const find = (selector: string) => view.container.querySelector(selector) as any;
  const choose = async (value: string) => {
    const radio = find(`input[name="answer"][value="${value}"]`);
    await act(async () => void radio.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    await settle(5);
  };
  return { sent, view, find, choose };
}

it("shows the fields of the answer chosen, started from the index's suggestion", async () => {
  const { view, find, choose } = await open();
  expect(view.container.textContent).toContain("The suggestion is uncertain");
  expect(find('[name="surname"]')).toBeNull();
  await choose("create");
  expect([find('[name="surname"]').getAttribute("value"), find('[name="givenName"]').getAttribute("value")]).toEqual(["Test", "Ana"]);
  expect(find('[name="external"]').getAttribute("value")).toBe("lcsh:sh-1");
  await choose("link");
  expect([find('[name="surname"]'), find('[name="recordId"]').value]).toEqual([null, ""]);
  await choose("topic");
  expect(find('[name="topicName"]').getAttribute("value")).toBe("Test, Ana");
  await choose("not_needed");
  expect(find('textarea[name="reason"]')).not.toBeNull();
  await view.unmount();
});

it("sends the version opened, and offers to confirm a new record when the name exists", async () => {
  const { sent, view, find, choose } = await open({}, { ok: false, reason: "record_exists" });
  await choose("create");
  expect(find('[name="confirmNew"]')).toBeNull();
  await submit(find('input[name="intent"][value="submit"]').parentNode);
  await settle(10);
  expect(sent).toMatchObject([{ intent: "submit", writeId: "w-1" }]);
  expect(find('[name="confirmNew"]')).not.toBeNull();
  await view.unmount();
});

it("has a comment box only while the task is open", async () => {
  const opened = await open();
  expect(opened.find('input[name="_action"][value="addComment"]')).not.toBeNull();
  await opened.view.unmount();
  const closed = await open({ comments: { ...data().comments as object, open: false }, may: { ...data().may as object, answer: false } });
  expect(closed.find('input[name="_action"][value="addComment"]')).toBeNull();
  expect(closed.view.container.textContent).toContain("This task has no comments.");
  expect(closed.view.container.textContent).not.toContain("The task is closed.");
  await closed.view.unmount();
});

it("offers to change the reviewer, and says when the one named can no longer review it", async () => {
  const change = { taskId: "t-1", kind: "authorities.heading", writeId: "w-1", name: "Someone", cannot: true };
  const shown = async (reviewerChange: unknown) => {
    const { view } = await open({ reviewerChange, reviewer: "Someone" });
    const text = view.container.textContent!;
    await view.unmount();
    return [text.includes("Change reviewer"), text.includes("Someone can no longer review this task.")];
  };
  expect(await shown(change)).toEqual([true, true]);
  expect(await shown({ ...change, cannot: false })).toEqual([true, false]);
  expect(await shown(null)).toEqual([false, false]);
});

const CITED = { descriptionId: "d-2", role: "mentioned", nameAsWritten: "As written", referenceCode: "TEST 2", title: "Another letter" };
const HELD = { answer: "link", record: null, external: [], confirmNew: false, recordType: "entity", recordId: "e-1", cited: CITED, link: null, name: null, reason: null };

it("keeps the citation submitted when a reviewer changes the answer", async () => {
  const { view, find } = await open({
    cited: null, citedFixed: false, answer: HELD, record: { type: "entity", id: "e-1", code: "ne-a00001", name: "Ana Test" },
    may: { ...data().may as object, answer: false, review: true, approve: true },
  });
  expect(view.container.textContent).toContain("TEST 2");
  const edit = (Array.from(view.container.querySelectorAll("button")) as any[]).find((b) => b.textContent === "Edit first" || /^Edit/.test(b.textContent));
  await act(async () => void edit.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
  await settle(5);
  expect([find('[name="citedReference"]').getAttribute("value"), find('[name="citedNameAsWritten"]').getAttribute("value")]).toEqual(["TEST 2", "As written"]);
  await view.unmount();
});

const REVIEW = { answer: false, review: true, approve: true };
const RECORD = { type: "entity", id: "e-1", code: "ne-a00001", name: "Ana Test" };
const press = async (view: any, label: string) => {
  const button = (Array.from(view.container.querySelectorAll("button")) as any[]).find((b) => b.textContent === label);
  await act(async () => void button.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
  await settle(5);
};
/** Types into a field of the form, as a person does. */
const type = async (field: any, value: string) => {
  await act(async () => {
    field.value = value;
    for (const name of ["input", "change"]) field.dispatchEvent(new (globalThis as any).window.Event(name, { bubbles: true }));
  });
  await settle(5);
};
const citation = (find: (s: string) => any) => ["citedReference", "citedNameAsWritten"].map((n) => find(`[name="${n}"]`).value || find(`[name="${n}"]`).getAttribute("value"));

it("keeps the citation, with what was typed in it, from one answer to another", async () => {
  const made = { ...HELD, answer: "create", record: { type: "person", name: "Ana Test" }, recordType: null, recordId: null };
  const { view, find, choose } = await open({ citedFixed: false, answer: made, may: { ...data().may as object, ...REVIEW } });
  await press(view, "Edit before approving");
  expect(citation(find)).toEqual(["TEST 2", "As written"]);
  await choose("link");
  expect(citation(find)).toEqual(["TEST 2", "As written"]);
  await type(find('[name="citedReference"]'), "TEST 3");
  await type(find('[name="citedNameAsWritten"]'), "As typed");
  await choose("topic");
  await choose("create");
  expect(citation(find)).toEqual(["TEST 3", "As typed"]);
  expect(find('[name="citedRole"] option[selected], [name="citedRole"]').getAttribute("value") ?? find('[name="citedRole"]').value).toBe("mentioned");
  await view.unmount();
});

it("sends the id of the manuscript submitted while its code is as it was", async () => {
  const { view, find } = await open({ citedFixed: false, answer: HELD, record: RECORD, may: { ...data().may as object, ...REVIEW } });
  await press(view, "Edit before approving");
  const id = () => find('[name="citedDescriptionId"]')?.getAttribute("value") ?? null;
  expect(id()).toBe("d-2");
  await type(find('[name="citedReference"]'), "TEST 3");
  expect(id()).toBeNull();
  await type(find('[name="citedReference"]'), "TEST 2");
  expect(id()).toBe("d-2");
  await view.unmount();
});

it("sends the id of the manuscript shown when its code changes while the form is open", async () => {
  const at = (code: string) => data({ citedFixed: false, answer: { ...HELD, cited: { ...CITED, referenceCode: code } }, record: RECORD, may: { ...data().may as object, ...REVIEW } });
  let reread: (d: unknown) => void = () => {};
  const Stub = createRoutesStub([{ path: "/", Component: () => { const [d, set] = React.useState<unknown>(at("TEST 2")); reread = set; return <View data={d} />; } }]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={["/"]} /></I18nextProvider>);
  await settle(5);
  await press(view, "Edit before approving");
  await act(async () => reread(at("TEST 9")));
  expect((view.container.querySelector('[name="citedDescriptionId"]') as any)?.getAttribute("value")).toBe("d-2");
  await view.unmount();
});

it("marks the form of a topic's name and the reason as required", async () => {
  const { view, find, choose } = await open();
  for (const [answer, name] of [["topic", "topicName"], ["not_needed", "reason"]]) {
    await choose(answer);
    const field = find(`[name="${name}"]`);
    expect(field.hasAttribute("aria-required")).toBe(true);
    expect(find(`label[for="${field.getAttribute("id")}"]`).textContent).toMatch(/\*$/);
  }
  await view.unmount();
});

it("says that the manuscript submitted no longer exists, and sends it until it is changed or removed", async () => {
  const gone = { ...HELD, cited: { ...CITED, referenceCode: null, title: null, missing: true } };
  const { view, find, choose } = await open({ citedFixed: false, answer: gone, record: RECORD, may: { ...data().may as object, ...REVIEW } });
  const says = "The description of the manuscript cited in this answer no longer exists.";
  expect(view.container.textContent).toContain(says);
  await press(view, "Edit before approving");
  const sends = () => [find('[name="citedDescriptionId"]')?.getAttribute("value") ?? null, find('[name="citedReference"]').value ?? ""];
  expect(sends()).toEqual(["d-2", ""]);
  expect(view.container.textContent).toContain("or remove the manuscript");
  await type(find('[name="citedReference"]'), "TEST 3");
  expect(sends()).toEqual([null, "TEST 3"]);
  await type(find('[name="citedReference"]'), "");
  expect(sends()[0]).toBe("d-2");
  await choose("create");
  expect(sends()[0]).toBe("d-2");
  await choose("link");
  await press(view, "Remove the manuscript");
  expect(sends()).toEqual([null, ""]);
  expect(view.container.textContent).not.toContain("or remove the manuscript");
  await view.unmount();
});

it("does not let the reviewer be changed while the answer is edited", async () => {
  const change = { taskId: "t-1", kind: "authorities.heading", writeId: "w-1", name: "Someone", cannot: false };
  const { view } = await open({ answer: HELD, record: RECORD, reviewerChange: change, may: { ...data().may as object, ...REVIEW } });
  const off = () => (Array.from(view.container.querySelectorAll("button")) as any[]).find((b) => b.textContent === "Change reviewer").hasAttribute("disabled");
  const says = "To change the reviewer, cancel your edits to the answer first.";
  expect([off(), view.container.textContent!.includes(says)]).toEqual([false, false]);
  await press(view, "Edit before approving");
  expect([off(), view.container.textContent!.includes(says)]).toEqual([true, true]);
  await press(view, "Cancel");
  expect(off()).toBe(false);
  await view.unmount();
});

it("starts from the manuscript found for the index's code, which can be changed", async () => {
  const { view, find, choose } = await open({ citedFixed: false });
  await choose("link");
  expect(find('[name="citedReference"]').getAttribute("value")).toBe("TEST 1");
  await view.unmount();
});

it("names without a link what the person cannot open", async () => {
  const links = async (opens: object) => {
    const { view } = await open({ opens });
    const hrefs = (Array.from(view.container.querySelectorAll("a")) as any[]).map((a) => a.getAttribute("href")).filter((h) => h?.startsWith("/admin/"));
    expect(view.container.textContent).toContain("A letter");
    expect(view.container.textContent).toContain("Ana Test");
    await view.unmount();
    return hrefs;
  };
  expect(await links({ records: true, authorities: true })).toEqual(["/admin/descriptions/d-1", "/admin/entities/e-1"]);
  expect(await links({ records: false, authorities: false })).toEqual([]);
});

// @version v0.12.0
