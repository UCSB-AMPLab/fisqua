/**
 * Tests — when a form was opened, on its drafts and on its save
 *
 * This suite mounts a form with `useAutosaveDraft` in a LinkeDOM
 * document and pins that every draft carries when the form was opened
 * for editing (`_openedAt`), that the form's own submission carries the
 * same moment, that a form opened again carries a later one, and that
 * the moment is left out of the draft's fields.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, expect, it } from "vitest";
import React, { act } from "react";
import { createRoutesStub, Form } from "react-router";
import { mount, mountDom, settle } from "./dom";

let useAutosaveDraft: any;

beforeAll(async () => {
  mountDom("http://localhost/");
  ({ useAutosaveDraft } = await import("../../app/components/admin/use-autosave-draft"));
});

it("sends when the form was opened with each draft and with its save", async () => {
  const sent: Array<Record<string, string>> = [];
  let change: () => void = () => {};
  let edit: (on: boolean) => void = () => {};
  function Page() {
    const [editing, setEditing] = React.useState(true);
    const { formRef, handleFormChange } = useAutosaveDraft(editing);
    change = handleFormChange;
    edit = setEditing;
    return editing ? <Form method="post" ref={formRef}><input name="title" defaultValue="Carta" /></Form> : null;
  }
  const action = async ({ request }: any) => {
    sent.push(Object.fromEntries((await request.formData()).entries()));
    return { ok: true, autosaved: true };
  };
  const Stub = createRoutesStub([{ path: "/", Component: Page, action }]);
  const before = Date.now();
  const view = await mount(<Stub initialEntries={["/"]} />);
  await settle(5);
  const draft = async () => {
    await act(async () => change());
    await settle(2_100);
    return Number(sent[sent.length - 1]._openedAt);
  };
  /** The moment the form's submission carries: the browser fires `formdata` as it reads the form. */
  const saved = () => {
    const formData = new FormData();
    view.container.querySelector("form")!.dispatchEvent(Object.assign(new (globalThis as any).window.Event("formdata"), { formData }));
    return Number(formData.get("_openedAt"));
  };
  const first = await draft();
  expect(first).toBeGreaterThanOrEqual(before);
  expect(await draft()).toBe(first);
  expect(saved()).toBe(first);
  expect(JSON.parse(sent[0].snapshot)).toEqual({ title: "Carta" });

  await act(async () => edit(false));
  await act(async () => edit(true));
  const second = await draft();
  expect(second).toBeGreaterThan(first);
  expect(saved()).toBe(second);
  await view.unmount();
});

// @version v0.12.0
