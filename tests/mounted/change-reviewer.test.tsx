/**
 * Tests — changing who reviews a task, mounted
 *
 * This suite mounts the "Change reviewer" control (`ChangeReviewer`) and
 * pins that it says when the person named can no longer review the task,
 * that its window lists the people the server offers and "Anyone who
 * can review it", that the choice is sent with the write id the page
 * showed and closes the window, that a refusal is said in the window,
 * and that nothing is drawn for a person who may not change it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, expect, it } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import type { ReviewerChange } from "../../app/lib/tasks/cards";
import { mount, mountDom, settle } from "./dom";

let ChangeReviewer: any;
let i18n: any;
let sent: Array<Record<string, FormDataEntryValue>>;
let answer: { ok: boolean; reason?: string };

beforeAll(async () => {
  mountDom("http://localhost/");
  ({ ChangeReviewer } = await import("../../app/components/work/change-reviewer"));
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources: (await import("../../app/locales")).default, interpolation: { escapeValue: false } });
});
beforeEach(() => {
  sent = [];
  answer = { ok: true };
});

const person = (id: string) => ({ id, name: id, email: `${id}@example.test`, pronouns: null, standing: "reviewer", lead: false });
const change = (over: Partial<ReviewerChange> = {}): ReviewerChange => ({ taskId: "t1", kind: "cataloguing.segmentation", writeId: "w1", name: "Ana", cannot: true, ...over });

async function show(given: ReviewerChange | null, reviewerId = "ana") {
  const Stub = createRoutesStub([
    { path: "/", Component: () => <ChangeReviewer change={given} showReviewer /> },
    {
      path: "/api/tasks/:taskId/reviewer",
      loader: () => ({ ok: true, people: [person("Eva"), person("Luz")], reviewerId }),
      action: async ({ request }) => {
        sent.push(Object.fromEntries(await request.formData()));
        return answer;
      },
    },
  ]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={["/"]} /></I18nextProvider>);
  await settle(5);
  const all = (selector: string) => Array.from(view.container.querySelectorAll(selector)) as any[];
  const press = async (el: any) => {
    await act(async () => void el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    await settle(10);
  };
  const button = (label: string) => all("button").find((b) => b.textContent === label);
  return { view, all, press, button };
}

it("says the person named can no longer review it, and names someone else", async () => {
  const { view, all, press, button } = await show(change());
  expect(view.container.textContent).toContain("Ana can no longer review this task. Choose someone else.");
  await press(button("Change reviewer"));
  expect(all('input[name="reviewerId"]').map((i) => i.getAttribute("value"))).toEqual([null, "Eva", "Luz"]);
  expect(view.container.textContent).toContain("Anyone who can review it");
  // The person named is not in the list: leaving it to anyone is a change that can be saved.
  expect(button("Save").disabled).toBe(false);
  await press(all('input[value="Luz"]')[0]);
  await press(button("Save"));
  expect(sent).toEqual([{ reviewerId: "Luz", writeId: "w1" }]);
  expect(all('[role="dialog"]')).toHaveLength(0);
  await view.unmount();
});

it("says who is named while they can review it, and why a change was refused", async () => {
  answer = { ok: false, reason: "changed" };
  const { view, all, press, button } = await show(change({ name: "Eva", cannot: false }), "Eva");
  expect(view.container.textContent).toContain("Review: Eva");
  await press(button("Change reviewer"));
  expect(button("Save").disabled).toBe(true);
  await press(all('input[name="reviewerId"]')[0]);
  await press(button("Save"));
  expect(sent).toEqual([{ reviewerId: "", writeId: "w1" }]);
  expect(all('[role="alert"]')[0].textContent).toBe("Someone else changed this task. Reload the page.");
  await view.unmount();
});

it("says of the person chosen, not of the one who asks, that they can no longer review it", async () => {
  answer = { ok: false, reason: "cannot" };
  const { view, all, press, button } = await show(change({ name: "Eva", cannot: false }), "Eva");
  await press(button("Change reviewer"));
  await press(all('input[value="Luz"]')[0]);
  await press(button("Save"));
  expect(all('[role="alert"]')[0].textContent).toBe("Luz can no longer review this task. Choose someone else.");
  // Another choice has not been refused.
  await press(all('input[value="Eva"]')[0]);
  expect(all('[role="alert"]')).toHaveLength(0);
  await view.unmount();
});

it("draws nothing for a person who may not change it", async () => {
  const { view, all } = await show(null);
  expect(all("button")).toHaveLength(0);
  await view.unmount();
});

// @version v0.12.0
