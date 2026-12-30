/**
 * Tests — a save refused for a cited entry, from the endpoint to the banner
 *
 * The segmentation viewer saves its outline through `useAutosave`
 * (`app/lib/use-autosave.ts`), which posts to the save endpoint
 * (`app/routes/api.entries.save.tsx`). A save that would delete an entry
 * an open record proposal cites is refused (409, `entry_cited`). This suite mounts a page that runs the hook and the
 * viewer's banner (`EntryCitedBanner`) in a LinkeDOM document, with the
 * hook's requests answered by the endpoint's own action. The action's
 * reads are stubbed; the save itself (`saveEntries`) throws the
 * `EntryCitedError`.
 * It pins that:
 *
 *   - the refusal is not retried: the endpoint is asked once;
 *   - the banner on the page names the proposals.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import React, { act, useReducer } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { mount, mountDom, settle } from "./dom";

let calls = 0;
const answers: unknown[] = [];

vi.mock("../../app/lib/entries.server", async () => {
  const { EntryCitedError } = await import("../../app/lib/entry-citations.server");
  return {
    PAGES_CHANGED: "pages_changed",
    PagesChangedError: class extends Error {},
    composePagesUnchangedGuard: () => ({}),
    saveEntries: async () => {
      throw new EntryCitedError(["José María Botero"]);
    },
  };
});
vi.mock("drizzle-orm/d1", () => ({
  drizzle: () => ({ select: () => ({ from: () => ({ where: () => ({ get: async () => ({ status: "in_progress" }) }) }) }) }),
}));
vi.mock("../../app/lib/permissions.server", () => ({ loadSubjectAccess: async () => ({ accessLevel: "edit", actor: null, task: null }) }));
vi.mock("../../app/lib/project-volumes.server", () => ({ requireVolumeRole: async () => ({ projectId: "pr-1", memberships: [{ role: "lead" }] }) }));
vi.mock("../../app/lib/volunteer.server", () => ({ requireVolunteerTaskAccess: async () => undefined }));
vi.mock("../../app/lib/workflow.server", () => ({ logActivity: async () => undefined }));
vi.mock("../../app/lib/tasks/kinds/segmentation.server", () => ({ SEGMENTATION_KIND: "cataloguing.segmentation" }));
vi.mock("../../app/lib/tasks/envelope.server", () => ({ startTask: async () => ({ ok: true }) }));

beforeAll(async () => {
  mountDom("http://localhost/viewer/pr-1/v-1");
  const { action } = await import("../../app/routes/api.entries.save");
  const { tenantContext, userContext } = await import("../../app/context");
  const { RouterContextProvider } = await import("react-router");
  const g = globalThis as any;
  g.fetch = async (url: string, init: { method: string; body: FormData }) => {
    calls += 1;
    const ctx = new RouterContextProvider();
    ctx.set(userContext, { id: "u-1", isAdmin: false } as any);
    ctx.set(tenantContext, { id: "t-1", crowdsourcingEnabled: true, workSystemEnabled: true } as any);
    (ctx as any).cloudflare = { env: { DB: {} } };
    const res = (await action({ request: new Request(`http://localhost${url}`, { method: init.method, body: init.body }), context: ctx, params: {} } as any)) as Response;
    answers.push(await res.clone().json());
    return res;
  };
});

describe("a save refused for a cited entry", () => {
  it("is not retried, and the page's banner names the proposals", async () => {
    const { boundaryReducer, createInitialState } = await import("../../app/lib/boundary-reducer");
    const { useAutosave } = await import("../../app/lib/use-autosave");
    const { EntryCitedBanner } = await import("../../app/components/viewer/entry-cited-banner");
    const resources = (await import("../../app/locales")).default;
    const inst = i18next.createInstance();
    await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", resources, interpolation: { escapeValue: false } });

    let flush: () => Promise<unknown> = async () => undefined;
    function Page() {
      const [state, dispatch] = useReducer(boundaryReducer, createInitialState([]));
      const auto = useAutosave(state, dispatch, "v-1", 0);
      flush = auto.flush;
      return React.createElement(EntryCitedBanner, { saveStatus: auto.saveStatus, lastError: state.lastError });
    }
    const page = await mount(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Page)));
    await act(async () => {
      await flush();
    });
    await settle(10);
    expect(calls).toBe(1);
    expect(answers).toEqual([{ error: "entry_cited", names: ["José María Botero"] }]);
    const alert = page.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(resources.en.viewer.save_status.entry_cited.replace("{{names}}", "José María Botero"));
    await page.unmount();
  });
});

// @version v0.12.0
