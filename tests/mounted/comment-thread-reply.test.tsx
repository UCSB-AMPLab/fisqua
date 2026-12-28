/**
 * Tests — replying in a comment thread on a flag or an entry
 *
 * This suite mounts the comment thread in a LinkeDOM document and pins
 * that a reply, to the first comment or to another reply, is sent as a
 * reply to the first comment, which is the only parent the server takes.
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
import { mount, mountDom, settle, typeInto } from "./dom";

let CommentThread: any;
let i18n: any;

beforeAll(async () => {
  mountDom("http://localhost/");
  ({ CommentThread } = await import("../../app/components/comments/comment-thread"));
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources: (await import("../../app/locales")).default, interpolation: { escapeValue: false } });
});

const comment = (id: string, parentId: string | null, createdAt: number) => ({
  id, parentId, createdAt, volumeId: "v1", entryId: "e1", pageId: null, qcFlagId: null, regionX: null, regionY: null, regionW: null, regionH: null,
  authorId: "u1", authorRole: null, authorName: "Person", authorEmail: "p@example.test", authorPronouns: null, text: `Text ${id}`,
});

it("sends a reply to a reply under the first comment", async () => {
  const sent: any[] = [];
  const comments = [comment("first", null, 1), comment("second", "first", 2)];
  const Stub = createRoutesStub([
    { path: "/", Component: () => <CommentThread comments={comments} target={{ kind: "entry", entryId: "e1" }} volumeId="v1" defaultOpen /> },
    { path: "/api/comments", action: async ({ request }) => { sent.push(await request.json()); return { ok: true }; } },
  ]);
  const view = await mount(<I18nextProvider i18n={i18n}><Stub initialEntries={["/"]} /></I18nextProvider>);
  await settle(5);
  const buttons = (name: string) => (Array.from(view.container.querySelectorAll("button")) as any[]).filter((b) => b.textContent === name);
  const press = async (el: any) => {
    await act(async () => void el.dispatchEvent(new (globalThis as any).window.Event("click", { bubbles: true })));
    await settle(10);
  };
  for (const at of [0, 1]) {
    await press(buttons("Reply")[at]);
    await typeInto(view.container.querySelectorAll("textarea")[0], "A reply");
    await press(buttons("Send")[0]);
  }
  expect(sent.map((s) => s.parentId)).toEqual(["first", "first"]);
  await view.unmount();
});

// @version v0.12.0
