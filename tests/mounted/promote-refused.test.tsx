/**
 * Tests — the description creation's refusal of entries
 *
 * When an approval of a description creation is refused for entries
 * that cannot be carried over, the server names each entry in the
 * refusal's detail (`<problem>:<entryId>[:<roles>]`, one part per entry
 * joined by `|`). This suite mounts `PromoteRefused` in a LinkeDOM
 * document and pins that each entry is named with its own roles, and
 * that an entry linking a record the workspace cannot see is named.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import React from "react";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { mount, mountDom } from "./dom";

let PromoteRefused: React.ComponentType<any>;
let resources: any;

beforeAll(async () => {
  mountDom("http://localhost/admin/cataloguing/promote");
  PromoteRefused = (await import("../../app/components/promote/promotion-task")).PromoteRefused as React.ComponentType<any>;
  resources = (await import("../../app/locales")).default;
});

async function render(detail: string) {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const titles: Record<string, string> = { "en-1": "Carta", "en-2": "Testamento" };
  return mount(
    React.createElement(
      I18nextProvider,
      { i18n: inst },
      React.createElement(PromoteRefused, { answer: { ok: false, reason: "invalid_result", detail }, titleOf: (id: string) => titles[id] ?? id }),
    ),
  );
}

describe("the description creation's refusal of entries", () => {
  it("names each entry with its own refused roles", async () => {
    const { container, unmount } = await render("role_refused:en-1:witness|en-2:subject, witness");
    const text = container.textContent ?? "";
    expect(text).toContain("The entry “Carta” is linked to a person or place with a role that is no longer approved (witness).");
    expect(text).toContain("The entry “Testamento” is linked to a person or place with a role that is no longer approved (subject, witness).");
    await unmount();
  });

  it("names an entry that links a record the workspace cannot see", async () => {
    const { container, unmount } = await render("link_not_visible:en-2");
    expect(container.textContent).toContain("The entry “Testamento” is linked to a person or place that is no longer available in this workspace.");
    await unmount();
  });
});

// @version v0.12.0
