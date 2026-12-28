/**
 * Tests — the sign-in page on the staging deploy
 *
 * This suite pins which hosts count as staging, and that the sign-in
 * page leaves the GitHub button out there, since that button signs the
 * person in on production, while production keeps it.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createInstance } from "i18next";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import resources from "../../app/locales";
import { isStagingHost } from "../../app/lib/tenant";
import { requestTenantContext } from "../../app/context";
import LoginPage, { loader } from "../../app/routes/login";

async function load(host: string) {
  const context = new RouterContextProvider();
  context.set(requestTenantContext, Promise.resolve({ id: "t1", slug: "ampl", name: "AMPL", kind: "tenant" } as any));
  (context as any).cloudflare = { env: { ...env, SESSION_SECRET: "test-session-secret" } };
  return loader({ request: new Request(`https://${host}/login`), context, params: {} } as any);
}

async function render(host: string, lng: "en" | "es") {
  const i18n = createInstance();
  await i18n.init({ lng, resources, ns: ["auth", "common"] });
  const loaderData = await load(host);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <LoginPage {...({ loaderData } as any)} />
    </I18nextProvider>,
  );
}

describe("sign-in on staging", () => {
  it.each([
    ["https://staging.fisqua.org/", true],
    ["https://ampl.staging.fisqua.org/login", true],
    ["https://ampl.fisqua.org/login", false],
    ["https://fisqua.org/", false],
    ["https://notstaging.fisqua.org/", false],
  ])("%s is staging: %s", (url, expected) => {
    expect(isStagingHost(new Request(url))).toBe(expected);
  });

  it.each([
    ["en", "This is the test site.", ">or<"],
    ["es", "Este es el sitio de pruebas.", ">o<"],
  ] as const)("offers only the emailed link on staging, and says it is the test site (%s)", async (lng, note, divider) => {
    const html = await render("ampl.staging.fisqua.org", lng);
    expect(html).not.toContain("auth/github");
    expect(html).not.toContain("GitHub");
    expect(html).not.toContain(divider);
    expect(html).toContain('name="email"');
    expect(html).toContain(note);
  });

  it("keeps the GitHub button and the divider on production", async () => {
    const html = await render("ampl.fisqua.org", "en");
    expect(html).toContain("https://fisqua.org/auth/github?return_to=ampl");
    expect(html).toContain(">or<");
    expect(html).not.toContain("This is the test site.");
  });
});

// @version v0.12.0
