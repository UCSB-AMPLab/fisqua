/**
 * Tests — choosing pronouns in one's own settings
 *
 * Only the person sets their pronouns, on `/configuracion`, with the
 * Profile form. This suite drives the settings action and renders the
 * pronouns field, and pins that:
 *
 *   - saving the profile stores the chosen pronouns beside the name;
 *   - an empty choice clears them;
 *   - a value outside she, he and they is refused with 400 and nothing
 *     changes;
 *   - the field shows the four choices in order, the stored one
 *     checked, and the hint.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeUserContext } from "../helpers/context";
import { userContext } from "../../app/context";
import resources from "../../app/locales";

const row = async (id: string) =>
  env.DB.prepare("SELECT name, pronouns FROM users WHERE id = ?").bind(id).first<{ name: string | null; pronouns: string | null }>();

describe("settings: pronouns", () => {
  let userId: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    userId = (await createTestUser({ name: "Before" })).id;
  });

  async function post(fields: Record<string, string>) {
    const { action } = await import("../../app/routes/_auth.configuracion");
    const ctx = new RouterContextProvider();
    ctx.set(userContext, makeUserContext({ id: userId }));
    (ctx as any).cloudflare = { env };
    const request = new Request("http://neogranadina.fisqua.test/configuracion", {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    try {
      const result = await action({ request, context: ctx, params: {} } as any);
      return result instanceof Response ? result : new Response(null, { status: 200 });
    } catch (err) {
      if (err instanceof Response) return err;
      throw err;
    }
  }

  it("updateProfile saves the chosen pronouns with the name", async () => {
    await post({ _action: "updateProfile", name: "Ana", pronouns: "she" });
    expect(await row(userId)).toMatchObject({ name: "Ana", pronouns: "she" });
  });

  it("an empty choice clears them", async () => {
    await post({ _action: "updateProfile", name: "Ana", pronouns: "they" });
    await post({ _action: "updateProfile", name: "Ana", pronouns: "" });
    expect(await row(userId)).toMatchObject({ name: "Ana", pronouns: null });
  });

  it("a value outside the three is refused and nothing changes", async () => {
    expect((await post({ _action: "updateProfile", name: "Ana", pronouns: "xe" })).status).toBe(400);
    expect(await row(userId)).toMatchObject({ name: "Before", pronouns: null });
  });

  it("the form shows the four choices with the stored one checked, and the hint", async () => {
    const { PronounsField } = await import("../../app/routes/_auth.configuracion");
    const i18n = i18next.createInstance();
    await i18n.init({ lng: "en", fallbackLng: "es", resources, defaultNS: "common", interpolation: { escapeValue: false } });
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <PronounsField value="he" />
      </I18nextProvider>,
    );
    const values = [...html.matchAll(/<input[^>]*value="([^"]*)"/g)].map((m) => m[1]);
    expect(values).toEqual(["she", "he", "they", ""]);
    const input = (value: string) => html.match(new RegExp(`<input[^>]*value="${value}"[^>]*>`))![0];
    expect(input("he")).toContain("checked");
    expect(input("she")).not.toContain("checked");
    for (const label of ["she/her", "he/him", "they/them", "Not set", "Pronouns"]) expect(html).toContain(label);
    expect(html).toContain("Fisqua shows them beside your name");
  });
});

// @version v0.12.0
