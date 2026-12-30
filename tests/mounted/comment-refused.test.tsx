/**
 * Tests — a change to a comment that was not saved, in the viewer
 *
 * This suite mounts a page that runs the segmentation viewer's changes to
 * comments (`useCommentWrites`) and their notice (`CommentRefusedBanner`)
 * in a LinkeDOM document. It pins that a change that fails is said, in
 * the words of its cause, whatever the change; that the comments are read
 * again either way; and that the next change clears the notice. It also
 * pins that the viewer makes its four changes through that hook and shows
 * the notice.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { mount, mountDom } from "./dom";

let answer: () => Promise<Response>;

beforeAll(() => {
  mountDom("http://localhost/viewer/pr-1/v-1");
  (globalThis as any).fetch = () => answer();
});

it("says why the last change was not saved, until the next one", async () => {
  const { useCommentWrites } = await import("../../app/lib/use-comment-writes");
  const { CommentRefusedBanner } = await import("../../app/components/viewer/comment-refused-banner");
  const resources = (await import("../../app/locales")).default;
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", resources, interpolation: { escapeValue: false } });

  let reloads = 0;
  const reload = () => void (reloads += 1);
  let send!: ReturnType<typeof useCommentWrites>["send"];
  function Page() {
    const writes = useCommentWrites(reload);
    send = writes.send;
    return React.createElement(CommentRefusedBanner, { refused: writes.refused });
  }
  const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Page)));
  const said = () => page.container.querySelector("[role=alert]")?.textContent ?? null;
  const en = resources.en;
  const refuse = (status: number, error: string) => async () => Response.json({ error }, { status });
  const cases = [
    [refuse(403, "access_changed"), "comments:comments.error.edit_failed", en.common.access_changed],
    [refuse(403, "forbidden"), "comments:comments.error.delete_failed", en.comments.comments.error.forbidden],
    [refuse(500, "generic"), "comments:comments.error.resolve_failed", en.comments.comments.error.resolve_failed],
    [async () => Promise.reject(new Error("offline")), "viewer:move_tool.error_server", en.viewer.move_tool.error_server],
    [async () => Response.json({ ok: true }), "comments:comments.error.edit_failed", null],
  ] as const;
  for (const [given, failed, words] of cases) {
    answer = given;
    await act(async () => void (await send("c-1", "PATCH", { body: "Other words" }, failed)));
    expect(said()).toBe(words);
  }
  expect(reloads).toBe(cases.length);
  await page.unmount();
});

it("is how the viewer changes a comment", () => {
  const route = readFileSync("app/routes/_auth.viewer.$projectId.$volumeId.tsx", "utf8");
  expect(route.match(/changeComment\(/g)).toHaveLength(4);
  expect(route).toContain("<CommentRefusedBanner refused={commentRefused} />");
  expect(route).not.toMatch(/fetch\(`\/api\/comments/);
});

// @version v0.12.0
