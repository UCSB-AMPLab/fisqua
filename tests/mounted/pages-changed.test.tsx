/**
 * Tests — an outline drawn on pages changed since, on the page
 *
 * This suite mounts a page that runs the segmentation viewer's save hook
 * (`useAutosave`) and its notice (`PagesChangedBanner`) in a LinkeDOM
 * document. It pins that a save sends the revision of the pages the
 * outline was drawn on; that a save refused with `pages_changed` is not
 * retried; and that the page then says why, with a button to reload.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import React, { act, useReducer } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { mount, mountDom, settle } from "./dom";

const sent: Array<string | null> = [];

beforeAll(() => {
  mountDom("http://localhost/viewer/pr-1/v-1");
  (globalThis as any).fetch = async (_url: string, init: { body: FormData }) => {
    sent.push(init.body.get("pagesRevision") as string | null);
    return Response.json({ error: "pages_changed" }, { status: 409 });
  };
});

describe("a save refused because the pages were changed", () => {
  it("is not retried, and the page offers to reload", async () => {
    sent.length = 0;
    const { useAutosave } = await import("../../app/lib/use-autosave");
    const { boundaryReducer, createInitialState } = await import("../../app/lib/boundary-reducer");
    const { PagesChangedBanner } = await import("../../app/components/viewer/pages-changed-banner");
    const resources = (await import("../../app/locales")).default;
    const inst = i18next.createInstance();
    await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", resources, interpolation: { escapeValue: false } });

    let flush: () => Promise<unknown> = async () => undefined;
    function Page() {
      const [state, dispatch] = useReducer(boundaryReducer, createInitialState([]));
      flush = useAutosave(state, dispatch, "v-1", 3).flush;
      return React.createElement(PagesChangedBanner, { lastError: state.lastError });
    }
    const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Page)));
    expect(page.container.textContent).toBe("");
    await act(async () => {
      await flush();
    });
    await settle(10);
    expect(sent).toEqual(["3"]);
    expect(page.container.querySelector("[role=alert] p")!.textContent).toBe(resources.en.viewer.save_status.pages_changed);
    expect(page.container.querySelector("button")!.textContent).toBe(resources.en.viewer.save_status.pages_changed_reload);
    await page.unmount();
  });
});

// @version v0.12.0
