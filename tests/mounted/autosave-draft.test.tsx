/**
 * Tests — the autosaved draft while a form is saved
 *
 * This suite mounts a form with `useAutosaveDraft` in a LinkeDOM
 * document and pins that a change is sent as a draft after two seconds;
 * that none is sent while the page submits the form, since a draft
 * written behind a save would outlive it; and that once the submission
 * settles, what was typed is sent unless the save wrote it: everything
 * after a refused save, and only what was typed meanwhile after a
 * successful one, even though the page has closed the form by then. It
 * also pins that the repository page autosaves through the same hook.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, expect, it } from "vitest";
import React, { act, useEffect, useState } from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub, Form, useActionData, useSubmit } from "react-router";
import { mount, mountDom, settle, typeInto } from "./dom";

let useAutosaveDraft: any;
let Repository: any;
let resources: any;

beforeAll(async () => {
  mountDom("http://localhost/");
  ({ useAutosaveDraft } = await import("../../app/components/admin/use-autosave-draft"));
  Repository = (await import("../../app/routes/_auth.admin.repositories.$id")).default;
  resources = (await import("../../app/locales")).default;
});

let submit: (fields: Record<string, string>) => void = () => {};

let staysOpen = false;

function Page() {
  const [editing, setEditing] = useState(true);
  const saved = useActionData() as { ok: boolean; message?: string } | undefined;
  useEffect(() => {
    if (saved?.message === "updated" && !staysOpen) setEditing(false);
  }, [saved]);
  const { formRef, handleFormChange } = useAutosaveDraft(editing);
  const send = useSubmit();
  submit = (fields) => void send(fields, { method: "post" });
  return editing ? <Form method="post" ref={formRef} onChange={handleFormChange}><input type="text" name="title" defaultValue="Carta" /></Form> : null;
}

/** The titles sent as drafts, and those sent by the time the submission was answered. */
async function drafts(p: { before?: string; action?: string; during?: string; ok?: boolean; wait?: number; after?: number }): Promise<{ during: string[]; all: string[] }> {
  const sent: string[] = [];
  let finish: () => void = () => {};
  const action = async ({ request }: any) => {
    const form = await request.formData();
    if (form.get("_action") === "autosave") {
      sent.push(JSON.parse(form.get("snapshot")).title);
      return { ok: true, autosaved: true };
    }
    await new Promise<void>((resolve) => (finish = resolve));
    return p.ok ? { ok: true, message: p.action === "update" ? "updated" : "linked" } : { ok: false, error: "conflict" };
  };
  const Stub = createRoutesStub([{ path: "/", Component: Page, action }]);
  const view = await mount(<Stub initialEntries={["/"]} />);
  await settle(5);
  const title = () => view.container.querySelector("input")!;
  if (p.before) await typeInto(title(), p.before);
  if (p.action) await act(async () => submit({ _action: p.action! }));
  if (p.during) await typeInto(title(), p.during);
  await settle(p.wait ?? 2_100);
  const during = [...sent];
  await act(async () => finish());
  await settle(p.after ?? 20);
  await view.unmount();
  return { during, all: sent };
}

it("sends a change as a draft, and none while the form is being saved", async () => {
  expect(await drafts({ before: "Venta" })).toEqual({ during: ["Venta"], all: ["Venta"] });
  expect(await drafts({ before: "Venta", action: "update", ok: true })).toEqual({ during: [], all: [] });
});

it("sends what was typed once a refused save settles", async () => {
  expect(await drafts({ before: "Venta", action: "update" })).toEqual({ during: [], all: ["Venta"] });
  expect(await drafts({ before: "Venta", action: "update", during: "Venta de casa", wait: 50 })).toEqual({ during: [], all: ["Venta de casa"] });
});

it("sends only what was typed during a save that succeeds, or before another submission", async () => {
  expect(await drafts({ before: "Venta", action: "update", during: "Venta de casa", ok: true })).toEqual({ during: [], all: ["Venta de casa"] });
  expect(await drafts({ before: "Venta", action: "link", ok: true })).toEqual({ during: [], all: ["Venta"] });
});

it("sends nothing after a save when the form stays open", async () => {
  staysOpen = true;
  try {
    expect(await drafts({ before: "Venta", action: "update", ok: true, wait: 50, after: 2_100 })).toEqual({ during: [], all: [] });
  } finally {
    staysOpen = false;
  }
});

it("sends no draft of a repository while it is being saved", async () => {
  const sent: string[] = [];
  let finish: () => void = () => {};
  const repository = { id: "r-1", code: "AHT", name: "Archivo", country: "Colombia", countryCode: "CO", enabled: true, updatedAt: 1 };
  const action = async ({ request }: any) => {
    const form = await request.formData();
    sent.push(form.get("_action"));
    if (form.get("_action") === "update") await new Promise<void>((resolve) => (finish = resolve));
    return { ok: true, message: "updated", updatedAt: 2 };
  };
  const loaderData = { repository, descriptionCount: 0, topLevelDescriptions: [], conflictDraft: null, repositoryCount: 2, openThreads: 0 };
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([{ path: "/", Component: () => <Repository loaderData={loaderData} params={{ id: "r-1" }} matches={[]} />, action }]);
  const view = await mount(<I18nextProvider i18n={inst}><Stub initialEntries={["/"]} /></I18nextProvider>);
  await settle(5);
  const edit = Array.from(view.container.querySelectorAll("button") as any).find((b: any) => b.textContent.trim() === resources.en.repositories.edit) as any;
  await act(async () => void edit.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
  const notes = view.container.querySelector('form [name="name"]') as any;
  await typeInto(notes, "Archivo Histórico");
  const form = notes.closest("form");
  await act(async () => void form.dispatchEvent(new (globalThis as any).window.Event("submit", { bubbles: true, cancelable: true })));
  await settle(2_100);
  expect(sent).toEqual(["update"]);
  await act(async () => finish());
  await settle(20);
  expect(sent).toEqual(["update"]);
  await view.unmount();
});

// @version v0.12.0
